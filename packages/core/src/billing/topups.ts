// M5 wallet top-ups (stripe.md S-1, S-2; PL-15, PL-17).
import {
  Conflict, createTopUpCommandSchema, NotFound, topUpSchema, ValidationFailed, WALLET_TOPUP_CREATE_ACTION,
  type ActionCommand, type ActionResult, type TopUp,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import type { ActionHandler } from "../actions/dispatch.js";
import { currentTenant } from "../booking/create.js";
import { parseOrFail } from "../crm/rows.js";
import { lockTenantPlan } from "./plan-gate.js";
import {
  CHECKOUT_LIFETIME_MS, CHECKOUT_RETRY_LIMIT_MS, iso, isOtherProvider, notStripe, one,
  rememberUrl, runCheckout,
} from "./shared.js";
import type { CheckoutSessionRequest, StripeClient } from "./stripe.js";

export { CHECKOUT_LIFETIME_MS, CHECKOUT_RETRY_LIMIT_MS };
interface TopUpRow {
  id: string; amount: string; currency: string; status: TopUp["status"];
  refunded: string; created_at: Date; paid_at: Date | null;
}
const TOPUP_COLS = "id, amount, currency, status, refunded, created_at, paid_at";
export const topUpFromRow = (r: TopUpRow): TopUp => topUpSchema.parse({
  id: r.id, amount: Number(r.amount), currency: r.currency, status: r.status,
  refunded: Number(r.refunded), createdAt: r.created_at.toISOString(), paidAt: iso(r.paid_at),
});
export type CheckoutTerms = Pick<CheckoutSessionRequest, "successUrl" | "cancelUrl" | "productName">;
export interface TopUpTerms {
  readonly currency: string; readonly minAmount: number; readonly maxAmount: number; readonly checkout: CheckoutTerms;
}
export type TopUpDispatchConfig = { readonly topUp?: TopUpTerms };

export const createTopUpHandler: ActionHandler<TopUpDispatchConfig> = {
  async resolveTarget(tx, target) {
    if (target.type !== "wallet_topup") throw new ValidationFailed("Top-ups require a wallet_topup target");
    const tenantId = await currentTenant(tx);
    return tenantId && tenantId === target.tenantId ? { tenantId, type: "wallet_topup", id: target.id } : null;
  },
  async handle({ tx, command, binding, now, config }) {
    const { payload } = parseOrFail(createTopUpCommandSchema, command);
    if (command.target.id !== payload.topupId) throw new ValidationFailed("Target must name the top-up");
    const terms = config.topUp;
    if (!terms) throw new NotFound();
    // PL-17: checked under plan lock so a Shopify link and top-up serialize cleanly.
    await lockTenantPlan(tx, binding.tenantId);
    if (await isOtherProvider(tx, binding.tenantId)) throw notStripe();
    if (payload.amount < terms.minAmount || payload.amount > terms.maxAmount)
      throw new ValidationFailed(`Top-ups are between ${terms.minAmount} and ${terms.maxAmount} minor units`);
    const wallet = await one<{ currency: string }>(tx, "SELECT currency FROM wallets WHERE tenant_id=$1", [binding.tenantId]);
    if (wallet && wallet.currency !== terms.currency)
      throw new Conflict("The wallet holds another currency than top-ups are taken in", { reason: "wallet_currency" });
    const row = (await one<TopUpRow>(tx, `INSERT INTO wallet_topups (tenant_id, id, amount, currency, created_by,
        created_at, updated_at, checkout_success_url, checkout_cancel_url, checkout_product_name)
      VALUES ($1,$2,$3,$4,$5,$6,$6,$7,$8,$9) RETURNING ${TOPUP_COLS}`,
    [binding.tenantId, payload.topupId, payload.amount, terms.currency, binding.actorId, now,
      terms.checkout.successUrl, terms.checkout.cancelUrl, terms.checkout.productName]))!;
    return { result: { ...topUpFromRow(row) } };
  },
};
export const topUpHandlers: Readonly<Record<string, ActionHandler>> = Object.freeze({
  [WALLET_TOPUP_CREATE_ACTION]: createTopUpHandler as ActionHandler,
});
export const getTopUp = async (tx: Transaction, tenantId: string, topupId: string): Promise<TopUp | null> => {
  const row = await one<TopUpRow>(tx, `SELECT ${TOPUP_COLS} FROM wallet_topups WHERE tenant_id=$1 AND id=$2`, [tenantId, topupId]);
  return row ? topUpFromRow(row) : null;
};

export interface TopUpForCheckout {
  readonly topup: TopUp; readonly walletCurrency: string | null; readonly checkout: CheckoutTerms | null;
  readonly checkoutUrl: string | null; readonly billingProvider: string;
}
export async function getTopUpForCheckout(tx: Transaction, tenantId: string, topupId: string): Promise<TopUpForCheckout | null> {
  const r = await one<TopUpRow & {
    wallet_currency: string | null; checkout_success_url: string | null; checkout_cancel_url: string | null;
    checkout_product_name: string | null; checkout_url: string | null; billing_provider: string | null;
  }>(tx, `SELECT ${TOPUP_COLS.split(",").map((c) => `t.${c.trim()}`).join(", ")}, w.currency AS wallet_currency,
    t.checkout_success_url, t.checkout_cancel_url, t.checkout_product_name, t.checkout_url, p.billing_provider
    FROM wallet_topups t LEFT JOIN wallets w ON w.tenant_id=t.tenant_id LEFT JOIN tenant_plans p ON p.tenant_id=t.tenant_id
    WHERE t.tenant_id=$1 AND t.id=$2`, [tenantId, topupId]);
  if (!r) return null;
  const checkout = r.checkout_success_url !== null && r.checkout_cancel_url !== null && r.checkout_product_name !== null
    ? { successUrl: r.checkout_success_url, cancelUrl: r.checkout_cancel_url, productName: r.checkout_product_name } : null;
  return {
    topup: topUpFromRow(r), walletCurrency: r.wallet_currency, checkout,
    checkoutUrl: r.checkout_url, billingProvider: r.billing_provider ?? "stripe",
  };
}
export const rememberCheckoutUrl = rememberUrl("wallet_topups");
export const listTopUps = async (tx: Transaction, tenantId: string, limit = 20): Promise<TopUp[]> =>
  (await tx.query<TopUpRow>(`SELECT ${TOPUP_COLS} FROM wallet_topups WHERE tenant_id=$1 ORDER BY created_at DESC, id LIMIT $2`,
    [tenantId, limit])).rows.map(topUpFromRow);

export async function startTopUp(i: {
  readonly command: ActionCommand; readonly dispatch: (c: ActionCommand) => Promise<ActionResult>;
  readonly read: (id: string) => Promise<TopUpForCheckout | null>; readonly remember: (id: string, url: string) => Promise<void>;
  readonly stripe: StripeClient; readonly tenantId: string; readonly now: Date; readonly signal?: AbortSignal;
}): Promise<{ topup: TopUp; checkoutUrl: string }> {
  const parsed = parseOrFail(createTopUpCommandSchema, i.command);
  const { item, checkoutUrl } = await runCheckout({
    command: parsed, dispatch: i.dispatch, read: () => i.read(parsed.payload.topupId), item: (f) => f.topup,
    remember: i.remember, now: i.now, closedReason: "topup_closed", missingMessage: "The top-up is not available",
    expiredMessage: "The top-up can no longer be paid; start a new one",
    check: (f, t) => {
      if (f.walletCurrency !== null && f.walletCurrency !== t.currency)
        throw new Conflict("The wallet holds another currency than this top-up", { reason: "wallet_currency" });
    },
    create: (f, t, expiresAt) => i.stripe.createCheckoutSession(
      { tenantId: i.tenantId, topupId: t.id, amount: t.amount, currency: t.currency, ...(f.checkout ?? i.stripe.config), expiresAt },
      i.signal ? { signal: i.signal } : {}),
  });
  return { topup: item, checkoutUrl };
}
