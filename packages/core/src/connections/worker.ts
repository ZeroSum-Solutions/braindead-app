// Connections C-3, C-5, C-8, C-9, C-10, C-12, C-13: worker holding the only Composio client.
// Service role + explicit tenant_id, org budget, short conditional writes, MATERIALIZED SKIP LOCKED
// leases (no tx across I/O), ownership check before uninstall/delete. Logs carry IDs/codes/timings only.
import { z } from "zod";
import {
  CONNECTION_RESULT_MAX_BYTES, normalizeAccountLabel,
  type ConnectorCompleteResponse, type ConnectorRunResponse,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { pgCode } from "../crm/rows.js";
import type { NativeConnectionRow, NativeRunResult } from "../shopify/native-worker.js";
import { OVERRIDE_KEYS, catalogTool, catalogToolkit, type CatalogTool } from "./catalog.js";
import { ComposioError, completeDecision, liveDecision, type ComposioAccount, type ComposioClient } from "./composio.js";
import type { ConnectorLinkResult } from "./port.js";
import {
  HOUR, MINUTE, PassLimit, SECOND, createWorkerStore, safeReport, sqlCols, withDeadline, type PassContext,
} from "./shared.js";
import type { ConnectorEnv } from "./signing.js";
import { CONNECT_ATTEMPT_LIFETIME_MS } from "./tokens.js";

const LEASE_MS = MINUTE, UNVERIFIED_GIVE_UP_MS = 24 * HOUR, REDEMPTION_LEASE_MS = 8 * SECOND, COOLDOWN_SECONDS = 60;
const UNREMOVED_CODES: ReadonlySet<string> = new Set(["account_mismatch", "account_unverified"]);
const TRANSIENT_CODES = ["provider_unavailable", "provider_rate_limited", "not_configured"] as const;
const OWNED_END = "status=(CASE WHEN external_account_id IS NULL THEN 'swept' ELSE 'confirmed' END)::connection_attempt_status";

export const connectionsWorkerConfigSchema = z.strictObject({
  env: z.enum(["production", "preview"]),
  callbackUrl: z.url({ protocol: /^https?$/ }).max(2000),
  authConfigIds: z.record(z.string().regex(/^[a-z0-9_-]{1,40}$/), z.string().min(1).max(128)),
  passMs: z.number().int().positive().max(25 * SECOND).default(20 * SECOND),
  passMaxCalls: z.number().int().positive().max(2000).default(200),
  sweepGraceMs: z.number().int().positive().default(HOUR),
  healthIntervalMs: z.number().int().positive().default(24 * HOUR),
  attemptLifetimeMs: z.number().int().positive().default(CONNECT_ATTEMPT_LIFETIME_MS),
});
export type ConnectionsWorkerConfig = z.input<typeof connectionsWorkerConfigSchema>;
export type ConnectionsWorkerReport =
  | {
    readonly kind: "run"; readonly tenantId: string; readonly connectionId: string;
    readonly tool: string; readonly code: string; readonly ms: number;
  }
  | {
    readonly kind: "reauthorize"; readonly tenantId: string; readonly connectionId: string;
    readonly reason: "provider_status" | "auth_error";
  }
  | { readonly kind: "restored"; readonly tenantId: string; readonly connectionId: string }
  | { readonly kind: "disconnected"; readonly tenantId: string; readonly connectionId: string; readonly revokeFailed: boolean }
  | { readonly kind: "disconnect_retry" | "health_failed"; readonly tenantId: string; readonly connectionId: string; readonly code: string }
  | { readonly kind: "account_mismatch"; readonly tenantId: string; readonly connectionId?: string; readonly attemptId?: string }
  | { readonly kind: "swept"; readonly tenantId: string; readonly attemptId: string }
  | { readonly kind: "sweep_failed"; readonly tenantId: string; readonly attemptId: string; readonly code: string }
  | { readonly kind: "link_orphan"; readonly tenantId: string; readonly attemptId: string; readonly composioAccountId: string }
  | { readonly kind: "pass_stopped"; readonly why: "time" | "calls" | "budget" }
  | { readonly kind: "cooldown"; readonly env: string }
  | { readonly kind: "key_refused"; readonly env: string; readonly status: number }
  | {
    readonly kind: "link_refused"; readonly env: string; readonly status: number;
    readonly errorClass: "provider_refused" | "transient" | "unknown"; readonly requestId?: string;
  }
  | { readonly kind: "database_error"; readonly op: "budget"; readonly code: string };
export interface ConnectionsWorkerDeps {
  readonly service: <T>(work: (tx: Transaction) => Promise<T>) => Promise<T>;
  readonly composio: ComposioClient; readonly clock: { now(): Date };
  readonly config: ConnectionsWorkerConfig; readonly report?: (event: ConnectionsWorkerReport) => void;
  /** C-21..C-24: native Shopify tier port; Composio paths only handle `tier = 'composio'`. */
  readonly native?: {
    run(
      input: { row: NativeConnectionRow; tool: string; arguments: Record<string, unknown> }, signal?: AbortSignal,
    ): Promise<NativeRunResult>;
    finishDisconnect(row: NativeConnectionRow): Promise<"disconnected" | "pending">;
    pass(ctx: { readonly deadline: number }): Promise<{ refreshed: number }>;
  };
}
export interface ConnectionsPassResult {
  readonly disconnected: number; readonly swept: number; readonly checked: number; readonly composioCalls: number;
  readonly failed: number; readonly succeeded: number; readonly stopped: "time" | "calls" | "budget" | null;
}
export type ConnectorCancelOutcome =
  | { readonly outcome: "cancelled"; readonly revokeFailed: boolean }
  | { readonly outcome: "not_found" }
  | {
    readonly outcome: "refused"; readonly retryAfterSeconds?: number;
    readonly code: "account_mismatch" | "provider_rate_limited" | "in_progress";
  };

type RevokeOutcome = "revoked" | "failed" | null;
interface ConnectionRow {
  tenant_id: string; id: string; tier: "composio" | "native"; toolkit: string; composio_account_id: string;
  external_account_id: string; account_domain: string; status: "active" | "reauthorize" | "disconnecting" | "disconnected";
  reauthorize_reason: "provider_status" | "auth_error" | null; last_error_code: string | null;
  revoke_outcome: RevokeOutcome; claimed_until: Date | null;
}
interface AttemptRow {
  tenant_id: string; id: string; connection_id: string; toolkit: string; composio_account_id: string;
  auth_config_id: string; account_domain: string; status: "started" | "verified" | "confirmed" | "cancelling" | "cancelled" | "swept";
  session_presented_at: Date | null; external_account_id: string | null; last_error_code: string | null;
  revoke_outcome: RevokeOutcome; claimed_until: Date | null; expires_at: Date;
}
const CONNECTION_FIELDS = [
  "tenant_id", "id", "tier", "toolkit", "composio_account_id", "external_account_id", "account_domain",
  "status", "reauthorize_reason", "last_error_code", "revoke_outcome", "claimed_until",
] as const;
const ATTEMPT_FIELDS = [
  "tenant_id", "id", "connection_id", "toolkit", "composio_account_id", "auth_config_id", "account_domain",
  "status", "session_presented_at", "external_account_id", "last_error_code", "revoke_outcome", "claimed_until", "expires_at",
] as const;
const CONNECTION_COLUMNS = sqlCols(CONNECTION_FIELDS), ATTEMPT_COLUMNS = sqlCols(ATTEMPT_FIELDS);

class BudgetRefused extends Error { constructor(readonly retryAfterSeconds: number) { super("composio budget"); } }
type Removal =
  | { readonly outcome: "removed"; readonly revokeFailed: boolean }
  | { readonly outcome: "foreign" | "unverified" }
  | { readonly outcome: "failed"; readonly rateLimited: boolean };

/** C-3: `zsb:<env>:<tenantId>`, derived solely inside the worker. */
export const composioUserId = (env: ConnectorEnv, tenantId: string): string => `zsb:${env}:${tenantId.toLowerCase()}`;

/** Binary-search trims trailing items at `listPath` until JSON fits `maxBytes`. */
export function trimToSize(
  value: unknown, listPath: readonly string[], maxBytes: number,
): { readonly data: unknown; readonly truncated: boolean } | null {
  const size = (d: unknown) => Buffer.byteLength(JSON.stringify(d), "utf8");
  if (size(value) <= maxBytes) return { data: value, truncated: false };
  const copy = structuredClone(value) as unknown;
  let list: unknown = copy;
  for (const key of listPath) list = typeof list === "object" && list !== null ? (list as Record<string, unknown>)[key] : undefined;
  if (!Array.isArray(list)) return null;
  const orig = [...list];
  let lo = 0, hi = list.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    list.length = 0; list.push(...orig.slice(0, mid));
    if (size(copy) <= maxBytes) lo = mid; else hi = mid - 1;
  }
  list.length = 0; list.push(...orig.slice(0, lo));
  return size(copy) <= maxBytes ? { data: copy, truncated: true } : null;
}
const nativeRowOf = (r: ConnectionRow): NativeConnectionRow => ({
  tenant_id: r.tenant_id, id: r.id, external_account_id: r.external_account_id,
  account_domain: r.account_domain, status: r.status, last_error_code: r.last_error_code, revoke_outcome: r.revoke_outcome,
});

export function createConnectionsWorker(deps: ConnectionsWorkerDeps) {
  const config = connectionsWorkerConfigSchema.parse(deps.config);
  const { service, composio } = deps, now = () => deps.clock.now();
  const db = createWorkerStore(service, now, LEASE_MS);
  const userIdOf = (tenantId: string) => composioUserId(config.env, tenantId);
  let failedItems = 0, failedChecks = 0;
  const report = (e: ConnectionsWorkerReport) => {
    const isFail = e.kind === "sweep_failed" || e.kind === "disconnect_retry" || e.kind === "health_failed";
    if (isFail && e.code !== "not_configured") { failedItems += 1; if (e.kind === "health_failed") failedChecks += 1; }
    safeReport(deps.report, e);
  };

  async function budget(op: "take" | "cool"): Promise<number> {
    try {
      const r = await db.qRow<{ wait: string }>("SELECT public.connections_org_budget($1,$2,$3)::text AS wait", [now(), config.env, op]);
      return Number(r?.wait ?? 0);
    } catch (e) {
      const c = pgCode(e);
      report({ kind: "database_error", op: "budget", code: c && /^[0-9A-Z]{5}$/.test(c) ? c : "unknown" });
      throw e;
    }
  }
  const cooldown = async () => { await budget("cool").catch(() => undefined); report({ kind: "cooldown", env: config.env }); };
  async function spend<T>(pass: PassContext | undefined, work: () => Promise<T>): Promise<T> {
    if (pass) {
      if (now().getTime() >= pass.deadline) throw new PassLimit("time");
      if (pass.calls >= pass.maxCalls) throw new PassLimit("calls");
    }
    const wait = await budget("take");
    if (wait > 0) { if (pass) throw new PassLimit("budget"); throw new BudgetRefused(Math.max(1, Math.ceil(wait / SECOND))); }
    if (pass) pass.calls += 1;
    try { return await work(); } catch (e) {
      if (e instanceof ComposioError && e.kind === "rate_limited") await cooldown();
      if (e instanceof ComposioError && e.kind === "key_refused") report({ kind: "key_refused", env: config.env, status: e.status ?? 0 });
      throw e;
    }
  }
  const isRateLimit = (e: unknown) => e instanceof BudgetRefused || (e instanceof ComposioError && e.kind === "rate_limited");
  const retryAfterOf = (e: unknown) => (e instanceof BudgetRefused ? e.retryAfterSeconds : COOLDOWN_SECONDS);
  const accountMatches = (
    a: ComposioAccount | null, exp: { id: string; tenantId: string; toolkit: string; authConfigId: string },
  ): a is ComposioAccount => a !== null && a.id === exp.id && a.userId === userIdOf(exp.tenantId)
    && a.toolkit === exp.toolkit && a.authConfigId === exp.authConfigId;
  const loadAttempt = (tx: Transaction, t: string, id: string, lock = false) =>
    tx.query<AttemptRow>(
      `SELECT ${ATTEMPT_COLUMNS} FROM connection_attempts WHERE tenant_id=$1 AND id=$2${lock ? " FOR UPDATE" : ""}`,
      [t, id]).then((r) => r.rows[0] ?? null);
  const loadConnection = (t: string, id: string) =>
    db.qRow<ConnectionRow>(`SELECT ${CONNECTION_COLUMNS} FROM connections WHERE tenant_id=$1 AND id=$2`, [t, id]);
  const ownedByConnection = (tx: Transaction, a: AttemptRow) =>
    tx.query("SELECT 1 FROM connections WHERE (tenant_id=$1 AND id=$2) OR composio_account_id=$3 LIMIT 1",
      [a.tenant_id, a.connection_id, a.composio_account_id]).then((r) => (r.rowCount ?? 0) > 0);
  const installSharedWith = (tk: string, acct: string, domain: string, ext: string | null) => () => db.qHit(
    `SELECT 1 FROM connections WHERE toolkit=$1 AND composio_account_id IS DISTINCT FROM $2
     AND status IN ('active','reauthorize') AND (account_domain=$3 OR external_account_id=$4::text) LIMIT 1`, [tk, acct, domain, ext]);
  const updConn = (t: string, id: string, set: string, extra: readonly unknown[] = [], where = "") =>
    db.qOne(`UPDATE connections SET ${set} WHERE tenant_id=$1 AND id=$2${where}`, [t, id, ...extra]);
  const updAttempt = (t: string, id: string, set: string, extra: readonly unknown[] = [], where = "") =>
    db.qOne(`UPDATE connection_attempts SET ${set} WHERE tenant_id=$1 AND id=$2${where}`, [t, id, ...extra]);

  /** C-3, C-9, C-13: verifies ownership, uninstalls once via proxy (unless shared), then deletes. */
  async function removeAccount(
    target: {
      accountId: string; tenantId: string; toolkit: string; authConfigId: string;
      revoke: RevokeOutcome; installShared: () => Promise<boolean>;
    },
    recordRevoke: (outcome: "revoked" | "failed") => Promise<unknown>, pass: PassContext | undefined, signal?: AbortSignal,
  ): Promise<Removal> {
    let revoke = target.revoke;
    try {
      const account = await spend(pass, () => composio.getAccount(target.accountId, signal));
      if (!account) return { outcome: "removed", revokeFailed: revoke === "failed" };
      if (account.userId === null) return { outcome: "unverified" };
      const exp = { id: target.accountId, tenantId: target.tenantId, toolkit: target.toolkit, authConfigId: target.authConfigId };
      if (!accountMatches(account, exp)) return { outcome: "foreign" };
      if (revoke === null && !(await target.installShared())) {
        try {
          const uninstall = catalogToolkit(target.toolkit)?.uninstall;
          if (!uninstall) revoke = "failed";
          else {
            const req = { connectedAccountId: target.accountId, userId: userIdOf(target.tenantId), request: uninstall.request };
            const ans = await spend(pass, () => composio.proxy(req, signal));
            if (ans.status === 429) { await cooldown(); return { outcome: "failed", rateLimited: true }; }
            revoke = uninstall.confirms(ans) ? "revoked" : "failed";
          }
        } catch (e) {
          if (!(e instanceof ComposioError) || e.kind === "rate_limited") throw e;
          revoke = e.kind === "not_found" ? "revoked" : "failed";
        }
        await recordRevoke(revoke);
      }
      await spend(pass, () => composio.deleteAccount(target.accountId, signal));
      return { outcome: "removed", revokeFailed: revoke === "failed" };
    } catch (e) { if (e instanceof ComposioError) return { outcome: "failed", rateLimited: e.kind === "rate_limited" }; throw e; }
  }
  const removeAttemptAccount = (a: AttemptRow, pass: PassContext | undefined, signal?: AbortSignal) => removeAccount(
    {
      accountId: a.composio_account_id, tenantId: a.tenant_id, toolkit: a.toolkit, authConfigId: a.auth_config_id,
      revoke: a.revoke_outcome, installShared: installSharedWith(a.toolkit, a.composio_account_id, a.account_domain, a.external_account_id),
    },
    (o) => updAttempt(a.tenant_id, a.id, "revoke_outcome=$3, updated_at=$4", [o, now()], " AND revoke_outcome IS NULL"),
    pass, signal);

  async function link(
    input: {
      tenantId: string; toolkit: string; attemptId: string; connectionId: string;
      shopDomain: string; createdBy: string; browserHash: string;
    },
    signal?: AbortSignal,
  ): Promise<ConnectorLinkResult> {
    const authConfigId = config.authConfigIds[input.toolkit];
    // C-4, C-18: pre-provider refusals carry `beforeProvider: true`; native tier disables Composio Shopify link.
    if (!catalogToolkit(input.toolkit) || !authConfigId || (input.toolkit === "shopify" && deps.native)) {
      return { outcome: "refused", code: "not_found", beforeProvider: true };
    }
    const started = now(), expiresAt = new Date(started.getTime() + config.attemptLifetimeMs);
    const insertAttempt = (accountId: string, status: "started" | "cancelling") => db.q(
      `INSERT INTO connection_attempts (tenant_id,id,connection_id,toolkit,composio_account_id,auth_config_id,
         account_domain,created_by,browser_hash,status,expires_at,created_at,updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$12)`,
      [input.tenantId, input.attemptId, input.connectionId, input.toolkit, accountId, authConfigId,
        input.shopDomain, input.createdBy, input.browserHash, status, expiresAt, started]);
    // B-7: delete orphan accounts not recorded anywhere; fallback to a `cancelling` attempt row, then alert operator.
    const compensate = async (accountId: string) => {
      const taken = await db.qHit(
        "SELECT 1 FROM connection_attempts WHERE composio_account_id=$1"
        + " UNION ALL SELECT 1 FROM connections WHERE composio_account_id=$1 LIMIT 1", [accountId]);
      if (taken) return;
      const target = { accountId, tenantId: input.tenantId, toolkit: input.toolkit, authConfigId,
        revoke: "revoked" as const, installShared: async () => false };
      const r = await removeAccount(target, async () => undefined, undefined, signal).catch(() => ({ outcome: "failed" as const }));
      if (r.outcome === "removed") return;
      try { await insertAttempt(accountId, "cancelling"); }
      catch { report({ kind: "link_orphan", tenantId: input.tenantId, attemptId: input.attemptId, composioAccountId: accountId }); }
    };
    let providerCalled = false, made;
    try {
      made = await spend(undefined, () => {
        providerCalled = true;
        return composio.link({ authConfigId, userId: userIdOf(input.tenantId), callbackUrl: config.callbackUrl }, signal);
      });
    } catch (e) {
      if (e instanceof ComposioError && e.accountId !== undefined) await compensate(e.accountId);
      if (e instanceof ComposioError && e.kind !== "rate_limited") {
        const reqId = e.requestId === undefined ? {} : { requestId: e.requestId };
        report({ kind: "link_refused", env: config.env, status: e.status ?? 0, errorClass: e.errorClass, ...reqId });
      }
      const before = providerCalled ? {} : { beforeProvider: true as const };
      return isRateLimit(e)
        ? { outcome: "refused", code: "provider_rate_limited", retryAfterSeconds: retryAfterOf(e), ...before }
        : { outcome: "refused", code: "provider_unavailable", ...before };
    }
    try { await insertAttempt(made.connectedAccountId, "started"); }
    catch { await compensate(made.connectedAccountId); return { outcome: "refused", code: "provider_unavailable" }; }
    return {
      outcome: "linked", redirectUrl: made.redirectUrl, composioAccountId: made.connectedAccountId,
      authConfigId, expiresAt: expiresAt.toISOString(),
    };
  }

  async function complete(
    input: { tenantId: string; attemptId: string; sessionUri: string | null }, signal?: AbortSignal,
  ): Promise<ConnectorCompleteResponse> {
    type Refused = Extract<ConnectorCompleteResponse, { outcome: "refused" }>;
    const refused = (reason: Refused["reason"]): Refused => ({ outcome: "refused", reason });
    let presentedBefore = false, leaseEnd: Date | null = null;
    const gate = await service(async (tx): Promise<AttemptRow | Refused> => {
      const a = await loadAttempt(tx, input.tenantId, input.attemptId, true);
      if (!a || a.status === "cancelling" || a.status === "cancelled" || a.status === "swept") return refused("invalid_attempt");
      if (a.status === "confirmed") return refused("conflict");
      if (a.expires_at.getTime() <= now().getTime()) return refused("expired");
      if (a.status === "started") {
        presentedBefore = a.session_presented_at !== null;
        if (a.claimed_until && a.claimed_until.getTime() > now().getTime()) return refused("rate_limited");
        if (input.sessionUri !== null) {
          leaseEnd = new Date(now().getTime() + REDEMPTION_LEASE_MS);
          await tx.query(
            "UPDATE connection_attempts SET session_presented_at=coalesce(session_presented_at,$3), claimed_until=$4, updated_at=$3"
            + " WHERE tenant_id=$1 AND id=$2", [input.tenantId, input.attemptId, now(), leaseEnd]);
        } else if (a.session_presented_at === null) return refused("not_connected");
      }
      return a;
    });
    if ("outcome" in gate) return gate;
    const toolkit = catalogToolkit(gate.toolkit);
    if (!toolkit) return refused("not_connected");
    const userId = userIdOf(input.tenantId);
    const clearMarker = () => updAttempt(
      input.tenantId, input.attemptId, "session_presented_at=NULL, updated_at=$3", [now()], " AND status='started'");
    const definitive = async (reason: Refused["reason"] = "not_connected"): Promise<Refused> => {
      await clearMarker(); return refused(reason);
    };
    try {
      if (input.sessionUri !== null && gate.status === "started") {
        try {
          try {
            const redeemed = await spend(undefined, () => composio.completeAuth({ sessionUri: input.sessionUri!, userId }, signal));
            if (redeemed.connectedAccountId !== gate.composio_account_id) {
              const sib = await db.qOne(
                "SELECT 1 FROM connection_attempts WHERE tenant_id=$1 AND composio_account_id=$2 AND id<>$3",
                [input.tenantId, redeemed.connectedAccountId, input.attemptId]);
              return await definitive(sib ? "attempt_changed" : "not_connected");
            }
            if (redeemed.toolkit !== null && redeemed.toolkit.toLowerCase() !== gate.toolkit) return await definitive();
          } catch (e) {
            if (e instanceof ComposioError && e.kind === "bad_request") return await definitive();
            // A-4: 404 is recoverable only after a prior presentation whose answer may have been lost.
            if (e instanceof ComposioError && e.kind === "not_found") { if (!presentedBefore) return await definitive(); }
            else {
              const noRedeem = e instanceof BudgetRefused
                || (e instanceof ComposioError && (e.kind === "rate_limited" || e.kind === "key_refused"));
              if (noRedeem) await clearMarker();
              throw e;
            }
          }
        } finally {
          if (leaseEnd !== null) {
            await db.release("connection_attempts", { tenant_id: input.tenantId, id: input.attemptId, claimed_until: leaseEnd });
          }
        }
      }
      const account = await spend(undefined, () => composio.getAccount(gate.composio_account_id, signal));
      const exp = { id: gate.composio_account_id, tenantId: input.tenantId, toolkit: gate.toolkit, authConfigId: gate.auth_config_id };
      if (!accountMatches(account, exp)) return refused("not_connected");
      const decision = completeDecision(account.status);
      if (decision !== "go") return decision === "pending" ? { outcome: "pending" } : refused("not_connected");
      const idRes = await spend(undefined, () => composio.execute({
        slug: toolkit.identity.slug, version: toolkit.identity.version, userId,
        connectedAccountId: gate.composio_account_id, arguments: { ...toolkit.identity.arguments },
      }, signal));
      if (idRes.kind !== "ok") {
        if (idRes.reason === "rate_limited") { await cooldown(); return refused("rate_limited"); }
        return refused(idRes.reason === "auth" || idRes.reason === "forbidden" ? "not_connected" : "provider_unavailable");
      }
      const shop = toolkit.identity.project(idRes.data);
      if (!shop) return refused("provider_unavailable");
      if (shop.domain !== gate.account_domain) return refused("not_connected");
      const moved = await db.qOne(
        "UPDATE connection_attempts SET status='verified', external_account_id=$4, updated_at=$3"
        + " WHERE tenant_id=$1 AND id=$2 AND status IN ('started','verified') AND (external_account_id IS NULL OR external_account_id=$4)",
        [input.tenantId, input.attemptId, now(), shop.externalAccountId]);
      return moved
        ? {
          outcome: "verified", composioAccountId: gate.composio_account_id, externalAccountId: shop.externalAccountId,
          accountDomain: shop.domain, accountLabel: normalizeAccountLabel(shop.name) ?? gate.account_domain,
        } : refused("invalid_attempt");
    } catch (e) {
      if (e instanceof BudgetRefused || e instanceof ComposioError) {
        return refused(isRateLimit(e) ? "rate_limited" : "provider_unavailable");
      }
      throw e;
    }
  }

  /** C-5, B-10: marks attempt `cancelling` under lock, leases it, then removes the account. */
  async function cancel(input: { tenantId: string; attemptId: string }, signal?: AbortSignal): Promise<ConnectorCancelOutcome> {
    type Gate = { kind: "answer"; answer: ConnectorCancelOutcome } | { kind: "work"; attempt: AttemptRow };
    const gate = await service(async (tx): Promise<Gate> => {
      const a = await loadAttempt(tx, input.tenantId, input.attemptId, true);
      if (!a || a.status === "confirmed") return { kind: "answer", answer: { outcome: "not_found" } };
      if (a.status !== "cancelled" && a.status !== "swept" && (await ownedByConnection(tx, a))) {
        await tx.query(`UPDATE connection_attempts SET ${OWNED_END}, updated_at=$3 WHERE tenant_id=$1 AND id=$2`,
          [a.tenant_id, a.id, now()]);
        return { kind: "answer", answer: { outcome: "not_found" } };
      }
      if (a.status === "cancelled" || a.status === "swept") {
        const revokeFailed = a.revoke_outcome === "failed" || UNREMOVED_CODES.has(a.last_error_code ?? "");
        return { kind: "answer", answer: { outcome: "cancelled", revokeFailed } };
      }
      const leased = a.claimed_until !== null && a.claimed_until.getTime() > now().getTime();
      const until = new Date(now().getTime() + LEASE_MS);
      await tx.query(
        `UPDATE connection_attempts SET status='cancelling', updated_at=$3${leased ? "" : ", claimed_until=$4"}
         WHERE tenant_id=$1 AND id=$2 AND status IN ('started','verified','cancelling')`,
        [input.tenantId, input.attemptId, now(), ...(leased ? [] : [until])]);
      if (leased) {
        const retryAfterSeconds = Math.max(1, Math.ceil((a.claimed_until!.getTime() - now().getTime()) / SECOND));
        return { kind: "answer", answer: { outcome: "refused", code: "in_progress", retryAfterSeconds } };
      }
      return { kind: "work", attempt: { ...a, status: "cancelling", claimed_until: until } };
    });
    if (gate.kind === "answer") return gate.answer;
    const a = gate.attempt;
    try {
      let removal: Removal;
      try { removal = await removeAttemptAccount(a, undefined, signal); }
      catch (e) {
        if (isRateLimit(e)) return { outcome: "refused", code: "provider_rate_limited", retryAfterSeconds: retryAfterOf(e) };
        throw e;
      }
      const finish = (code: string | null) => db.q(
        `UPDATE connection_attempts SET status='cancelled', last_error_code=coalesce($4,last_error_code),
           claimed_until=NULL, updated_at=$3 WHERE tenant_id=$1 AND id=$2 AND status='cancelling'`,
        [a.tenant_id, a.id, now(), code]);
      if (removal.outcome === "removed") { await finish(null); return { outcome: "cancelled", revokeFailed: removal.revokeFailed }; }
      if (removal.outcome === "foreign") {
        await finish("account_mismatch");
        report({ kind: "account_mismatch", tenantId: a.tenant_id, attemptId: a.id });
        return { outcome: "refused", code: "account_mismatch" };
      }
      if (removal.outcome === "unverified") return { outcome: "cancelled", revokeFailed: true };
      if (removal.outcome === "failed" && removal.rateLimited) {
        return { outcome: "refused", code: "provider_rate_limited", retryAfterSeconds: COOLDOWN_SECONDS };
      }
      await updAttempt(a.tenant_id, a.id, "last_error_code='delete_failed', updated_at=$3", [now()]);
      throw new ComposioError("unavailable");
    } finally { await db.release("connection_attempts", a); }
  }

  /** B-9: shared post-call guard, projection, size trim, and `provider_permission_denied` clear for both tiers. */
  async function finalizeRun(
    row: ConnectionRow, tool: CatalogTool, rawData: unknown, input: { tenantId: string; connectionId: string; tool: string },
    fail: (code: Extract<ConnectorRunResponse, { outcome: "error" }>["code"], retryAfterSeconds?: number) => ConnectorRunResponse,
    started: number, expectedAccountId: string | null,
  ): Promise<ConnectorRunResponse> {
    const after = await loadConnection(input.tenantId, input.connectionId);
    const gone = !after || (expectedAccountId !== null && after.composio_account_id !== expectedAccountId)
      || after.status === "disconnecting" || after.status === "disconnected";
    if (gone) return fail("not_found");
    if (after.status !== "active") return fail("connection_needs_reconnect");
    const projected = tool.project(rawData);
    const trimmed = projected === undefined ? null : trimToSize(projected, tool.listPath, CONNECTION_RESULT_MAX_BYTES);
    if (!trimmed) return fail("provider_unavailable");
    if (after.last_error_code === "provider_permission_denied") {
      const acctSql = expectedAccountId === null ? "" : " AND composio_account_id=$4";
      await db.q(
        `UPDATE connections SET last_error_code=NULL, updated_at=$3
         WHERE tenant_id=$1 AND id=$2 AND status='active' AND last_error_code='provider_permission_denied'${acctSql}`,
        [input.tenantId, row.id, now(), ...(expectedAccountId === null ? [] : [expectedAccountId])]);
    }
    report({
      kind: "run", tenantId: input.tenantId, connectionId: input.connectionId, tool: input.tool, code: "ok", ms: now().getTime() - started,
    });
    return { outcome: "ok", data: trimmed.data, truncated: trimmed.truncated };
  }

  async function run(
    input: { tenantId: string; connectionId: string; tool: string; arguments: Record<string, unknown> }, signal?: AbortSignal,
  ): Promise<ConnectorRunResponse> {
    const started = now().getTime();
    const fail = (
      code: Extract<ConnectorRunResponse, { outcome: "error" }>["code"], retryAfterSeconds?: number,
    ): ConnectorRunResponse => {
      report({
        kind: "run", tenantId: input.tenantId, connectionId: input.connectionId, tool: input.tool, code, ms: now().getTime() - started,
      });
      return { outcome: "error", code, ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }) };
    };
    const row = await loadConnection(input.tenantId, input.connectionId);
    if (!row || (row.status !== "active" && row.status !== "reauthorize")) return fail("not_found");
    if (row.status === "reauthorize") return fail("connection_needs_reconnect");
    const tool = catalogTool(row.toolkit, input.tool);
    if (!tool) return fail("not_found");
    const args = Object.keys(input.arguments).some((k) => OVERRIDE_KEYS.has(k)) ? null : tool.input.safeParse(input.arguments);
    if (!args?.success) return fail("invalid_arguments");
    if (row.tier === "native") {
      if (!deps.native) return fail("provider_unavailable");
      const ans = await deps.native.run({ row: nativeRowOf(row), tool: input.tool, arguments: args.data }, signal);
      return ans.kind === "error"
        ? fail(ans.code, ans.retryAfterSeconds) : finalizeRun(row, tool, ans.projected, input, fail, started, null);
    }
    const authConfigId = config.authConfigIds[row.toolkit];
    if (!authConfigId) return fail("provider_unavailable");
    try {
      const account = await spend(undefined, () => composio.getAccount(row.composio_account_id, signal));
      const exp = { id: row.composio_account_id, tenantId: input.tenantId, toolkit: row.toolkit, authConfigId };
      if (!accountMatches(account, exp) || liveDecision(account.status) !== "active") {
        await markReauthorize(input.tenantId, row.id, "provider_status");
        return fail("connection_needs_reconnect");
      }
      const out = await spend(undefined, () => composio.execute({
        slug: tool.slug, version: tool.version, userId: userIdOf(input.tenantId),
        connectedAccountId: row.composio_account_id, arguments: tool.toArguments(args.data, now()),
      }, signal));
      if (out.kind === "failed") {
        if (out.reason === "auth") {
          await markReauthorize(input.tenantId, row.id, "auth_error");
          return fail("connection_needs_reconnect");
        }
        if (out.reason === "forbidden") {
          await updConn(row.tenant_id, row.id, "last_error_code='provider_permission_denied', updated_at=$3",
            [now(), row.composio_account_id], " AND status='active' AND composio_account_id=$4");
          return fail("provider_permission_denied");
        }
        if (out.reason === "rate_limited") { await cooldown(); return fail("provider_rate_limited", COOLDOWN_SECONDS); }
        return fail("provider_unavailable");
      }
      return await finalizeRun(row, tool, out.data, input, fail, started, row.composio_account_id);
    } catch (e) {
      if (isRateLimit(e)) return fail("provider_rate_limited", retryAfterOf(e));
      if (e instanceof ComposioError) return fail("provider_unavailable");
      throw e;
    }
  }

  /** C-8: auth_error outranks provider_status; disconnecting/disconnected rows never move. */
  async function markReauthorize(tenantId: string, id: string, reason: "provider_status" | "auth_error"): Promise<void> {
    const moved = await db.qOne(
      `UPDATE connections SET status='reauthorize', reauthorize_reason=$3::connection_reauthorize_reason,
         last_checked_at=$4, updated_at=$4,
         last_error_code=CASE WHEN last_error_code='provider_permission_denied' THEN NULL ELSE last_error_code END
       WHERE tenant_id=$1 AND id=$2
         AND (status='active' OR ($3::text='auth_error' AND status='reauthorize' AND reauthorize_reason='provider_status'))`,
      [tenantId, id, reason, now()]);
    if (moved) report({ kind: "reauthorize", tenantId, connectionId: id, reason });
  }

  async function finishDisconnect(
    row: ConnectionRow, pass: PassContext | undefined, signal?: AbortSignal,
  ): Promise<"disconnected" | "pending"> {
    if (row.tier === "native") {
      if (!deps.native) return "pending";
      const out = await deps.native.finishDisconnect(nativeRowOf(row));
      report(out === "disconnected"
        ? { kind: "disconnected", tenantId: row.tenant_id, connectionId: row.id, revokeFailed: false }
        : { kind: "disconnect_retry", tenantId: row.tenant_id, connectionId: row.id, code: "delete_failed" });
      return out;
    }
    const retry = async (code: string) => {
      await updConn(row.tenant_id, row.id, "last_error_code=$3, updated_at=$4", [code, now()], " AND status='disconnecting'");
      report({ kind: "disconnect_retry", tenantId: row.tenant_id, connectionId: row.id, code });
      return "pending" as const;
    };
    const authConfigId = config.authConfigIds[row.toolkit];
    if (!authConfigId) return retry("not_configured");
    const removal = await removeAccount(
      {
        accountId: row.composio_account_id, tenantId: row.tenant_id, toolkit: row.toolkit, authConfigId, revoke: row.revoke_outcome,
        installShared: installSharedWith(row.toolkit, row.composio_account_id, row.account_domain, row.external_account_id),
      },
      (o) => updConn(row.tenant_id, row.id, "revoke_outcome=$3, updated_at=$4",
        [o, now()], " AND status='disconnecting' AND revoke_outcome IS NULL"),
      pass, signal);
    if (removal.outcome === "failed") return retry("delete_failed");
    const mismatch = removal.outcome !== "removed", revokeFailed = removal.outcome === "removed" && removal.revokeFailed;
    if (mismatch) report({ kind: "account_mismatch", tenantId: row.tenant_id, connectionId: row.id });
    await db.q(
      `UPDATE connections SET status='disconnected', account_label=NULL, last_error_code=$3, last_checked_at=$4,
         claimed_until=NULL, updated_at=$4 WHERE tenant_id=$1 AND id=$2 AND status='disconnecting'`,
      [row.tenant_id, row.id, mismatch ? "account_mismatch" : revokeFailed ? "revoke_failed" : null, now()]);
    report({ kind: "disconnected", tenantId: row.tenant_id, connectionId: row.id, revokeFailed: revokeFailed || mismatch });
    return "disconnected";
  }

  async function disconnect(
    input: { tenantId: string; connectionId: string }, signal?: AbortSignal,
  ): Promise<{ outcome: "disconnected" | "pending" | "not_found" }> {
    const row = await loadConnection(input.tenantId, input.connectionId);
    if (!row || (row.status !== "disconnected" && row.status !== "disconnecting")) return { outcome: "not_found" };
    if (row.status === "disconnected") return { outcome: "disconnected" };
    const claimed = await db.lease<ConnectionRow>(
      "connections", CONNECTION_FIELDS, "tenant_id=$4 AND id=$5 AND status='disconnecting'", "id", [input.tenantId, input.connectionId]);
    if (!claimed) return { outcome: "pending" };
    try { return { outcome: await finishDisconnect(claimed, undefined, signal) }; }
    catch (e) { if (e instanceof BudgetRefused) return { outcome: "pending" }; throw e; }
    finally { await db.release("connections", claimed); }
  }

  const takeNonce = (jti: string, expiresAt: Date) =>
    db.qOne("INSERT INTO connector_request_nonces (jti, expires_at) VALUES ($1,$2) ON CONFLICT (jti) DO NOTHING", [jti, expiresAt]);

  async function sweepAttempt(a: AttemptRow, ctx: PassContext, signal?: AbortSignal): Promise<boolean> {
    const end = (status: "swept" | "cancelled", code: string | null) => updAttempt(
      a.tenant_id, a.id, "status=$3, last_error_code=coalesce($5,last_error_code), claimed_until=NULL, updated_at=$4",
      [status, now(), code], " AND status IN ('started','verified','cancelling')");
    if (await service((tx) => ownedByConnection(tx, a))) {
      await db.q(
        `UPDATE connection_attempts SET ${OWNED_END}, claimed_until=NULL, updated_at=$3
         WHERE tenant_id=$1 AND id=$2 AND status IN ('started','verified','cancelling')`, [a.tenant_id, a.id, now()]);
      return false;
    }
    const done = a.status === "cancelling" ? "cancelled" : "swept";
    const removal = await removeAttemptAccount(a, ctx, signal);
    if (removal.outcome === "removed") {
      await end(done, null); report({ kind: "swept", tenantId: a.tenant_id, attemptId: a.id }); return true;
    }
    if (removal.outcome === "foreign") {
      await end(done, "account_mismatch");
      report({ kind: "account_mismatch", tenantId: a.tenant_id, attemptId: a.id });
      return true;
    }
    if (removal.outcome === "unverified") {
      report({ kind: "sweep_failed", tenantId: a.tenant_id, attemptId: a.id, code: "account_unverified" });
      if (now().getTime() < a.expires_at.getTime() + config.sweepGraceMs + UNVERIFIED_GIVE_UP_MS) return false;
      await end(done, "account_unverified"); return true;
    }
    await updAttempt(a.tenant_id, a.id, "last_error_code='delete_failed', updated_at=$3", [now()]);
    report({ kind: "sweep_failed", tenantId: a.tenant_id, attemptId: a.id, code: "delete_failed" });
    return false;
  }

  /** C-8: conditional health updates never undo `auth_error`, `disconnecting`, or `provider_permission_denied`. */
  async function healthCheck(row: ConnectionRow, ctx: PassContext, signal?: AbortSignal): Promise<void> {
    const authConfigId = config.authConfigIds[row.toolkit];
    const markErr = async (code: string, stamp: boolean) => {
      await db.q(
        `UPDATE connections SET ${stamp ? "last_checked_at=$4, " : ""}updated_at=$4,
           last_error_code=CASE WHEN last_error_code='provider_permission_denied' THEN last_error_code ELSE $3 END
         WHERE tenant_id=$1 AND id=$2 AND status IN ('active','reauthorize')`, [row.tenant_id, row.id, code, now()]);
      report({ kind: "health_failed", tenantId: row.tenant_id, connectionId: row.id, code });
    };
    if (!authConfigId) return markErr("not_configured", true);
    let account: ComposioAccount | null;
    try { account = await spend(ctx, () => composio.getAccount(row.composio_account_id, signal)); } catch (e) {
      if (e instanceof PassLimit || !(e instanceof ComposioError)) throw e;
      return markErr(e.kind === "rate_limited" ? "provider_rate_limited" : "provider_unavailable", false);
    }
    const exp = { id: row.composio_account_id, tenantId: row.tenant_id, toolkit: row.toolkit, authConfigId };
    if (!accountMatches(account, exp) || liveDecision(account.status) !== "active") {
      const moved = await db.qOne(
        "UPDATE connections SET status='reauthorize', reauthorize_reason='provider_status', last_checked_at=$3, updated_at=$3"
        + " WHERE tenant_id=$1 AND id=$2 AND status='active'", [row.tenant_id, row.id, now()]);
      if (moved) report({ kind: "reauthorize", tenantId: row.tenant_id, connectionId: row.id, reason: "provider_status" });
      else await db.q(
        "UPDATE connections SET last_checked_at=$3, updated_at=$3 WHERE tenant_id=$1 AND id=$2 AND status='reauthorize'",
        [row.tenant_id, row.id, now()]);
      return;
    }
    const restored = await db.qOne(
      `UPDATE connections SET status='active', reauthorize_reason=NULL, last_error_code=NULL, last_checked_at=$3, updated_at=$3
       WHERE tenant_id=$1 AND id=$2 AND status='reauthorize' AND reauthorize_reason='provider_status'
         AND NOT EXISTS (SELECT 1 FROM connections o WHERE o.tenant_id=$1 AND o.toolkit=$4 AND o.id<>$2
           AND o.status IN ('active','reauthorize','disconnecting'))`, [row.tenant_id, row.id, now(), row.toolkit]);
    if (restored) { report({ kind: "restored", tenantId: row.tenant_id, connectionId: row.id }); return; }
    await db.q(
      `UPDATE connections SET last_checked_at=$3, updated_at=$3,
         last_error_code=CASE WHEN status='active' AND last_error_code=ANY($4::text[]) THEN NULL ELSE last_error_code END
       WHERE tenant_id=$1 AND id=$2 AND status IN ('active','reauthorize')`, [row.tenant_id, row.id, now(), [...TRANSIENT_CODES]]);
  }

  async function pass(callerSignal?: AbortSignal): Promise<ConnectionsPassResult> {
    const failedBefore = failedItems, failedChecksBefore = failedChecks;
    const ctx: PassContext = { deadline: now().getTime() + config.passMs, calls: 0, maxCalls: config.passMaxCalls };
    const signal = withDeadline(callerSignal, config.passMs);
    const result = { disconnected: 0, swept: 0, checked: 0 };
    let stopped: ConnectionsPassResult["stopped"] = null;
    try {
      await db.each<ConnectionRow>(ctx, "connections", CONNECTION_FIELDS, "status='disconnecting'", "updated_at, id", [],
        async (row) => { if ((await finishDisconnect(row, ctx, signal)) === "disconnected") result.disconnected += 1; });
      await db.each<AttemptRow>(ctx, "connection_attempts", ATTEMPT_FIELDS,
        "status='cancelling' OR (status IN ('started','verified') AND expires_at + ($4::bigint * interval '1 millisecond') <= $2)",
        "expires_at, id", [config.sweepGraceMs], async (a) => { if (await sweepAttempt(a, ctx, signal)) result.swept += 1; });
      await db.each<ConnectionRow>(ctx, "connections", CONNECTION_FIELDS,
        "tier='composio' AND status IN ('active','reauthorize') AND last_checked_at <= $4",
        "last_checked_at, id", [new Date(now().getTime() - config.healthIntervalMs)],
        async (row) => { await healthCheck(row, ctx, signal); result.checked += 1; });
    } catch (e) { if (!(e instanceof PassLimit)) throw e; stopped = e.why; report({ kind: "pass_stopped", why: e.why }); }
    if (deps.native) { try { await deps.native.pass({ deadline: ctx.deadline }); } catch (e) { if (!(e instanceof PassLimit)) throw e; } }
    await db.q("DELETE FROM connector_request_nonces WHERE expires_at < $1", [now()]);
    const succeeded = result.disconnected + result.swept + result.checked - (failedChecks - failedChecksBefore);
    return { ...result, composioCalls: ctx.calls, failed: failedItems - failedBefore, succeeded: Math.max(0, succeeded), stopped };
  }

  return { link, complete, cancel, run, disconnect, pass, takeNonce, config };
}
export type ConnectionsWorker = ReturnType<typeof createConnectionsWorker>;
