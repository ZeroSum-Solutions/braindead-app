// Shopify-billed tenants (plans.md PL-17, PL-18). Errors are never read as "no contract".
import { Conflict, type HubPlan, type PlanInterval } from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { derivePlanRecord, upsertPlanSubscription } from "./plan-events.js";
import { lockTenantPlan } from "./plan-gate.js";
import {
  SHOPIFY_INTERVALS, SHOPIFY_PLAN_KEY_PLANS, SHOPIFY_PLAN_KEYS, SHOPIFY_SHOP_DOMAIN, SHOPIFY_SHOP_GID,
  ShopifyPartnerError, type ShopifyContract, type ShopifyPlanKey, type ShopifySubscriptionReader,
} from "./plan-shopify.js";
import { advisoryLock, DAY_MS, ENDED_SUB, has, one } from "./shared.js";

export const SHOPIFY_LINK_CHECKOUT_GATE_MS = DAY_MS;
export const SHOPIFY_CALL_SPACING_MS = 500;
export const SHOPIFY_COMMIT_RESERVE_MS = 1_000;
export const SHOPIFY_MIN_CALL_BUDGET_MS = SHOPIFY_COMMIT_RESERVE_MS + 1_000;
const [BACKOFF_BASE_MS, BACKOFF_MAX_MS] = [60_000, 3_600_000];
const WAITS: ReadonlySet<string> = new Set(["55P03", "57014"]);
const ENDED_STRIPE = ["canceled", "unpaid", "incomplete_expired"];
const holds = (s: string | undefined) => s === "trialing" || s === "active";
const sqlState = (err: unknown): string => {
  for (let at = err, d = 0; at && typeof at === "object" && d < 4; at = (at as { cause?: unknown }).cause, d += 1) {
    const code = (at as { code?: unknown }).code;
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return code;
  }
  return "";
};

/** PL-17: sets or clears a tenant's Shopify billing link (service role). Lock order: plan -> shop. */
export async function setShopifyBilling(tx: Transaction, i: {
  readonly tenantId: string; readonly shop: { readonly id: string; readonly domain: string } | null;
  readonly now: Date; readonly graceDays: number;
}): Promise<{ billingProvider: "stripe" | "shopify"; shopId: string | null }> {
  await lockTenantPlan(tx, i.tenantId);
  const row = await one<{ billing_provider: string; shopify_shop_id: string | null }>(
    tx, "SELECT billing_provider, shopify_shop_id FROM tenant_plans WHERE tenant_id=$1 FOR UPDATE", [i.tenantId]);
  const cur = row?.shopify_shop_id ?? null;
  const status = cur === null ? undefined : (await one<{ status: string }>(tx,
    "SELECT status FROM plan_subscriptions WHERE tenant_id=$1 AND provider='shopify' AND id=$2", [i.tenantId, cur]))?.status;
  if (i.shop === null) {
    if (holds(status)) throw new Conflict("The business still holds a Shopify plan", { reason: "shopify_plan_active" });
    if (row) {
      await tx.query(`UPDATE tenant_plans SET billing_provider='stripe', shopify_shop_id=NULL, shopify_shop_domain=NULL,
        shopify_synced_at=NULL, shopify_sync_failures=0, shopify_next_sync_at=NULL, updated_at=$2 WHERE tenant_id=$1`, [i.tenantId, i.now]);
      await derivePlanRecord(tx, i.tenantId, i.now, i.graceDays * DAY_MS);
    }
    return { billingProvider: "stripe", shopId: null };
  }
  const domain = i.shop.domain.toLowerCase();
  if (!SHOPIFY_SHOP_GID.test(i.shop.id)) throw new Conflict("Not a shop GID", { reason: "shop_invalid" });
  if (!SHOPIFY_SHOP_DOMAIN.test(domain) || domain.length > 255)
    throw new Conflict("Not a myshopify.com domain", { reason: "shop_invalid" });
  await advisoryLock(tx, `shopify-shop:${i.shop.id}`);
  if (cur !== null && cur !== i.shop.id && holds(status))
    throw new Conflict("The business still holds a plan on its current shop", { reason: "shopify_plan_active" });
  // Any pending top-up blocks regardless of age (delayed payment methods settle days later).
  if (await has(tx, `SELECT 1 WHERE EXISTS (SELECT 1 FROM plan_subscriptions
        WHERE tenant_id=$1 AND provider='stripe' AND status <> ALL($2::text[]))
      OR EXISTS (SELECT 1 FROM plan_checkouts WHERE tenant_id=$1 AND status='pending' AND created_at > $3)
      OR EXISTS (SELECT 1 FROM wallet_topups WHERE tenant_id=$1 AND status='pending')`,
  [i.tenantId, ENDED_STRIPE, new Date(i.now.getTime() - SHOPIFY_LINK_CHECKOUT_GATE_MS)]))
    throw new Conflict("The business has a Stripe plan or an open Stripe checkout", { reason: "stripe_plan_active" });
  if (await has(tx, `SELECT 1 FROM tenant_plans WHERE shopify_shop_id=$1 AND tenant_id <> $2
      UNION ALL SELECT 1 FROM plan_subscriptions WHERE provider='shopify' AND id=$1 AND tenant_id <> $2 LIMIT 1`, [i.shop.id, i.tenantId]))
    throw new Conflict("That shop bills another business", { reason: "shop_taken" });
  await tx.query(`INSERT INTO tenant_plans (tenant_id, billing_provider, shopify_shop_id, shopify_shop_domain, created_at, updated_at)
    VALUES ($1,'shopify',$2,$3,$4,$4) ON CONFLICT (tenant_id) DO UPDATE SET billing_provider='shopify',
      shopify_shop_id=EXCLUDED.shopify_shop_id, shopify_shop_domain=EXCLUDED.shopify_shop_domain,
      shopify_synced_at=CASE WHEN $5 THEN NULL ELSE tenant_plans.shopify_synced_at END,
      shopify_sync_failures=CASE WHEN $5 THEN 0 ELSE tenant_plans.shopify_sync_failures END,
      shopify_next_sync_at=CASE WHEN $5 THEN NULL ELSE tenant_plans.shopify_next_sync_at END, updated_at=EXCLUDED.updated_at`,
  [i.tenantId, i.shop.id, domain, i.now, cur !== i.shop.id]);
  await derivePlanRecord(tx, i.tenantId, i.now, i.graceDays * DAY_MS);
  return { billingProvider: "shopify", shopId: i.shop.id };
}

export type ShopifySyncOutcome = "plan_synced" | "plan_duplicate" | "mismatch" | "no_contract" | "skipped" | "error";
export interface ShopifySyncSummary { readonly checked: number; readonly outcomes: Record<string, number>; readonly stopped: boolean }
interface Picked { tenant_id: string; shopify_shop_id: string; shopify_synced_at: Date | null }
interface ShopRow {
  status: string; plan: HubPlan | null; plan_interval: PlanInterval | null;
  founding: boolean; started_at: Date; status_since: Date;
}

export function createShopifyPlanSync(deps: {
  readonly service: <T>(work: (tx: Transaction) => Promise<T>) => Promise<T>;
  readonly clock: { now(): Date }; readonly reader: ShopifySubscriptionReader;
  readonly limit: number; readonly graceDays: number; readonly sleep?: (ms: number) => Promise<void>;
  readonly report?: (event: { readonly tenantId: string; readonly outcome: ShopifySyncOutcome; readonly detail?: string }) => void;
}) {
  const now = () => new Date(deps.clock.now().getTime());
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => { setTimeout(r, ms); }));
  const handles = new Map<string, ShopifyPlanKey>(SHOPIFY_PLAN_KEYS.map((k) => [deps.reader.config.planHandles[k], k]));
  const markSynced = (tx: Transaction, tenantId: string, at: Date) => tx.query(
    "UPDATE tenant_plans SET shopify_synced_at=$2, shopify_sync_failures=0, shopify_next_sync_at=NULL, updated_at=$2"
    + " WHERE tenant_id=$1", [tenantId, at]);
  const bound = async (tx: Transaction, left: number) => {
    if (!Number.isFinite(left)) return;
    const ms = Math.max(1, Math.floor(left));
    await tx.query("SELECT set_config('lock_timeout', $1, true), set_config('statement_timeout', $2, true)",
      [`${Math.min(ms, 5_000)}ms`, `${Math.min(ms, 15_000)}ms`]);
  };

  async function store(
    tx: Transaction, tenantId: string, shopId: string, c: ShopifyContract | null, at: Date,
  ): Promise<ShopifySyncOutcome> {
    const prev = await one<ShopRow>(tx, `SELECT status, plan, plan_interval, founding, started_at, status_since
      FROM plan_subscriptions WHERE tenant_id=$1 AND provider='shopify' AND id=$2 FOR UPDATE`, [tenantId, shopId]);
    let outcome: ShopifySyncOutcome;
    if (c === null) {
      outcome = "no_contract";
      if (prev && !ENDED_SUB.has(prev.status)) await tx.query(`UPDATE plan_subscriptions SET status='canceled', ended_at=$3,
        status_since=$3, cancel_at_period_end=false, updated_at=$3
        WHERE tenant_id=$1 AND provider='shopify' AND id=$2`, [tenantId, shopId, at]);
    } else {
      const status = c.trialEndsAt !== null && c.trialEndsAt.getTime() > at.getTime() ? "trialing" : "active";
      const [interval, key] = [
        SHOPIFY_INTERVALS[c.billingPeriod], c.handles.map((h) => handles.get(h)).find((k) => k !== undefined),
      ];
      const rec = interval && key ? { ...SHOPIFY_PLAN_KEY_PLANS[key], interval } : null;
      const fresh = !prev || ENDED_SUB.has(prev.status);
      const plan = rec ?? (!fresh && prev.plan !== null && prev.plan_interval !== null
        ? { plan: prev.plan, interval: prev.plan_interval, founding: prev.founding } : null);
      // Never overwrite an ended row with an unrecognised new contract (would drop read-only end).
      if (plan === null && prev && fresh) { await markSynced(tx, tenantId, at); return "mismatch"; }
      await upsertPlanSubscription(tx, {
        tenantId, provider: "shopify", id: shopId, customerId: null, status,
        plan: plan?.plan ?? null, interval: plan?.interval ?? null, founding: plan?.founding ?? false, extra: 0,
        trialEnd: c.trialEndsAt, periodEnd: c.cycleEnd, cancelAtPeriodEnd: c.cancelAtEndOfCycle,
        startedAt: fresh ? at : prev.started_at, endedAt: null, statusSince: prev && prev.status === status ? prev.status_since : at, at,
      });
      outcome = rec === null ? "mismatch" : "plan_synced";
    }
    const dup = await derivePlanRecord(tx, tenantId, at, deps.graceDays * DAY_MS);
    await markSynced(tx, tenantId, at);
    return outcome === "plan_synced" && dup ? "plan_duplicate" : outcome;
  }

  return {
    async runOnce(options: { readonly deadline?: Date } = {}): Promise<ShopifySyncSummary> {
      const outcomes: Record<string, number> = {};
      const count = (o: string) => { outcomes[o] = (outcomes[o] ?? 0) + 1; };
      const err = (p: Picked, detail: string) => { count("error"); deps.report?.({ tenantId: p.tenant_id, outcome: "error", detail }); };
      const left = () => options.deadline ? options.deadline.getTime() - now().getTime() : Number.POSITIVE_INFINITY;
      if (left() < SHOPIFY_MIN_CALL_BUDGET_MS) return { checked: 0, outcomes, stopped: false };
      const due = await deps.service(async (tx) => {
        await bound(tx, left());
        return tx.query<Picked>(`SELECT tenant_id, shopify_shop_id, shopify_synced_at FROM tenant_plans
          WHERE billing_provider='shopify' AND shopify_shop_id IS NOT NULL AND (shopify_next_sync_at IS NULL OR shopify_next_sync_at <= $1)
          ORDER BY shopify_synced_at ASC NULLS FIRST, tenant_id LIMIT $2`, [now(), deps.limit]);
      });
      const fail = async (p: Picked) => {
        try {
          await deps.service(async (tx) => {
            await bound(tx, Math.max(left(), 250));
            await tx.query(`UPDATE tenant_plans SET shopify_sync_failures=least(shopify_sync_failures+1, 1000000),
              shopify_next_sync_at=$3::timestamptz + least(
                $4::bigint * power(2, least(shopify_sync_failures, 20))::bigint, $5::bigint) * interval '1 millisecond',
              updated_at=$3 WHERE tenant_id=$1 AND billing_provider='shopify' AND shopify_shop_id=$2
                AND shopify_synced_at IS NOT DISTINCT FROM $6`,
            [p.tenant_id, p.shopify_shop_id, now(), BACKOFF_BASE_MS, BACKOFF_MAX_MS, p.shopify_synced_at]);
          });
        } catch { deps.report?.({ tenantId: p.tenant_id, outcome: "error", detail: "failure not recorded" }); }
      };
      let checked = 0, stopped = false, pausePending = false;
      for (const p of due.rows) {
        if (left() < SHOPIFY_MIN_CALL_BUDGET_MS) break;
        if (pausePending) { pausePending = false; await sleep(SHOPIFY_CALL_SPACING_MS); }
        let stillDue = false;
        try {
          stillDue = await deps.service(async (tx) => {
            await bound(tx, left());
            return (await one<{ ok: boolean }>(tx, `SELECT (shopify_next_sync_at IS NULL OR shopify_next_sync_at <= $4) AS ok
              FROM tenant_plans WHERE tenant_id=$1 AND billing_provider='shopify' AND shopify_shop_id=$2
                AND shopify_synced_at IS NOT DISTINCT FROM $3`,
            [p.tenant_id, p.shopify_shop_id, p.shopify_synced_at, now()]))?.ok === true;
          });
        } catch (e) { err(p, e instanceof Error ? e.name : "database failure"); stopped = true; break; }
        if (!stillDue) { count("skipped"); continue; }
        const budget = left() - SHOPIFY_COMMIT_RESERVE_MS;
        if (budget < SHOPIFY_MIN_CALL_BUDGET_MS - SHOPIFY_COMMIT_RESERVE_MS) break;
        checked += 1; pausePending = true;
        let contract: ShopifyContract | null;
        try {
          contract = await deps.reader.active(p.shopify_shop_id, Number.isFinite(budget) ? { timeoutMs: budget } : {});
        } catch (e) {
          const partner = e instanceof ShopifyPartnerError;
          err(p, partner ? e.message : "reader failure");
          await fail(p);
          if (!partner || e.stopPass) { stopped = true; break; }
          continue;
        }
        try {
          const out = await deps.service(async (tx) => {
            await bound(tx, Math.max(left(), 250));
            await lockTenantPlan(tx, p.tenant_id);
            const r = await one<{ billing_provider: string; shopify_shop_id: string | null; shopify_synced_at: Date | null }>(
              tx, `SELECT billing_provider, shopify_shop_id, shopify_synced_at
                     FROM tenant_plans WHERE tenant_id=$1 FOR UPDATE`, [p.tenant_id]);
            if (!r || r.billing_provider !== "shopify" || r.shopify_shop_id !== p.shopify_shop_id
              || (r.shopify_synced_at?.getTime() ?? null) !== (p.shopify_synced_at?.getTime() ?? null)) return "skipped" as const;
            return store(tx, p.tenant_id, p.shopify_shop_id, contract, now());
          });
          count(out);
          if (out === "mismatch" || out === "plan_duplicate") deps.report?.({ tenantId: p.tenant_id, outcome: out });
        } catch (e) {
          err(p, e instanceof Error ? e.name : "unknown");
          await fail(p);
          if (WAITS.has(sqlState(e)) && left() >= SHOPIFY_MIN_CALL_BUDGET_MS) continue;
          stopped = true; break;
        }
      }
      return { checked, outcomes, stopped };
    },
  };
}
