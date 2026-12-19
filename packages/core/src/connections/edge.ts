// Connections C-4, C-5, C-10, C-13: API-side edge (session, anonymous OAuth callback, /mcp tools).
import {
  BindingMismatch, CONNECTION_CONNECT_ACTION, CONNECTION_DISCONNECT_ACTION, Conflict, IdempotencyConflict, NotFound, TenantDenied,
  confirmConnectionRequestSchema, connectConnectionRequestSchema, connectConnectionResponseSchema, connectionListSchema,
  connectionSchema, connectionToolkit, idempotencyKeySchema, pendingConnectionSchema, toolkitSchema, uuidSchema,
  type ConnectErrorReason, type Connection, type ConnectionList, type ConnectionToolErrorCode, type PendingConnection,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { z } from "zod";
import { readClock } from "../booking/slots.js";
import { ConnectionsRefused } from "../edge/errors.js";
import { derivedId } from "../edge/ids.js";
import { memberDispatch, parseInput, type EdgeDependencies, type Principal } from "../edge/session.js";
import { requireMember } from "../members/access.js";
import { OVERRIDE_KEYS, catalogTool, catalogToolkit } from "./catalog.js";
import { ComposioError } from "./composio.js";
import { countTokensWithAccess, getConnection, listConnections, listLiveConnections } from "./handlers.js";
import {
  callbackCharges, callbackStatusCharges, connectCharges, connectRefundCharges, runCharges, type ConnectionsQuotaReport,
} from "./limits.js";
import {
  CONNECTOR_TIMEOUT_MS, TENANT_LIVE_SHOPIFY_SQL, chargeLimiter, safeReport, tryConnector, withDeadline,
} from "./shared.js";
import {
  CONNECT_ATTEMPT_LIFETIME_MS, CONNECT_GRANT_LIFETIME_MS, attemptBrowserMatches, connectGrantId, connectIdempotencyKey,
  signConnectAttempt, signConnectGrant, verifyConnectAttempt, verifyConnectGrant, type ConnectAttempt, type ConnectGrant,
} from "./tokens.js";

export const CALLBACK_WORKER_BUDGET_MS = CONNECTOR_TIMEOUT_MS; // C-5: inside the 10 s deadline
export const REFUND_BUDGET_MS = 1_500; // C-4: two quick limiter calls

const configOf = (deps: EdgeDependencies) => { if (!deps.connections) throw new NotFound(); return deps.connections; };
const isComposioError = (e: unknown): boolean => e instanceof ComposioError;

/** Deferred body-read error thrown only after the `integrations` permission check (C-2 ordering). */
export class UnreadBody { constructor(readonly error: unknown) {} }
const bodyOf = (body: unknown): unknown => { if (body instanceof UnreadBody) throw body.error; return body; };

export function createConnectionsSession(deps: EdgeDependencies, principal: Principal) {
  const tenantId = uuidSchema.parse(principal.tenantId), actorId = uuidSchema.parse(principal.actorId);
  const lowerTenant = tenantId.toLowerCase(), lowerActor = actorId.toLowerCase();
  const run = memberDispatch(deps, { tenantId, actorId });
  const now = () => new Date(readClock(deps.clock));
  const read = <T>(work: (tx: Transaction) => Promise<T>) => deps.db.tenant(tenantId, async (tx) => {
    await requireMember(tx, tenantId, actorId, "integrations");
    return work(tx);
  });
  const owned = <T extends { tenantId: string; actorId: string }>(t: T | null): T | null =>
    t && t.tenantId === lowerTenant && t.actorId === lowerActor ? t : null;
  const stagedGrant = (token: unknown): ConnectGrant & { readonly grantId: string } => {
    const grant = owned(verifyConnectGrant(configOf(deps).stateSecrets, typeof token === "string" ? token : undefined, now()));
    if (!grant) throw new NotFound("No connection waits for you");
    return { ...grant, grantId: connectGrantId(token as string) };
  };
  const dispatchConn = (
    actionType: string, id: string, idempotencyKey: string, payload: Parameters<typeof run>[0]["payload"],
  ) =>
    run({
      actionType, target: { tenantId, type: "connection", id }, idempotencyKey, payload,
      approvalReference: { tenantId, id: derivedId(tenantId, idempotencyKey, "approval") },
    });

  return {
    async list(): Promise<ConnectionList> {
      configOf(deps);
      return parseInput(connectionListSchema, { items: await read((tx) => listConnections(tx, tenantId)) }, "result");
    },
    async start(
      toolkitParam: unknown, body: unknown, signal?: AbortSignal,
    ): Promise<{ readonly authorizeUrl: string; readonly attempt: string }> {
      const connections = configOf(deps);
      const { toolkit, request, memberId } = await deps.db.tenant(tenantId, async (tx) => {
        const member = await requireMember(tx, tenantId, actorId, "integrations");
        const named = typeof toolkitParam === "string" && toolkitSchema.safeParse(toolkitParam).success ? toolkitParam : undefined;
        if (!named || !catalogToolkit(named)) throw new NotFound();
        const parsed = parseInput(connectConnectionRequestSchema, bodyOf(body));
        const liveSql = named === "shopify" ? TENANT_LIVE_SHOPIFY_SQL
          : "SELECT 1 FROM connections WHERE tenant_id=$1 AND toolkit=$2 AND status IN ('active','reauthorize','disconnecting')";
        if ((await tx.query(liveSql, named === "shopify" ? [tenantId] : [tenantId, named])).rowCount) {
          throw new Conflict("This app is already connected", { reason: "already_connected" });
        }
        return { toolkit: named, request: parsed, memberId: member.memberId };
      });
      const receipt = await chargeLimiter(connections.limiter, connectCharges(tenantId), signal, true);
      // C-4: refund only pre-provider refusals, bounded by `connectRefund` and REFUND_BUDGET_MS; fail closed.
      const refundCharge = async () => {
        let phase: "allowance" | "refund" = "allowance", outcome: ConnectionsQuotaReport["outcome"];
        try {
          if (!receipt || !connections.limiter.refund) outcome = "no_receipt";
          else {
            const opts = { signal: withDeadline(signal, REFUND_BUDGET_MS) };
            const allowance = await connections.limiter.take(connectRefundCharges(tenantId), opts);
            if (!allowance.ok) outcome = "capped";
            else {
              phase = "refund";
              outcome = (await connections.limiter.refund(receipt, opts)) > 0 ? "refunded" : "nothing_to_give";
            }
          }
        } catch { outcome = phase === "refund" ? "commit_unknown" : "failed"; }
        safeReport(connections.report, { kind: "connect_refund", tenantId, outcome });
      };
      const attemptId = deps.generateId().toLowerCase(), connectionId = deps.generateId().toLowerCase();
      const linked = await tryConnector(connections.connector.link({
        tenantId, toolkit, attemptId, connectionId, shopDomain: request.shopDomain,
        createdBy: memberId.toLowerCase(), browserHash: request.browserBinding,
      }, withDeadline(signal)));
      if (linked.outcome === "refused") {
        if (linked.beforeProvider === true) await refundCharge();
        if (linked.code === "not_found") throw new NotFound();
        if (linked.code === "provider_rate_limited") throw new ConnectionsRefused("rate_limited", linked.retryAfterSeconds ?? 60);
        throw new ConnectionsRefused("unavailable");
      }
      const attempt = signConnectAttempt(connections.stateSecrets.current, {
        tenantId: lowerTenant, actorId: lowerActor, toolkit, attemptId, connectionId, composioAccountId: linked.composioAccountId,
        authConfigId: linked.authConfigId, browserHash: request.browserBinding, expiresAt: now().getTime() + CONNECT_ATTEMPT_LIFETIME_MS,
      });
      return { ...parseInput(connectConnectionResponseSchema, { authorizeUrl: linked.redirectUrl }, "result"), attempt };
    },
    async pending(grantToken: unknown): Promise<PendingConnection> {
      const { grant, tokensWithAccess } = await read(async (tx) => ({
        grant: stagedGrant(grantToken), tokensWithAccess: await countTokensWithAccess(tx, tenantId, now()),
      }));
      return parseInput(pendingConnectionSchema, {
        grantId: grant.grantId, toolkit: grant.toolkit, shopDomain: grant.accountDomain,
        accountLabel: grant.accountLabel, expiresAt: new Date(grant.expiresAt).toISOString(), tokensWithAccess,
      }, "result");
    },
    async confirm(grantToken: unknown, body: unknown): Promise<Connection> {
      const grant = await read(async () => {
        const req = parseInput(confirmConnectionRequestSchema, bodyOf(body)), staged = stagedGrant(grantToken);
        if (req.grantId !== staged.grantId) {
          throw new Conflict("Another store is waiting to be confirmed; check it again", { reason: "grant_changed" });
        }
        return staged;
      });
      try {
        const out = await dispatchConn(CONNECTION_CONNECT_ACTION, grant.connectionId, connectIdempotencyKey(grant.connectionId), {
          connectionId: grant.connectionId, toolkit: grant.toolkit, externalAccountId: grant.externalAccountId,
          accountDomain: grant.accountDomain, accountLabel: grant.accountLabel,
        });
        return parseInput(connectionSchema, out.result, "result");
      } catch (e) {
        if (e instanceof IdempotencyConflict || e instanceof BindingMismatch) {
          throw new Conflict("The connection changed since the store answered", { reason: "conflict" });
        }
        throw e;
      }
    },
    /** C-5: staged grant wins over attempt cookie (D-2). */
    async cancel(
      tokens: { readonly grant?: unknown; readonly attempt?: unknown }, signal?: AbortSignal,
    ): Promise<{ readonly cancelled: true; readonly revokeFailed: boolean }> {
      const connections = configOf(deps);
      const attemptId = await read(async () => {
        const open = (t: unknown) => (typeof t === "string" ? t : undefined);
        const g = owned(verifyConnectGrant(connections.stateSecrets, open(tokens.grant), now()));
        const a = g ?? owned(verifyConnectAttempt(connections.stateSecrets, open(tokens.attempt), now()));
        if (!a) throw new NotFound();
        return a.attemptId;
      });
      const ans = await tryConnector(connections.connector.cancel({ tenantId, attemptId }, withDeadline(signal)), isComposioError);
      if (ans.outcome === "cancelled") return { cancelled: true, revokeFailed: ans.revokeFailed };
      if (ans.outcome === "not_found") throw new NotFound("Nothing is waiting to be cancelled");
      if (ans.code === "provider_rate_limited") throw new ConnectionsRefused("rate_limited", ans.retryAfterSeconds ?? 60);
      if (ans.code === "in_progress") {
        throw new Conflict("A cancel is already removing this account; try again shortly", { reason: "cancel_in_progress" });
      }
      throw new Conflict("The account is not this business's; nothing was removed", { reason: "account_mismatch" });
    },
    async disconnect(connectionId: unknown, key: unknown, signal?: AbortSignal): Promise<{ actionId: string; result: Connection }> {
      const connections = configOf(deps);
      const { id, idempotencyKey } = await read(async () => ({
        id: parseInput(uuidSchema, connectionId, "connection ID"), idempotencyKey: parseInput(idempotencyKeySchema, key, "Idempotency-Key"),
      }));
      const out = await dispatchConn(CONNECTION_DISCONNECT_ACTION, id, idempotencyKey, { connectionId: id });
      let result = parseInput(connectionSchema, out.result, "result");
      if (result.status === "disconnecting") {
        try {
          if ((await connections.connector.disconnect({ tenantId, connectionId: id }, withDeadline(signal))).outcome === "disconnected") {
            result = (await read((tx) => getConnection(tx, tenantId, id))) ?? result;
          }
        } catch { /* pass finishes it (C-9) */ }
      }
      return { actionId: out.actionId, result };
    },
  };
}

export interface ConnectionsCallbackInput {
  readonly attempt?: string | undefined; readonly browserKey?: string | undefined;
  readonly accountId?: string | undefined; readonly sessionUri?: string | undefined;
}
export type ConnectionsCallbackOutcome =
  | { readonly kind: "invalid" | "connected" | "pending" }
  | { readonly kind: "confirm"; readonly grant: string }
  | { readonly kind: "error"; readonly reason: Exclude<ConnectErrorReason, "invalid_attempt"> };
export type ConnectionsCallbackReport = ConnectionsCallbackOutcome & { readonly tenantId?: string; readonly connectionId?: string };

export function createConnectionsCallback(deps: EdgeDependencies) {
  const now = () => new Date(readClock(deps.clock));
  async function settle(
    a: ConnectAttempt, input: ConnectionsCallbackInput, status: boolean, signal?: AbortSignal,
  ): Promise<ConnectionsCallbackOutcome> {
    const connections = configOf(deps);
    const fail = (reason: Exclude<ConnectErrorReason, "invalid_attempt">): ConnectionsCallbackOutcome => ({ kind: "error", reason });
    // C-5: browser -> optional accountId -> membership -> rate limit -> existing row -> session_uri -> worker.
    if (!attemptBrowserMatches(a, input.browserKey)) return fail("browser_mismatch");
    if (!status && input.accountId !== undefined && input.accountId !== a.composioAccountId) return fail("attempt_changed");
    try { await deps.db.tenant(a.tenantId, (tx) => requireMember(tx, a.tenantId, a.actorId, "integrations")); }
    catch (e) { if (e instanceof TenantDenied) return fail("forbidden"); throw e; }
    const charges = status ? callbackStatusCharges(a.tenantId, a.attemptId) : callbackCharges(a.tenantId);
    const taken = await connections.limiter.take(charges, signal ? { signal } : {});
    if (!taken.ok) return fail("rate_limited");
    const existing = await deps.db.tenant(a.tenantId, (tx) => tx.query<{ status: string; toolkit: string; composio_account_id: string }>(
      "SELECT status, toolkit, composio_account_id FROM connections WHERE tenant_id=$1 AND id=$2",
      [a.tenantId, a.connectionId]).then((r) => r.rows[0]));
    if (existing) {
      return existing.status === "active" && existing.toolkit === a.toolkit && existing.composio_account_id === a.composioAccountId
        ? { kind: "connected" } : fail("conflict");
    }
    if (!status && !input.sessionUri) return fail("not_connected");
    let ans;
    try {
      ans = await tryConnector(connections.connector.complete(
        { tenantId: a.tenantId, attemptId: a.attemptId, sessionUri: status ? null : input.sessionUri! }, withDeadline(signal)));
    } catch (e) { if (e instanceof ConnectionsRefused) return fail("provider_unavailable"); throw e; }
    if (ans.outcome === "pending") return { kind: "pending" };
    if (ans.outcome === "refused") return ans.reason === "invalid_attempt" ? { kind: "invalid" } : fail(ans.reason);
    if (ans.composioAccountId !== a.composioAccountId) return fail("not_connected");
    const grant = signConnectGrant(connections.stateSecrets.current, {
      tenantId: a.tenantId, actorId: a.actorId, toolkit: a.toolkit, attemptId: a.attemptId, connectionId: a.connectionId,
      composioAccountId: ans.composioAccountId, authConfigId: a.authConfigId, browserHash: a.browserHash,
      accountDomain: ans.accountDomain, externalAccountId: ans.externalAccountId, accountLabel: ans.accountLabel,
      expiresAt: now().getTime() + CONNECT_GRANT_LIFETIME_MS,
    });
    return grant === null ? fail("provider_unavailable") : { kind: "confirm", grant };
  }
  const handle = async (input: ConnectionsCallbackInput, status: boolean, signal?: AbortSignal): Promise<ConnectionsCallbackReport> => {
    const a = verifyConnectAttempt(configOf(deps).stateSecrets, input.attempt, now());
    if (!a) return { kind: "invalid" };
    const out = await settle(a, input, status, signal);
    return out.kind === "invalid" ? out : { ...out, tenantId: a.tenantId, connectionId: a.connectionId };
  };
  return {
    callback: (input: ConnectionsCallbackInput, signal?: AbortSignal) => handle(input, false, signal),
    status: (input: ConnectionsCallbackInput, signal?: AbortSignal) => handle(input, true, signal),
  };
}

export type ConnectionRunResult =
  | { readonly ok: true; readonly data: unknown; readonly truncated: boolean }
  | { readonly ok: false; readonly error: { readonly code: ConnectionToolErrorCode; readonly retryAfterSeconds?: number } };

const jsonSchemaOf = (schema: z.ZodType): Record<string, unknown> => {
  const { $schema: _, ...rest } = z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }) as Record<string, unknown>;
  return rest;
};

/** C-10: MCP tools for a `connections:read` token's tenant. */
export function createConnectionsTools(deps: EdgeDependencies, tenantId: string) {
  const tenant = uuidSchema.parse(tenantId);
  const fail = (code: ConnectionToolErrorCode, retryAfterSeconds?: number): ConnectionRunResult =>
    ({ ok: false, error: { code, ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }) } });
  const live = (id: string) => deps.db.tenant(tenant, (tx) => getConnection(tx, tenant, id));
  return {
    async list() { configOf(deps); return deps.db.tenant(tenant, (tx) => listLiveConnections(tx, tenant, 20)); },
    async tools(connectionId: string) {
      configOf(deps);
      const found = await live(connectionId);
      if (!found || (found.status !== "active" && found.status !== "reauthorize")) return null;
      return connectionToolkit(found.toolkit)?.tools.map(
        (t) => ({ name: t.name, description: t.description, inputSchema: jsonSchemaOf(t.inputSchema) }),
      ) ?? null;
    },
    async run(
      input: { connectionId: string; tool: string; arguments: Record<string, unknown> }, signal?: AbortSignal,
    ): Promise<ConnectionRunResult> {
      const connections = configOf(deps), found = await live(input.connectionId);
      if (!found || (found.status !== "active" && found.status !== "reauthorize")) return fail("not_found");
      if (found.status === "reauthorize") return fail("connection_needs_reconnect");
      const tool = catalogTool(found.toolkit, input.tool);
      if (!tool) return fail("not_found");
      if (Object.keys(input.arguments).some((k) => OVERRIDE_KEYS.has(k)) || !tool.input.safeParse(input.arguments).success) {
        return fail("invalid_arguments");
      }
      try {
        await chargeLimiter(connections.limiter, runCharges(tenant), signal);
        const ans = await tryConnector(connections.connector.run(
          { tenantId: tenant, connectionId: found.id, tool: tool.name, arguments: input.arguments }, withDeadline(signal)));
        return ans.outcome === "ok" ? { ok: true, data: ans.data, truncated: ans.truncated } : fail(ans.code, ans.retryAfterSeconds);
      } catch (e) {
        if (e instanceof ConnectionsRefused) {
          return e.kind === "rate_limited" ? fail("provider_rate_limited", e.retryAfterSeconds) : fail("provider_unavailable");
        }
        throw e;
      }
    },
  };
}
