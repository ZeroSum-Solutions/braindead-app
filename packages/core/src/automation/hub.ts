// Hub access (H-3, H-8): token-scoped reads under shared token lock and hourly usage counters.
import {
  listBookingsQuerySchema, listContactsQuerySchema, listDealsQuerySchema, listThreadsQuerySchema,
  resultsQuerySchema, TenantDenied, threadIdSchema, uuidSchema, type AutomationUsage, type ReadScope,
} from "@zs/contracts";
import type { Transaction, TransactionOptions } from "@zs/db";
import { getBusinessProfile } from "../business/index.js";
import { iso } from "../crm/rows.js";
import { parseInput, type EdgeDependencies } from "../edge/session.js";
import { listBookings, listResources } from "../reads/booking.js";
import { getContact, listContacts, listDeals, listPipelines } from "../reads/crm.js";
import { homeResults } from "../reads/home.js";
import { getThread, listThreads } from "../reads/inbox.js";
import type { AutomationPrincipal } from "./inbound.js";
import { guardToken } from "./guard.js";
import { loadToken } from "./records.js";
import { clockNow, many } from "./worker-loop.js";

const HOUR_MS = 3_600_000;
export const USAGE_RETENTION_DAYS = 30;
export const USAGE_READ_HOURS = 168;
export const USAGE_PRUNE_BATCH = 1_000;
export const USAGE_PRUNE_MAX_BATCHES = 5;
const hourOf = (instant: Date) => new Date(Math.floor(instant.getTime() / HOUR_MS) * HOUR_MS);

/** H-3: shared lock on token row, clock read after lock, scope checked before any business row is read. */
export function createTokenReads(deps: EdgeDependencies) {
  const guarded = <T>(p: AutomationPrincipal, scope: ReadScope, work: (tx: Transaction, now: Date) => Promise<T>): Promise<T> =>
    deps.db.tenant(p.tenantId, async (tx) => {
      const { row, now } = await guardToken(tx, deps.clock, p.tenantId, p.tokenId, "share");
      if (!row.scopes.includes(scope)) throw new TenantDenied();
      return work(tx, now);
    });
  const withArg = <A, R>(
    scope: ReadScope, schema: Parameters<typeof parseInput<A>>[0], label: string,
    fn: (tx: Transaction, tenantId: string, arg: A, now: Date) => Promise<R>,
  ) => (p: AutomationPrincipal, raw: unknown) => {
    const arg = parseInput(schema, raw, label);
    return guarded(p, scope, (tx, now) => fn(tx, p.tenantId, arg, now));
  };

  return {
    guard: (p: AutomationPrincipal, scope: ReadScope) => guarded(p, scope, async () => undefined),
    listContacts: withArg("contacts:read", listContactsQuerySchema, "query", listContacts),
    getContact: withArg("contacts:read", uuidSchema, "contact ID", getContact),
    listPipelines: (p: AutomationPrincipal) =>
      guarded(p, "deals:read", async (tx) => ({ items: await listPipelines(tx, p.tenantId) })),
    listDeals: withArg("deals:read", listDealsQuerySchema, "query", listDeals),
    listResources: (p: AutomationPrincipal) =>
      guarded(p, "bookings:read", async (tx) => ({ items: await listResources(tx, p.tenantId) })),
    listBookings: withArg("bookings:read", listBookingsQuerySchema, "query", listBookings),
    listThreads: withArg("inbox:read", listThreadsQuerySchema, "query", (tx, t, q) => listThreads(tx, t, q)),
    getThread: withArg("inbox:read", threadIdSchema, "thread ID", (tx, t, id) => getThread(tx, t, id)),
    homeResults: withArg("results:read", resultsQuerySchema, "query", (tx, t, q, now) => homeResults(tx, t, q, now.getTime())),
    getBusiness: (p: AutomationPrincipal) => guarded(p, "business:read", (tx) => getBusinessProfile(tx, p.tenantId)),
  };
}
export type TokenReads = ReturnType<typeof createTokenReads>;

export interface UsageDelta {
  readonly requests: number; readonly reads: number; readonly proposals: number; readonly refusals: number;
}

export async function recordTokenUsage(
  deps: Pick<EdgeDependencies, "db" | "clock">,
  principal: Pick<AutomationPrincipal, "tenantId" | "tokenId">,
  delta: UsageDelta, options?: TransactionOptions,
): Promise<void> {
  const hour = hourOf(clockNow(deps.clock));
  await deps.db.tenant(principal.tenantId, (tx) => tx.query(
    `INSERT INTO automation_token_usage (tenant_id,token_id,hour,requests,reads,proposals,refusals)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (tenant_id,token_id,hour) DO UPDATE SET
       requests=automation_token_usage.requests+EXCLUDED.requests, reads=automation_token_usage.reads+EXCLUDED.reads,
       proposals=automation_token_usage.proposals+EXCLUDED.proposals, refusals=automation_token_usage.refusals+EXCLUDED.refusals`,
    [principal.tenantId, principal.tokenId, hour, delta.requests, delta.reads, delta.proposals, delta.refusals]), options);
}

interface UsageRow { hour: Date; requests: number; reads: number; proposals: number; refusals: number }

export async function readTokenUsage(
  tx: Transaction, tenantId: string, tokenId: string, now: Date,
): Promise<AutomationUsage | null> {
  if (!(await loadToken(tx, tenantId, tokenId))) return null;
  const current = hourOf(now);
  const from = new Date(current.getTime() - (USAGE_READ_HOURS - 1) * HOUR_MS);
  const rows = await many<UsageRow>(tx,
    `SELECT hour, requests, reads, proposals, refusals FROM automation_token_usage
      WHERE tenant_id=$1 AND token_id=$2 AND hour >= $3 AND hour <= $4 ORDER BY hour`,
    [tenantId, tokenId, from, current]);
  const sum = (f: keyof Omit<UsageRow, "hour">) => rows.reduce((n, r) => n + r[f], 0);
  return {
    tokenId, from: iso(from), to: iso(now),
    hours: rows.map((r) => ({
      hour: iso(r.hour), requests: r.requests, reads: r.reads, proposals: r.proposals, refusals: r.refusals,
    })),
    totals: { requests: sum("requests"), reads: sum("reads"), proposals: sum("proposals"), refusals: sum("refusals") },
  };
}

export async function pruneUsageRows(
  now: Date, batch: (before: Date, limit: number) => Promise<number>,
  limit = USAGE_PRUNE_BATCH, maxBatches = USAGE_PRUNE_MAX_BATCHES,
): Promise<number> {
  const before = new Date(hourOf(now).getTime() - USAGE_RETENTION_DAYS * 24 * HOUR_MS);
  let total = 0;
  for (let pass = 0; pass < maxBatches; pass += 1) {
    const deleted = await batch(before, limit);
    total += deleted;
    if (deleted < limit) break;
  }
  return total;
}

export const pruneTokenUsage = (
  deps: Pick<EdgeDependencies, "db" | "clock">, options?: TransactionOptions,
  limit = USAGE_PRUNE_BATCH, maxBatches = USAGE_PRUNE_MAX_BATCHES,
): Promise<number> => pruneUsageRows(clockNow(deps.clock), (before, size) => deps.db.withoutTenant(async (tx) =>
  (await tx.query<{ count: number }>(
    "SELECT public.prune_automation_token_usage($1,$2) AS count", [before, size])).rows[0]!.count,
options), limit, maxBatches);
