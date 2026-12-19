// M5 billing worker (stripe.md S-4..S-8; ZSB-90 D8 agency-intent isolation). Service role only.
import { z } from "zod";
import type { Transaction } from "@zs/db";
import { creditWallet, debitWallet, minorUnits, repayOwed } from "../wallet/index.js";
import { createPlanEvents, type PlanOutcome } from "./plan-events.js";
import type { StripeSubscriptionReader } from "./plan-stripe.js";
import { asMeta, asUuid, has, type Json, nonNegInt, one, stripeId, unixSec } from "./shared.js";

export const billingWorkerConfigSchema = z.strictObject({
  maxAttempts: z.number().int().min(1).max(100).default(12),
  backoffBaseMs: z.number().int().positive().default(30_000),
  backoffMaxMs: z.number().int().positive().default(3_600_000),
  planGraceDays: z.number().int().min(1).max(30).default(7),
});
export type BillingWorkerConfig = z.input<typeof billingWorkerConfigSchema>;
export interface BillingWorkerDeps {
  readonly service: <T>(work: (tx: Transaction) => Promise<T>) => Promise<T>;
  readonly clock: { now(): Date }; readonly generateId: () => string; readonly config?: BillingWorkerConfig;
  readonly subscriptions?: StripeSubscriptionReader;
  readonly report?: (event: { readonly eventId: string; readonly type: string; readonly outcome: string }) => void;
}
export type BillingOutcome =
  | "credited" | "already_credited" | "mismatch" | "failed" | "expired" | "refund_debited" | "refund_seen"
  | "dispute_debited" | "dispute_reinstated" | "dispute_seen" | "ignored" | "not_ours" | "wait" | "orphaned"
  | "error" | PlanOutcome;

const REPAY_SWEEP_LIMIT = 100;
const ZSB_TAGS = ["zs_tenant", "zs_topup", "zs_checkout"] as const;
const hasZsbTag = (meta: Json) => ZSB_TAGS.some((k) => k in meta);
/** D8: agency only when tagged "1" and carrying no ZSB tag (ZSB tags always win). */
const isAgency = (meta: Json) => meta.zs_agency === "1" && !hasZsbTag(meta);
const idOf = (v: unknown) => stripeId(v, "", 100);
interface TopUpRow {
  tenant_id: string; id: string; amount: string; currency: string; status: string;
  refunded: string; stripe_checkout_session_id: string | null; stripe_payment_intent_id: string | null;
}
const TOPUP_COLS = "tenant_id, id, amount, currency, status, refunded, stripe_checkout_session_id, stripe_payment_intent_id";

/**
 * D8 (ZSB-90): agency-session lookup; payment_intent expression is bounded to match index
 * 20261128100000_stripe_events_agency_intent.sql — keep both in step.
 */
export const AGENCY_SESSION_SQL = `SELECT 1 FROM stripe_events
  WHERE type='checkout.session.completed' AND processed_at IS NOT NULL AND outcome='not_ours'
    AND payload->'data'->'object'->>'mode'='payment'
    AND payload->'data'->'object'->'metadata'->'zs_agency' = '"1"'::jsonb
    AND NOT (payload->'data'->'object'->'metadata' ?| array['zs_tenant','zs_topup','zs_checkout'])
    AND (CASE WHEN coalesce(CASE jsonb_typeof(payload->'data'->'object'->'payment_intent')
        WHEN 'string' THEN payload->'data'->'object'->>'payment_intent' END,
      payload->'data'->'object'->'payment_intent'->>'id') ~ '^pi_[A-Za-z0-9_]{1,250}$'
      THEN coalesce(CASE jsonb_typeof(payload->'data'->'object'->'payment_intent')
        WHEN 'string' THEN payload->'data'->'object'->>'payment_intent' END,
      payload->'data'->'object'->'payment_intent'->>'id') END) = $1
    AND payload->'livemode' = to_jsonb($2::boolean)
  LIMIT 1`;

export function createBillingWorker(deps: BillingWorkerDeps) {
  const config = billingWorkerConfigSchema.parse(deps.config ?? {});
  const now = () => new Date(deps.clock.now().getTime());
  const plans = createPlanEvents({
    graceDays: config.planGraceDays, now, ...(deps.subscriptions ? { subscriptions: deps.subscriptions } : {}),
  });
  const bySession = async (tx: Transaction, obj: Json) => {
    const [tid, id] = [asUuid(asMeta(obj).zs_tenant), asUuid(asMeta(obj).zs_topup)];
    return tid && id ? one<TopUpRow>(
      tx, `SELECT ${TOPUP_COLS} FROM wallet_topups WHERE tenant_id=$1 AND id=$2 FOR UPDATE`, [tid, id]) : null;
  };
  const byIntent = (tx: Transaction, intent: string | null) => intent === null ? Promise.resolve(undefined)
    : one<TopUpRow>(tx, `SELECT ${TOPUP_COLS} FROM wallet_topups WHERE stripe_payment_intent_id=$1 FOR UPDATE`, [intent]);
  const agencySession = async (tx: Transaction, intent: string | null, lm: boolean | null) =>
    intent !== null && lm !== null && has(tx, AGENCY_SESSION_SQL, [intent, lm]);
  const credit = async (tx: Transaction, r: TopUpRow, amount: number, key: string, note: string, at: Date) => {
    const res = await creditWallet(tx, {
      tenantId: r.tenant_id, ledgerId: deps.generateId(), amount, idempotencyKey: key, note, currency: r.currency, now: at,
    });
    if (res.applied) await repayOwed(tx, { tenantId: r.tenant_id, ledgerId: deps.generateId(), now: at });
    return res.applied;
  };
  const record = (tx: Transaction, r: TopUpRow, kind: string, ref: string, amount: number, applied: number, at: Date) => has(tx,
    `INSERT INTO wallet_billing_events (tenant_id, id, topup_id, kind, reference, amount, applied, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (tenant_id, kind, reference) DO NOTHING`,
    [r.tenant_id, deps.generateId(), r.id, kind, ref.slice(0, 300), amount, applied, at]);
  const seen = (tx: Transaction, r: TopUpRow, kind: string, ref: string) => has(
    tx, "SELECT 1 FROM wallet_billing_events WHERE tenant_id=$1 AND kind=$2 AND reference=$3",
    [r.tenant_id, kind, ref.slice(0, 300)]);
  const debitAndRecord = async (
    tx: Transaction, r: TopUpRow, kind: string, ref: string, amount: number, key: string, note: string, at: Date,
  ) => {
    const d = await debitWallet(tx, {
      tenantId: r.tenant_id, ledgerId: deps.generateId(), amount, idempotencyKey: key, note, now: at,
    });
    await record(tx, r, kind, ref, amount, d.applied, at);
  };
  const markTopUp = (
    tx: Transaction, r: TopUpRow, status: "paid" | "mismatch", sid: string | null, pi: string | null, at: Date,
  ) => tx.query(
    `UPDATE wallet_topups SET status=$3, paid_at=CASE WHEN $3='paid' THEN $4 ELSE paid_at END,
       stripe_checkout_session_id=$5, stripe_payment_intent_id=$6, updated_at=$4 WHERE tenant_id=$1 AND id=$2`,
    [r.tenant_id, r.id, status, at, sid, pi]);

  async function paid(tx: Transaction, obj: Json, at: Date): Promise<BillingOutcome> {
    if (obj.mode !== "payment") return "not_ours";
    const row = await bySession(tx, obj);
    if (!row) return "not_ours";
    if (obj.payment_status !== "paid") return "ignored";
    const sid = idOf(obj.id);
    if (row.stripe_checkout_session_id !== null && row.stripe_checkout_session_id !== sid) return "not_ours";
    if (row.status === "paid") return "already_credited";
    if (row.status !== "pending") return "ignored";
    const amount = nonNegInt(obj.amount_total);
    if (amount !== minorUnits(row.amount) || obj.currency !== row.currency) {
      await markTopUp(tx, row, "mismatch", sid, idOf(obj.payment_intent), at);
      return "mismatch";
    }
    await markTopUp(tx, row, "paid", sid, idOf(obj.payment_intent), at);
    return (await credit(tx, row, amount, `stripe:topup:${row.id}`, "Stripe top-up", at)) ? "credited" : "already_credited";
  }

  async function closed(tx: Transaction, obj: Json, status: "failed" | "expired", at: Date): Promise<BillingOutcome> {
    const row = await bySession(tx, obj);
    if (!row) return "not_ours";
    return (await has(tx, `UPDATE wallet_topups SET status=$3,
      stripe_checkout_session_id=coalesce(stripe_checkout_session_id,$4), updated_at=$5
      WHERE tenant_id=$1 AND id=$2 AND status='pending'`, [row.tenant_id, row.id, status, idOf(obj.id), at])) ? status : "ignored";
  }

  async function refunded(tx: Transaction, obj: Json, lm: boolean | null, at: Date): Promise<BillingOutcome> {
    const intent = idOf(obj.payment_intent);
    const row = await byIntent(tx, intent);
    if (!row) {
      // D8: never decide on an unreadable intent; any ZSB tag keeps waiting for its top-up.
      const meta = asMeta(obj);
      const unreadable = obj.payment_intent != null && intent === null;
      return !unreadable && !hasZsbTag(meta)
        && (isAgency(meta) || (!("zs_agency" in meta) && await agencySession(tx, intent, lm))) ? "not_ours" : "wait";
    }
    if (row.status !== "paid") return "ignored";
    const total = nonNegInt(obj.amount_refunded);
    if (total === null) return "ignored";
    const target = Math.min(total, minorUnits(row.amount));
    const delta = target - minorUnits(row.refunded);
    if (delta <= 0) return "refund_seen";
    const ref = `${idOf(obj.id) ?? "charge"}:${target}`;
    if (await seen(tx, row, "refund", ref)) return "refund_seen";
    await debitAndRecord(tx, row, "refund", ref, delta, `stripe:refund:${row.id}:${target}`, "Stripe refund", at);
    await tx.query("UPDATE wallet_topups SET refunded=$3, updated_at=$4 WHERE tenant_id=$1 AND id=$2", [row.tenant_id, row.id, target, at]);
    return "refund_debited";
  }

  async function dispute(
    tx: Transaction, obj: Json, dir: "withdrawn" | "reinstated", lm: boolean | null, at: Date,
  ): Promise<BillingOutcome> {
    const intent = idOf(obj.payment_intent);
    const row = await byIntent(tx, intent);
    if (!row) return (await agencySession(tx, intent, lm)) ? "not_ours" : "wait";
    if (row.status !== "paid") return "ignored";
    const [did, amount] = [idOf(obj.id), nonNegInt(obj.amount)];
    if (!did || !amount) return "ignored";
    const capped = Math.min(amount, minorUnits(row.amount));
    if (dir === "withdrawn") {
      if (await seen(tx, row, "dispute_withdrawn", did)) return "dispute_seen";
      await debitAndRecord(tx, row, "dispute_withdrawn", did, capped, `stripe:dispute:${did}:withdrawn`, "Stripe dispute", at);
      return "dispute_debited";
    }
    if (!(await seen(tx, row, "dispute_withdrawn", did))) return "wait";
    if (!(await record(tx, row, "dispute_reinstated", did, capped, capped, at))) return "dispute_seen";
    await credit(tx, row, capped, `stripe:dispute:${did}:reinstated`, "Stripe dispute reinstated", at);
    return "dispute_reinstated";
  }

  const handlers: Readonly<Record<string, (tx: Transaction, obj: Json, lm: boolean | null, at: Date) => Promise<BillingOutcome>>> = {
    "checkout.session.completed": (tx, obj, _lm, at) => paid(tx, obj, at),
    "checkout.session.async_payment_succeeded": (tx, obj, _lm, at) => paid(tx, obj, at),
    "checkout.session.async_payment_failed": (tx, obj, _lm, at) => closed(tx, obj, "failed", at),
    "checkout.session.expired": (tx, obj, _lm, at) => closed(tx, obj, "expired", at),
    "charge.refunded": refunded,
    "charge.dispute.funds_withdrawn": (tx, obj, lm, at) => dispute(tx, obj, "withdrawn", lm, at),
    "charge.dispute.funds_reinstated": (tx, obj, lm, at) => dispute(tx, obj, "reinstated", lm, at),
  };

  const applyNext = (at: Date) => deps.service(async (tx) => {
    const ev = await one<{
      id: string; type: string; attempts: number;
      payload: { created?: unknown; livemode?: unknown; data?: { object?: unknown } };
    }>(tx, `SELECT id, type, payload, attempts FROM stripe_events WHERE processed_at IS NULL AND next_attempt_at <= $1
        ORDER BY received_at, id LIMIT 1 FOR UPDATE SKIP LOCKED`, [at]);
    if (!ev) return null;
    const obj = ev.payload?.data?.object;
    let outcome: BillingOutcome;
    await tx.query("SAVEPOINT billing_event");
    try {
      const lm = typeof ev.payload?.livemode === "boolean" ? ev.payload.livemode : null;
      outcome = obj && typeof obj === "object"
        ? (await plans.apply(tx, ev.type, obj as Json, unixSec(ev.payload?.created), at))
          ?? (await handlers[ev.type]?.(tx, obj as Json, lm, at)) ?? "ignored" : "ignored";
      // PL-17: not_ours_closed keeps its checkout-close write while recording outcome not_ours.
      const keep = outcome === "not_ours_closed";
      if (keep) outcome = "not_ours";
      await tx.query(!keep && (outcome === "wait" || outcome === "not_ours")
        ? "ROLLBACK TO SAVEPOINT billing_event" : "RELEASE SAVEPOINT billing_event");
    } catch (error) {
      await tx.query("ROLLBACK TO SAVEPOINT billing_event");
      outcome = "error";
      await tx.query("UPDATE stripe_events SET last_error=$2 WHERE id=$1",
        [ev.id, (error instanceof Error ? error.message : "error").replaceAll("\u0000", "").slice(0, 500) || "error"]);
    }
    const attempts = ev.attempts + 1;
    if ((outcome === "wait" || outcome === "error") && attempts < config.maxAttempts) {
      await tx.query("UPDATE stripe_events SET attempts=$2, next_attempt_at=$3 WHERE id=$1",
        [ev.id, attempts, new Date(at.getTime() + Math.min(config.backoffMaxMs, config.backoffBaseMs * 2 ** (attempts - 1)))]);
    } else {
      if (outcome === "wait" || outcome === "error") outcome = "orphaned";
      await tx.query("UPDATE stripe_events SET attempts=$2, processed_at=$3, outcome=$4 WHERE id=$1", [ev.id, attempts, at, outcome]);
    }
    return { id: ev.id, type: ev.type, outcome };
  });

  async function repaySweep(at: Date, late: () => boolean) {
    let after = "00000000-0000-0000-0000-000000000000";
    for (let i = 0; i < REPAY_SWEEP_LIMIT && !late(); i += 1) {
      let repaid: string | null;
      try {
        repaid = await deps.service(async (tx) => {
          const w = await one<{ tenant_id: string }>(tx, `SELECT tenant_id FROM wallets WHERE owed > 0 AND balance > reserved
            AND tenant_id > $1::uuid ORDER BY tenant_id LIMIT 1 FOR UPDATE SKIP LOCKED`, [after]);
          if (!w) return null;
          after = w.tenant_id;
          await repayOwed(tx, { tenantId: w.tenant_id, ledgerId: deps.generateId(), now: at });
          return w.tenant_id;
        });
      } catch { deps.report?.({ eventId: `repay:${after}`, type: "wallet.repay", outcome: "error" }); continue; }
      if (repaid === null) break;
      deps.report?.({ eventId: `repay:${repaid}`, type: "wallet.repay", outcome: "repaid" });
    }
  }

  return {
    config,
    async runOnce(limit = 50, options: { readonly deadline?: Date } = {}) {
      const [at, outcomes] = [now(), {} as Record<string, number>];
      let claimed = 0;
      const late = () => options.deadline !== undefined && now().getTime() >= options.deadline.getTime();
      await repaySweep(at, late);
      while (claimed < limit && !late()) {
        const a = await applyNext(at);
        if (!a) break;
        claimed += 1;
        outcomes[a.outcome] = (outcomes[a.outcome] ?? 0) + 1;
        deps.report?.({ eventId: a.id, type: a.type, outcome: a.outcome });
      }
      return { claimed, outcomes };
    },
  };
}
export type BillingWorker = ReturnType<typeof createBillingWorker>;
