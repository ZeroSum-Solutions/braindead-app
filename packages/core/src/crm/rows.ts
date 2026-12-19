import {
  Conflict, supportedInstantSchema, TenantDenied, ValidationFailed,
  type ActionBinding, type ActionCommand, type ActionResult,
  type ConsentEvidence, type ContactRecord, type DealRecord, type Target,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import type { ActionHandler } from "../actions/dispatch.js";

interface SafeParser<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false; error: { message: string } };
}
/** Feature handlers map schema failures to ValidationFailed (C-4). */
export function parseOrFail<T>(schema: SafeParser<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new ValidationFailed(parsed.error.message);
  return parsed.data;
}

export interface WriteContext { readonly dispatch: (command: ActionCommand) => Promise<ActionResult> }
/** Parse once, dispatch once through the shared dispatcher, validate output (C-17). */
export const dispatchWith = <Cmd, Out>(cmdSchema: SafeParser<ActionCommand>, outSchema: SafeParser<Out>) =>
  async (command: Cmd, ctx: WriteContext): Promise<Out> =>
    parseOrFail(outSchema, await ctx.dispatch(parseOrFail(cmdSchema, command)));

type HandleCtx = Parameters<ActionHandler["handle"]>[0];
export const actionHandler = <P>(
  resolveTarget: ActionHandler["resolveTarget"],
  schema: SafeParser<{ payload: P }>,
  run: (ctx: HandleCtx & { payload: P }) => ReturnType<ActionHandler["handle"]>,
  extra?: Partial<Pick<ActionHandler, "mapError" | "upgradeStoredResult">>,
): ActionHandler => ({
  resolveTarget, ...extra,
  handle: async (ctx) => {
    clockInstant(ctx.now);
    return run({ ...ctx, payload: parseOrFail(schema, ctx.command).payload });
  },
});

/** Check before writing: outside UTC years 0001..9999 Postgres cannot store timestamps exactly. */
export function clockInstant(now: Date): string {
  const instant = Number.isFinite(now.getTime()) ? now.toISOString() : "";
  if (!supportedInstantSchema.safeParse(instant).success)
    throw new ValidationFailed("Clock returned an instant outside UTC years 0001 through 9999");
  return instant;
}

type IdEntity = "contact" | "deal" | "stage" | "member" | "approval" | "source record" | "reply" | "calendar connection";
export const idInUse = (type: IdEntity): Conflict => new Conflict(`The ${type} ID is already in use`, { reason: "id_in_use" });
export const stageArchived = (msg = "The stage is archived") => new Conflict(msg, { reason: "stage_archived" });
export const pgCode = (e: unknown): string | undefined =>
  typeof e === "object" && e !== null && "code" in e ? String(e.code) : undefined;
export const pgConstraint = (e: unknown): string | undefined =>
  typeof e === "object" && e !== null && "constraint" in e && typeof e.constraint === "string" ? e.constraint : undefined;

export const all = async <T extends object>(tx: Transaction, sql: string, params: unknown[] = []): Promise<T[]> =>
  (await tx.query<T>(sql, params)).rows;
export const one = async <T extends object>(tx: Transaction, sql: string, params: unknown[] = []): Promise<T | undefined> =>
  (await tx.query<T>(sql, params)).rows[0];
export const rowOwned = async (tx: Transaction, sql: string, params: unknown[]): Promise<boolean> =>
  (await tx.query(sql, params)).rowCount === 1;
export const hasRow = async (tx: Transaction, sql: string, params: unknown[]): Promise<boolean> =>
  ((await tx.query(sql, params)).rowCount ?? 0) > 0;
export const countRows = async (tx: Transaction, sql: string, params: unknown[]): Promise<number> =>
  Number((await one<{ n: string }>(tx, sql, params))!.n);
export const tenantVisible = (tx: Transaction, tenantId: string): Promise<boolean> =>
  rowOwned(tx, "SELECT 1 FROM tenants WHERE tenant_id=$1", [tenantId]);

export const lockKey = (tx: Transaction, key: string) =>
  tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [key]);
/** Postgres uuid canonicalization keeps hashes identical across letter casings. */
export const lockScoped = (tx: Transaction, prefix: string, tenantId: string, id: string) =>
  tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1 || ':' || $2::uuid::text || ':' || $3::uuid::text, 0))",
    [prefix, tenantId, id]);

export async function withRetrySavepoint<T>(tx: Transaction, name: string, run: () => Promise<T>, max = 4): Promise<T> {
  for (let tries = 1; ; tries++) {
    await tx.query(`SAVEPOINT ${name}`);
    try {
      const value = await run();
      await tx.query(`RELEASE SAVEPOINT ${name}`);
      return value;
    } catch (error) {
      if (pgCode(error) !== "23505" || tries >= max) throw error;
      await tx.query(`ROLLBACK TO SAVEPOINT ${name}`);
    }
  }
}

export const ownedTarget = (table: string, type: Target["type"], wrongTypeMsg?: string): ActionHandler["resolveTarget"] =>
  async (tx, target) => {
    if (target.type !== type) {
      if (wrongTypeMsg) throw new ValidationFailed(wrongTypeMsg);
      return null;
    }
    return await rowOwned(tx, `SELECT 1 FROM ${table} WHERE tenant_id=$1 AND id=$2`, [target.tenantId, target.id])
      ? { tenantId: target.tenantId, type, id: target.id } : null;
  };
export const createTarget = (
  table: string, type: Target["type"], idType: IdEntity, wrongTypeMsg?: string,
): ActionHandler["resolveTarget"] => async (tx, target) => {
  if (target.type !== type) {
    if (wrongTypeMsg) throw new ValidationFailed(wrongTypeMsg);
    return null;
  }
  if (!(await tenantVisible(tx, target.tenantId))) return null;
  if (await hasRow(tx, `SELECT 1 FROM ${table} WHERE tenant_id=$1 AND id=$2`, [target.tenantId, target.id]))
    throw idInUse(idType);
  return { tenantId: target.tenantId, type, id: target.id };
};

export async function updateDealCas<Row extends object>(
  tx: Transaction, tenantId: string, dealId: string, setSql: string, extraWhere: string, cols: string, params: unknown[],
): Promise<Row> {
  const row = await one<Row>(tx,
    `UPDATE crm_deals SET ${setSql}, revision=revision+1
      WHERE tenant_id=$1 AND id=$2${extraWhere} AND revision < 9007199254740991 RETURNING ${cols}`,
    [tenantId, dealId, ...params]);
  if (row) return row;
  const cur = await one<{ revision: string }>(tx,
    "SELECT revision::text AS revision FROM crm_deals WHERE tenant_id=$1 AND id=$2", [tenantId, dealId]);
  if (!cur) throw new TenantDenied();
  throw new Conflict("The deal revision changed", { reason: "stale_revision", currentRevision: Number(cur.revision) });
}

export const iso = (value: Date): string => value.toISOString();
export async function loadChannelMap<R extends { channel: string }, V>(
  tx: Transaction, ids: readonly string[], sql: string, params: unknown[], idOf: (r: R) => string, map: (r: R) => V,
): Promise<Map<string, Map<string, V>>> {
  const out = new Map<string, Map<string, V>>();
  if (ids.length === 0) return out;
  for (const r of await all<R>(tx, sql, params)) {
    const id = idOf(r);
    let ch = out.get(id);
    if (!ch) out.set(id, ch = new Map());
    ch.set(r.channel, map(r));
  }
  return out;
}

export interface ContactRow {
  id: string; tenant_id: string; display_name: string | null;
  normalized_email: string | null; e164_phone: string | null; created_at: Date; updated_at: Date;
}
export const contactColumns = "id,tenant_id,display_name,normalized_email,e164_phone,created_at,updated_at";
export interface ConsentRow {
  channel: "email" | "sms"; status: "granted" | "denied"; source: string;
  recorded_at: Date; recorded_us: string; // Microseconds text for exact sub-ms comparison.
}
export const loadConsents = (tx: Transaction, tenantId: string, contactIds: readonly string[]) =>
  loadChannelMap<ConsentRow & { contact_id: string }, ConsentRow>(tx, contactIds,
    `SELECT contact_id, channel::text AS channel, status::text AS status, source, recorded_at,
       ((extract(epoch FROM recorded_at) * 1000000)::numeric(30,0))::text AS recorded_us
     FROM crm_contact_consent WHERE tenant_id=$1 AND contact_id = ANY($2::uuid[])`,
    [tenantId, contactIds], (r) => r.contact_id, (r) => r);
export const loadConsent = async (tx: Transaction, tenantId: string, contactId: string) =>
  (await loadConsents(tx, tenantId, [contactId])).get(contactId) ?? new Map<string, ConsentRow>();

const evidence = (r: ConsentRow | undefined): ConsentEvidence | null =>
  r ? { status: r.status, source: r.source, recordedAt: iso(r.recorded_at) } : null;
export const contactRecord = (r: ContactRow, consent: Map<string, ConsentRow>): ContactRecord => ({
  id: r.id, tenantId: r.tenant_id, displayName: r.display_name, email: r.normalized_email, phone: r.e164_phone,
  consent: { email: evidence(consent.get("email")), sms: evidence(consent.get("sms")) },
  createdAt: iso(r.created_at), updatedAt: iso(r.updated_at),
});

export interface DealRow {
  id: string; tenant_id: string; contact_id: string; pipeline_id: string; stage_id: string;
  title: string; revision: string; created_at: Date; updated_at: Date;
}
export const dealColumns = "id,tenant_id,contact_id,pipeline_id,stage_id,title,revision::text AS revision,created_at,updated_at";
export function dealRecord(r: DealRow): DealRecord {
  const revision = Number(r.revision);
  if (!Number.isSafeInteger(revision)) throw new ValidationFailed("Deal revision is outside the safe range");
  return {
    id: r.id, tenantId: r.tenant_id, contactId: r.contact_id, pipelineId: r.pipeline_id,
    stageId: r.stage_id, title: r.title, revision, createdAt: iso(r.created_at), updatedAt: iso(r.updated_at),
  };
}
export type { ActionBinding };
