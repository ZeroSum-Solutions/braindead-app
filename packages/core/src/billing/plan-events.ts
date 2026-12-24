// Hub plan events (plans.md PL-2, PL-8, PL-10, PL-11, PL-14, PL-17).
// Events only name a subscription; we re-read Stripe and derive tenant_plans from our own rows.
import {
  ENTITLED_PLAN_STATUSES, HELD_PLAN, HELD_PLAN_INTERVAL, PLAN_ADDON_LOOKUP_KEY, PLAN_LOOKUP_KEYS,
  type HubPlan, type PlanInterval, type PlanStatus,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { qAll } from "../common.js";
import { lockTenantPlan } from "./plan-gate.js";
import type { StripeSubscriptionReader } from "./plan-stripe.js";
import {
  advisoryLock, asMeta, asRecord, asUuid, DAY_MS, ENDED_SUB, ensureTenantPlan, has,
  isOtherProvider, type Json, nonNegInt, one, stripeId, unixSec,
} from "./shared.js";

export type PlanOutcome = "plan_synced" | "plan_duplicate" | "checkout_completed" | "expired" | "mismatch"
  | "ignored" | "not_ours" | "wait" | "not_ours_closed" | "plan_held";
const SUB_STATUSES = [
  "trialing", "active", "past_due", "unpaid", "canceled", "incomplete", "incomplete_expired", "paused",
] as const;
const SUB_EVENTS = new Set(["customer.subscription.created", "customer.subscription.updated", "customer.subscription.deleted"]);
const ASYNC_EVENTS = new Set(["checkout.session.async_payment_succeeded", "checkout.session.async_payment_failed"]);
const entitled = (s: string) => (ENTITLED_PLAN_STATUSES as readonly string[]).includes(s);
export const PLAN_PRICE_ALERT_JOB = "billing-plan-price";
interface SubscriptionRow {
  provider: string; id: string; stripe_customer_id: string | null; status: (typeof SUB_STATUSES)[number];
  plan: HubPlan | null; plan_interval: PlanInterval | null; founding: boolean; extra_connections: number;
  trial_end: Date | null; current_period_end: Date | null; cancel_at_period_end: boolean; started_at: Date; status_since: Date;
}
const SUB_COLS = "provider, id, stripe_customer_id, status, plan, plan_interval, founding, extra_connections, "
  + "trial_end, current_period_end, cancel_at_period_end, started_at, status_since";
const NOT_RECOVERED = "NOT EXISTS (SELECT 1 FROM plan_subscriptions s WHERE s.tenant_id=$1 AND s.provider='stripe' AND s.id=$3 "
  + "AND NOT coalesce($8::timestamptz > s.recovered_at, s.recovered_at IS NULL))";

/** Shared upsert for Stripe and Shopify rows in `plan_subscriptions`. */
export const upsertPlanSubscription = (tx: Transaction, s: {
  tenantId: string; provider: "stripe" | "shopify"; id: string; customerId: string | null;
  status: string; plan: HubPlan | null; interval: PlanInterval | null; founding: boolean; extra: number;
  trialEnd: Date | null; periodEnd: Date | null; cancelAtPeriodEnd: boolean;
  startedAt: Date; endedAt: Date | null; statusSince: Date; at: Date;
}) => tx.query(
  `INSERT INTO plan_subscriptions (tenant_id, provider, id, stripe_customer_id, status, plan, plan_interval, founding,
     extra_connections, trial_end, current_period_end, cancel_at_period_end, started_at, ended_at, status_since, created_at, updated_at)
   VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$16) ON CONFLICT (tenant_id, id) DO UPDATE SET
     stripe_customer_id=coalesce(EXCLUDED.stripe_customer_id, plan_subscriptions.stripe_customer_id), status=EXCLUDED.status,
     plan=EXCLUDED.plan, plan_interval=EXCLUDED.plan_interval, founding=EXCLUDED.founding, extra_connections=EXCLUDED.extra_connections,
     trial_end=EXCLUDED.trial_end, current_period_end=EXCLUDED.current_period_end, cancel_at_period_end=EXCLUDED.cancel_at_period_end,
     started_at=EXCLUDED.started_at, ended_at=EXCLUDED.ended_at, status_since=EXCLUDED.status_since, updated_at=EXCLUDED.updated_at`,
  [s.tenantId, s.provider, s.id, s.customerId, s.status, s.plan, s.interval, s.founding, s.extra,
    s.trialEnd, s.periodEnd, s.cancelAtPeriodEnd, s.startedAt, s.endedAt, s.statusSince, s.at]);

function parseStripeItems(ans: Json, prev: SubscriptionRow | undefined) {
  const rawItems = asRecord(ans.items)?.data;
  const items = (Array.isArray(rawItems) ? rawItems : []).map(asRecord).filter((x): x is Json => x !== null);
  let plan = prev ? { plan: prev.plan, interval: prev.plan_interval, founding: prev.founding }
    : { plan: null, interval: null, founding: false };
  let [extra, addonSeen, periodEnd] = [prev?.extra_connections ?? 0, false, unixSec(ans.current_period_end)];
  for (const item of items) {
    const key = asRecord(item.price)?.lookup_key;
    if (key === PLAN_ADDON_LOOKUP_KEY) {
      extra = Number.isSafeInteger(item.quantity) ? Math.min(Math.max(item.quantity as number, 0), 1000) : 1;
      addonSeen = true; continue;
    }
    periodEnd ??= unixSec(item.current_period_end);
    const named = typeof key === "string" ? PLAN_LOOKUP_KEYS[key] : undefined;
    if (named) plan = { plan: named.plan, interval: named.interval, founding: named.founding };
  }
  return { plan, extra: !addonSeen && items.length > 0 ? 0 : extra, periodEnd };
}

/** PL-10/PL-17/PL-18: derives tenant_plans from plan_subscriptions; returns true if two pay. */
export async function derivePlanRecord(tx: Transaction, tenantId: string, at: Date, graceMs: number): Promise<boolean> {
  const binding = await one<{ billing_provider: string; shopify_shop_id: string | null }>(
    tx, "SELECT billing_provider, shopify_shop_id FROM tenant_plans WHERE tenant_id=$1", [tenantId]);
  const provider = binding?.billing_provider ?? "stripe";
  const rows = await qAll<SubscriptionRow>(tx,
    `SELECT ${SUB_COLS} FROM plan_subscriptions WHERE tenant_id=$1 ORDER BY started_at DESC, id DESC`, [tenantId]);
  const current = rows.filter((r) => r.provider === provider && (provider !== "shopify" || r.id === binding?.shopify_shop_id));
  const recognised = current.filter((r) => r.plan !== null);
  const paying = recognised.filter((r) => entitled(r.status));
  // PL-2: live unrecognised Stripe subscription holds lowest paid plan limits until reconciled.
  const unrec = current.find((r) => r.provider === "stripe" && r.plan === null && !ENDED_SUB.has(r.status));
  const eff = paying[0] ?? (unrec ? { ...unrec, plan: HELD_PLAN, plan_interval: HELD_PLAN_INTERVAL } : null) ?? recognised[0] ?? null;
  const failed = eff?.provider === "stripe" && eff.status === "past_due"
    ? (await one<{ first: Date | null }>(tx, `SELECT min(first_failed_at) AS first FROM plan_invoices
        WHERE tenant_id=$1 AND provider='stripe' AND stripe_subscription_id=$2 AND status='failed'`, [tenantId, eff.id]))?.first ?? null
    : null;
  const ended = rows.filter((r) => ENDED_SUB.has(r.status)).sort((a, b) => b.status_since.getTime() - a.status_since.getTime())[0];
  const readOnlyAfter = eff && entitled(eff.status)
    ? (failed ? new Date(failed.getTime() + graceMs) : null) : (ended?.status_since ?? null);
  const foundingStart = rows.filter((r) => r.founding).map((r) => r.started_at.getTime()).sort((a, b) => a - b)[0];
  const stripeEff = eff?.provider === "stripe" ? eff : null;
  await tx.query(`UPDATE tenant_plans SET plan=$2, plan_interval=$3, founding=$4, status=$5, extra_connections=$6,
      stripe_customer_id=coalesce(stripe_customer_id, $7), stripe_subscription_id=$8, trial_end=$9, current_period_end=$10,
      cancel_at_period_end=$11, trial_used=trial_used OR $12, founding_started_at=coalesce(founding_started_at, $13),
      payment_failed_at=$14, read_only_after=$15, updated_at=$16 WHERE tenant_id=$1`,
  [tenantId, eff?.plan ?? null, eff?.plan_interval ?? null, eff?.founding ?? false, (eff?.status ?? "none") as PlanStatus,
    eff?.extra_connections ?? 0, stripeEff?.stripe_customer_id ?? null, stripeEff?.id ?? null, eff?.trial_end ?? null,
    eff?.current_period_end ?? null, eff?.cancel_at_period_end ?? false, rows.length > 0,
    foundingStart === undefined ? null : new Date(foundingStart), eff && entitled(eff.status) ? failed : null, readOnlyAfter, at]);
  return paying.length > 1;
}

async function setPriceAlert(tx: Transaction, at: Date, open?: { tenantId: string; subId: string }) {
  // Serialised across tenants so concurrent reconciliations see committed holds.
  await advisoryLock(tx, PLAN_PRICE_ALERT_JOB);
  if (!open) {
    await tx.query(`UPDATE cron_alerts SET resolved_at=$2 WHERE job=$1 AND resolved_at IS NULL AND NOT EXISTS (
      SELECT 1 FROM plan_subscriptions WHERE provider='stripe' AND plan IS NULL
        AND status NOT IN ('canceled','unpaid','incomplete_expired','paused'))`, [PLAN_PRICE_ALERT_JOB, at]);
    return;
  }
  const msg = `Stripe subscription ${open.subId} (tenant ${open.tenantId}) has an unknown price lookup key; `
    + "the tenant is held on the lowest paid plan and cannot start another checkout until the subscription names a known price";
  await tx.query(`INSERT INTO cron_alerts (job, opened_at, last_failed_at, failure_count, last_error, notified_at)
    VALUES ($1, $3, $3, 1, $2, NULL) ON CONFLICT (job) DO UPDATE SET
      opened_at = CASE WHEN cron_alerts.resolved_at IS NULL THEN cron_alerts.opened_at ELSE EXCLUDED.opened_at END,
      failure_count = CASE WHEN cron_alerts.resolved_at IS NULL THEN cron_alerts.failure_count + 1 ELSE 1 END,
      notified_at = CASE WHEN cron_alerts.resolved_at IS NULL THEN cron_alerts.notified_at ELSE NULL END,
      last_error = EXCLUDED.last_error, last_failed_at = EXCLUDED.last_failed_at, resolved_at = NULL`, [PLAN_PRICE_ALERT_JOB, msg, at]);
}

export interface PlanEventDeps { readonly subscriptions?: StripeSubscriptionReader; readonly graceDays: number; readonly now: () => Date }
export function createPlanEvents(deps: PlanEventDeps) {
  const graceMs = deps.graceDays * DAY_MS;
  const checkoutTenant = async (tx: Transaction, obj: Json | null) => {
    const [tid, cid] = [asUuid(asMeta(obj).zs_tenant), asUuid(asMeta(obj).zs_checkout)];
    return tid && cid && await has(tx, "SELECT 1 FROM plan_checkouts WHERE tenant_id=$1 AND id=$2", [tid, cid]) ? tid : null;
  };
  const storedTenant = async (tx: Transaction, subId: string | null, cusId: string | null) =>
    (subId && (await one<{ tenant_id: string }>(tx,
      "SELECT tenant_id FROM plan_subscriptions WHERE provider='stripe' AND id=$1", [subId]))?.tenant_id)
    || (cusId && (await one<{ tenant_id: string }>(tx,
      "SELECT tenant_id FROM tenant_plans WHERE stripe_customer_id=$1", [cusId]))?.tenant_id) || null;
  const setCheckoutStatus = (tx: Transaction, tid: string, cid: string, status: string, sid: string | null, at: Date, where: string) =>
    tx.query(`UPDATE plan_checkouts SET status=$5, stripe_checkout_session_id=coalesce(stripe_checkout_session_id,$3), updated_at=$4
      WHERE tenant_id=$1 AND id=$2 AND ${where}`, [tid, cid, sid, at, status]);

  async function sync(tx: Transaction, tenantId: string, subId: string, created: Date | null, at: Date): Promise<PlanOutcome> {
    if (await isOtherProvider(tx, tenantId)) return "not_ours";
    if (!deps.subscriptions) return "wait";
    const read = await deps.subscriptions.retrieve(subId);
    if (!read) return "not_ours";
    const ans = read.subscription;
    // PL-10: boundary in Stripe's clock (Date header), falling back to injected clock, never before event created.
    const observedAt = new Date(Math.max((read.providerTime ?? deps.now()).getTime(), created?.getTime() ?? 0));
    const [customerId, claimed] = [stripeId(ans.customer, "cus_"), asUuid(asMeta(ans).zs_tenant)];
    if (claimed !== null && claimed !== tenantId) return "not_ours";
    const stored = await one<{ stripe_customer_id: string | null; billing_provider: string }>(
      tx, "SELECT stripe_customer_id, billing_provider FROM tenant_plans WHERE tenant_id=$1", [tenantId]);
    if (stored && stored.billing_provider !== "stripe") return "not_ours";
    if (stored?.stripe_customer_id && customerId && stored.stripe_customer_id !== customerId) return "not_ours";
    const status = SUB_STATUSES.find((v) => v === ans.status);
    if (!status) return "ignored";
    const prev = await one<SubscriptionRow>(tx,
      `SELECT ${SUB_COLS} FROM plan_subscriptions WHERE tenant_id=$1 AND provider='stripe' AND id=$2 FOR UPDATE`, [tenantId, subId]);
    const { plan, extra, periodEnd } = parseStripeItems(ans, prev);
    const endedAt = unixSec(ans.ended_at), trialEnd = unixSec(ans.trial_end);
    // Stripe says "no further charge" in one of two ways: the flag, or a date that is not after the end of this period.
    const [cancelAt, end] = [unixSec(ans.cancel_at), status === "trialing" ? trialEnd ?? periodEnd : periodEnd];
    const cancelAtPeriodEnd = ans.cancel_at_period_end === true || (cancelAt !== null && end !== null && cancelAt <= end);
    const statusSince = prev && prev.status === status ? prev.status_since
      : ENDED_SUB.has(status) ? (endedAt ?? unixSec(ans.canceled_at) ?? at) : at;
    await ensureTenantPlan(tx, tenantId, at);
    await upsertPlanSubscription(tx, {
      tenantId, provider: "stripe", id: subId, customerId, status, plan: plan.plan, interval: plan.interval, founding: plan.founding,
      extra, trialEnd, periodEnd, cancelAtPeriodEnd,
      startedAt: unixSec(ans.start_date) ?? unixSec(ans.created) ?? prev?.started_at ?? at, endedAt, statusSince, at,
    });
    if ((status === "active" || status === "trialing") && (prev?.status === "past_due" || prev?.status === "unpaid")) {
      await tx.query("UPDATE plan_subscriptions SET recovered_at=greatest(recovered_at, $3::timestamptz)"
        + " WHERE tenant_id=$1 AND provider='stripe' AND id=$2", [tenantId, subId, observedAt]);
      await tx.query(`UPDATE plan_invoices SET status='resolved', resolved_at=greatest(resolved_at, $4::timestamptz), updated_at=$3
        WHERE tenant_id=$1 AND provider='stripe' AND stripe_subscription_id=$2 AND status='failed'`, [tenantId, subId, at, observedAt]);
    }
    if (plan.founding && ENDED_SUB.has(status) && !(prev && ENDED_SUB.has(prev.status)))
      await tx.query("UPDATE tenant_plans SET founding_invite=false, updated_at=$2 WHERE tenant_id=$1", [tenantId, at]);
    const dup = await derivePlanRecord(tx, tenantId, at, graceMs);
    if (plan.plan === null && !ENDED_SUB.has(status)) { await setPriceAlert(tx, at, { tenantId, subId }); return "plan_held"; }
    await setPriceAlert(tx, at);
    return plan.plan === null ? "mismatch" : dup ? "plan_duplicate" : "plan_synced";
  }

  async function checkout(tx: Transaction, type: string, obj: Json, created: Date | null, at: Date): Promise<PlanOutcome> {
    const tenantId = await checkoutTenant(tx, obj);
    if (!tenantId) return "not_ours";
    await lockTenantPlan(tx, tenantId);
    const [cid, sid, expired] = [asUuid(asMeta(obj).zs_checkout)!, stripeId(obj.id, "cs_"), type === "checkout.session.expired"];
    // PL-17: still close pending checkout row; worker keeps this write despite returning not_ours.
    if (await isOtherProvider(tx, tenantId)) {
      await setCheckoutStatus(tx, tenantId, cid, expired ? "expired" : "completed", sid, at, "status='pending'");
      return "not_ours_closed";
    }
    if (expired)
      return (await setCheckoutStatus(tx, tenantId, cid, "expired", sid, at, "status='pending'")).rowCount === 1 ? "expired" : "ignored";
    await setCheckoutStatus(tx, tenantId, cid, "completed", sid, at, "status <> 'completed'");
    await ensureTenantPlan(tx, tenantId, at);
    const cusId = stripeId(obj.customer, "cus_");
    if (cusId) await tx.query("UPDATE tenant_plans SET stripe_customer_id=coalesce(stripe_customer_id,$2), updated_at=$3"
      + " WHERE tenant_id=$1", [tenantId, cusId, at]);
    const subId = stripeId(obj.subscription, "sub_");
    return subId ? sync(tx, tenantId, subId, created, at) : "checkout_completed";
  }

  async function invoice(tx: Transaction, type: string, obj: Json, created: Date | null, at: Date): Promise<PlanOutcome> {
    const invoiceId = stripeId(obj.id, "in_");
    const details = asRecord(asRecord(obj.parent)?.subscription_details) ?? asRecord(obj.subscription_details);
    const subId = stripeId(obj.subscription, "sub_") ?? stripeId(details?.subscription, "sub_");
    if (!invoiceId || !subId) return "ignored";
    const tenantId = (await checkoutTenant(tx, details)) ?? (await storedTenant(tx, subId, stripeId(obj.customer, "cus_")));
    if (!tenantId) return "wait";
    await lockTenantPlan(tx, tenantId);
    if (await isOtherProvider(tx, tenantId)) return "not_ours";
    const amount = nonNegInt(obj.amount_due) ?? 0;
    const currency = typeof obj.currency === "string" && /^[a-z]{3}$/.test(obj.currency) ? obj.currency : "usd";
    if (type === "invoice.paid") {
      const paidAt = unixSec(asRecord(obj.status_transitions)?.paid_at) ?? created ?? at;
      await tx.query(`INSERT INTO plan_invoices (tenant_id, id, stripe_subscription_id, status, amount_due, currency,
          paid_at, created_at, updated_at) VALUES ($1,$2,$3,'paid',$4,$5,$6,$7,$7) ON CONFLICT (tenant_id, id) DO UPDATE SET
          status='paid', paid_at=coalesce(plan_invoices.paid_at, EXCLUDED.paid_at), updated_at=EXCLUDED.updated_at`,
      [tenantId, invoiceId, subId, amount, currency, paidAt, at]);
    } else {
      // PL-10: ignore failures created at or before subscription recovered_at or invoice resolved_at.
      await tx.query(`INSERT INTO plan_invoices (tenant_id, id, stripe_subscription_id, status, amount_due, currency,
          first_failed_at, created_at, updated_at) SELECT $1,$2,$3,'failed',$4,$5,$6,$7,$7 WHERE ${NOT_RECOVERED}
        ON CONFLICT (tenant_id, id) DO UPDATE SET status=CASE WHEN plan_invoices.status='paid' THEN 'paid' ELSE 'failed' END,
          first_failed_at=CASE WHEN plan_invoices.status='resolved' OR plan_invoices.first_failed_at IS NULL
            THEN EXCLUDED.first_failed_at ELSE least(plan_invoices.first_failed_at, EXCLUDED.first_failed_at) END,
          updated_at=EXCLUDED.updated_at
        WHERE plan_invoices.status <> 'paid' AND coalesce($8::timestamptz > plan_invoices.resolved_at, plan_invoices.resolved_at IS NULL)
          AND ${NOT_RECOVERED}`, [tenantId, invoiceId, subId, amount, currency, created ?? at, at, created]);
    }
    return sync(tx, tenantId, subId, created, at);
  }

  return {
    async apply(tx: Transaction, type: string, obj: Json, created: Date | null, at: Date): Promise<PlanOutcome | null> {
      if (type === "checkout.session.completed" || type === "checkout.session.expired")
        return obj.mode === "subscription" ? checkout(tx, type, obj, created, at) : null;
      if (ASYNC_EVENTS.has(type)) return obj.mode === "subscription" ? "ignored" : null;
      if (SUB_EVENTS.has(type)) {
        const subId = stripeId(obj.id, "sub_");
        if (!subId) return "ignored";
        const tid = (await checkoutTenant(tx, obj)) ?? (await storedTenant(tx, subId, stripeId(obj.customer, "cus_")));
        if (!tid) return "wait";
        await lockTenantPlan(tx, tid);
        return sync(tx, tid, subId, created, at);
      }
      return type === "invoice.paid" || type === "invoice.payment_failed" ? invoice(tx, type, obj, created, at) : null;
    },
  };
}
