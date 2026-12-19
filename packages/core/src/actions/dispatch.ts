import * as C from "@zs/contracts";
import { DatabaseUnavailable, type ScopedDatabase, type Transaction } from "@zs/db";
import { emailAllowanceGate, lockForGates, planGate } from "../billing/plan-gate.js";

export type DispatchConfig = Readonly<Record<string, unknown>>;
export interface DispatchContext<Config = DispatchConfig> {
  readonly tenantId: string; readonly actor: { readonly id: string; readonly tenantId: string };
  readonly db: ScopedDatabase; readonly clock: { now(): Date }; readonly config: Config;
  readonly generateId: () => string;
  readonly resolveApproval: (tx: Transaction, ref: C.ApprovalReference) => Promise<C.ActionBinding | null>;
  /** Runs first in the tx, before the idempotency lock and replay lookup. */
  readonly authorize?: (tx: Transaction, binding: C.ActionBinding) => Promise<void>;
}
export interface HandlerResult { result: C.JsonValue; event?: { type: string; payload: C.JsonValue } }
export interface ActionHandler<Config = DispatchConfig> {
  resolveTarget(tx: Transaction, target: C.Target): Promise<C.Target | null>;
  handle(input: {
    tx: Transaction; command: C.ActionCommand; binding: C.ActionBinding; now: Date;
    clock: () => Date; config: Config; generateId: () => string; actionId?: () => string;
  }): Promise<HandlerResult>;
  mapError?(error: unknown): C.ActionError | undefined;
  upgradeStoredResult?(tx: Transaction, result: C.JsonValue, binding: C.ActionBinding): Promise<C.JsonValue>;
}

const CONFLICT_CODES = ["23P01", "23505", "55P03", "57014", "40001", "40P01"];
const codeOf = (e: unknown) => typeof e === "object" && e !== null && "code" in e ? String(e.code) : "";
const dbError = (e: unknown): unknown => {
  if (e instanceof C.ActionError || !CONFLICT_CODES.includes(codeOf(e))) return e;
  const c = e !== null && typeof e === "object" && "constraint" in e && typeof e.constraint === "string"
    ? { constraint: e.constraint } : {};
  return new C.Conflict("Database transaction conflicted", { postgresCode: codeOf(e), ...c });
};
/** Object key order is immaterial; array order and scalar values are significant. */
const canonical = (v: C.JsonValue): string =>
  v === null || typeof v !== "object" ? JSON.stringify(v)
    : Array.isArray(v) ? `[${v.map(canonical).join(",")}]`
      : `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k]!)}`).join(",")}}`;
type Parser<T> = { safeParse(v: unknown): { success: true; data: T } | { success: false; error: { message: string } } };
const mustParse = <T>(s: Parser<T>, v: unknown, msg?: string): T => {
  const p = s.safeParse(v);
  if (!p.success) throw new C.ValidationFailed(msg ?? p.error.message);
  return p.data;
};
const STORED_SQL = `SELECT id, jsonb_build_object('tenantId',tenant_id,'actorId',actor_id,'actionType',action_type,
  'target',target,'payload',payload,'approvalReference',approval_reference) AS binding, result
  FROM actions WHERE tenant_id=$1 AND idempotency_key=$2`;

export function createDispatcher<Config = DispatchConfig>(handlers: Readonly<Record<string, ActionHandler<Config>>>) {
  const registry = new Map(Object.entries(handlers));
  return async function dispatch(ctx: DispatchContext<Config>, input: unknown): Promise<C.ActionResult> {
    const command = mustParse(C.actionCommandSchema, input);
    const { idempotencyKey: key, ...fields } = command;
    const binding = mustParse(C.actionBindingSchema, { ...fields, tenantId: ctx.tenantId, actorId: ctx.actor.id });
    const actorTenant = mustParse(C.uuidSchema, ctx.actor.tenantId);
    if (actorTenant !== binding.tenantId || binding.target.tenantId !== binding.tenantId
      || (binding.approvalReference && binding.approvalReference.tenantId !== binding.tenantId)) throw new C.TenantDenied();
    const handler = registry.get(binding.actionType);
    if (!handler) throw new C.NotImplemented();
    const { config } = ctx;
    const generateId = () => mustParse(C.uuidSchema, ctx.generateId(), "ID generator returned an invalid UUID");
    const runH = async <T>(work: () => Promise<T>): Promise<T> => {
      try { return await work(); }
      catch (e) { throw e instanceof C.ActionError ? e : handler.mapError?.(e) ?? dbError(e); }
    };
    return ctx.db.tenant(binding.tenantId, async (tx) => {
      if (ctx.authorize) await ctx.authorize(tx, binding);
      // Lock before lookup so concurrent same-key callers see the winner; 55P03 -> retryable 503.
      await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`${binding.tenantId}:${key}`])
        .catch((e: unknown) => { throw codeOf(e) === "55P03" ? new DatabaseUnavailable("in_progress", { cause: e }) : e; });
      const stored = (await tx.query<{ id: string; binding: C.ActionBinding; result: C.JsonValue }>(
        STORED_SQL, [binding.tenantId, key])).rows[0];
      if (stored) {
        if (stored.binding.actionType !== binding.actionType
          || canonical(stored.binding.payload) !== canonical(binding.payload)) throw new C.IdempotencyConflict();
        if (canonical(stored.binding) !== canonical(binding)) throw new C.BindingMismatch();
        const result = handler.upgradeStoredResult
          ? await runH(() => handler.upgradeStoredResult!(tx, stored.result, binding)) : stored.result;
        return { actionId: stored.id, result };
      }
      const target = C.targetSchema.safeParse(await runH(() => handler.resolveTarget(tx, command.target)));
      if (!target.success || target.data.tenantId !== binding.tenantId) throw new C.TenantDenied();
      if (canonical(target.data) !== canonical(binding.target)) throw new C.BindingMismatch();
      const approved = await ctx.resolveApproval(tx, command.approvalReference);
      if (!approved) throw new C.TenantDenied();
      const appB = C.actionBindingSchema.safeParse(approved);
      if (!appB.success) throw new C.BindingMismatch();
      if (appB.data.tenantId !== binding.tenantId) throw new C.TenantDenied();
      if (canonical(appB.data) !== canonical(binding)) throw new C.BindingMismatch();
      // PL-27: acquire gate lock before reading clock so gates and handler see post-wait time.
      await lockForGates(tx, binding.tenantId, binding.actionType, binding.payload);
      let latest = -Infinity;
      const readClock = () => {
        const ms = ctx.clock.now().getTime();
        if (!Number.isFinite(ms)) throw new C.ValidationFailed("Clock returned an invalid instant");
        return new Date((latest = Math.max(latest, ms)));
      };
      const now = readClock();
      await planGate(tx, binding.tenantId, binding.actionType, now, binding.payload);
      let reservedId: string | undefined;
      const actionIdFor = () => (reservedId ??= generateId());
      const handled = await runH(() =>
        handler.handle({ tx, command, binding, now, clock: readClock, config, generateId, actionId: actionIdFor }));
      // Fail closed if handler left app.tenant_id pointed at another tenant.
      const scope = await tx.query<{ tenant: string | null }>(
        "SELECT pg_catalog.current_setting('app.tenant_id', true) AS tenant");
      if ((scope.rows[0]?.tenant ?? "").toLowerCase() !== binding.tenantId.toLowerCase()) throw new C.TenantDenied();
      const result = mustParse(C.jsonValueSchema, handled.result);
      await emailAllowanceGate(tx, binding.tenantId, binding.actionType, handled.event, new Date(latest));
      const actionId = reservedId ?? generateId();
      const event = handled.event ?? {
        type: binding.actionType, payload: { actionId, actionType: binding.actionType, target: binding.target, result },
      };
      const evType = C.actionCommandSchema.shape.actionType.safeParse(event.type);
      const evPayload = C.jsonValueSchema.safeParse(event.payload);
      if (!evType.success || !evPayload.success) throw new C.ValidationFailed("Invalid outbox event");
      const out = await tx.query<{ result: C.JsonValue }>(
        "SELECT public.record_action_and_event($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) AS result",
        [binding.tenantId, actionId, binding.actorId, binding.actionType, JSON.stringify(binding.target),
          JSON.stringify(binding.payload), JSON.stringify(binding.approvalReference), key, JSON.stringify(result),
          new Date(latest), generateId(), evType.data, JSON.stringify(evPayload.data)],
      );
      return { actionId, result: out.rows[0]!.result };
    }).catch((e: unknown) => { throw dbError(e); });
  };
}
