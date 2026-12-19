"use client";

import { Check, Minus, WarningCircle } from "@phosphor-icons/react";
import { useMutation } from "@tanstack/react-query";
import { useEffect, useState, type ReactNode } from "react";
import type { BillingPlan, HubPlan, PlanFeature, PlanFeatureOffReason, PlanInterval, PlanStatus } from "@zs/contracts";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardHeader, CardTitle } from "@/components/ui/card";
import { DisabledReason } from "@/components/ui/disabled-reason";
import { Segmented } from "@/components/ui/segmented";
import { ErrorNote, LoadingRows, PageHeader } from "@/components/ui/states";
import { ApiError } from "@/lib/api";
import { useApi } from "@/lib/api/react";
import { plural } from "@/lib/plural";
import { browserZone, PLAN_WATCH_MS, usePlan } from "@/lib/queries";
import { formatDay } from "@/lib/time";
import { formatMoney, formatNumber } from "@/lib/utils";
import { NoticeStrip, useIntentMutation } from "./shared";

const day = (instant: string, zone: string) => formatDay(instant, zone, "long");
export const price = (cents: number) => formatMoney(cents / 100, "USD");
export const SHOPIFY_ADMIN_HINT = "Open your Shopify admin, then Settings > Apps.";

type Tone = "success" | "neutral" | "warn" | "danger" | "info";
export const PLAN_BADGE = {
  none: { label: "No plan", tone: "neutral" }, trialing: { label: "Trial", tone: "info" },
  active: { label: "Active", tone: "success" }, past_due: { label: "Payment failed", tone: "danger" },
  unpaid: { label: "Unpaid", tone: "danger" }, canceled: { label: "Ended", tone: "neutral" },
  incomplete: { label: "Waiting for payment", tone: "warn" }, incomplete_expired: { label: "Payment not finished", tone: "neutral" },
  paused: { label: "Paused", tone: "neutral" },
} as const satisfies Record<PlanStatus, { label: string; tone: Tone }>;

const HOLDS_PLAN: ReadonlySet<PlanStatus> = new Set(["trialing", "active", "past_due"]);
const OFF_WORDS: Record<PlanFeatureOffReason, string> = {
  read_only: "paused until the plan is paid", not_running: "not running right now", paused: "paused by support",
  disabled: "off until you turn it on", stopped: "stopped", quiet_hours: "waiting for quiet hours to end",
  no_budget: "paused, its daily AI budget is used up or set to zero",
  not_approved: "waiting for you to approve its message", missing_setup: "waiting for a sending number or link its message needs",
};
const CHECKOUT_ERRORS: Record<string, string> = {
  checkout_open: "A checkout is already open. Finish it, or wait an hour and start again.",
  plan_exists: "You already have a plan. Change it in billing.",
  billing_provider: "Your plan is billed through Shopify.",
};

export function planDateLine(plan: BillingPlan, zone: string): string | null {
  if (plan.status === "trialing" && plan.trialEnd) return `Trial ends ${day(plan.trialEnd, zone)}. Your card is charged then.`;
  if (!plan.currentPeriodEnd || !HOLDS_PLAN.has(plan.status)) return null;
  const end = day(plan.currentPeriodEnd, zone);
  return plan.cancelAtPeriodEnd ? `Ends ${end}. Nothing more is charged.` : `Renews ${end}`;
}

export function grantSummary(plan: BillingPlan, zone: string): { name: string; endLine: string | null } | null {
  const g = plan.grant;
  if (!g) return null;
  const name = plan.catalog.find((o) => o.plan === g.plan)?.name ?? g.plan;
  return { name, endLine: g.grantedUntil ? `Included until ${day(g.grantedUntil, zone)}.` : null };
}

export const onFreeFallback = (plan: BillingPlan, now = Date.now()) =>
  plan.freeTier === true && !plan.grant && plan.readOnlyAfter !== null && new Date(plan.readOnlyAfter).getTime() <= now;

export function billingNotice(plan: BillingPlan, zone: string, now = Date.now()): { tone: "warn" | "danger"; text: string } | null {
  const after = plan.freeTier ? "the business moves to the free allowances" : "the business turns read-only";
  if (plan.readOnly) {
    return {
      tone: "danger",
      text: "Your business is read-only: you can see everything, but nothing new is sent or saved. " +
        "Fix billing or choose a plan to turn it back on.",
    };
  }
  if (plan.paymentFailedAt && plan.readOnlyAfter) {
    return {
      tone: "warn",
      text: onFreeFallback(plan, now)
        ? "Your last payment failed, so the business now has the free allowances. Update your card to return to your plan."
        : `Your last payment failed. Update your card by ${day(plan.readOnlyAfter, zone)}, or ${after}.`,
    };
  }
  if (plan.readOnlyAfter && !HOLDS_PLAN.has(plan.status)) {
    if (plan.freeTier && new Date(plan.readOnlyAfter).getTime() <= now) return null;
    const tail = plan.freeTier ? after : "the business is read-only";
    return { tone: "warn", text: `Your plan ends ${day(plan.readOnlyAfter, zone)}. After that ${tail} until you choose a plan.` };
  }
  return null;
}

export const featureLines = (features: readonly PlanFeature[] | undefined) => (features ?? []).map((f) => ({
  text: f.state === "included" ? f.label : `${f.label}: ${OFF_WORDS[f.offReason ?? "disabled"]}`,
  on: f.state === "included",
}));

export const planFeaturesFresh = (r: {
  isFetchedAfterMount: boolean; fetchStatus: "fetching" | "paused" | "idle"; isRefetchError: boolean;
}) => (r.isFetchedAfterMount || r.fetchStatus === "idle") && r.fetchStatus !== "paused" && !r.isRefetchError;

const PlanLines = ({ limits, features, className = "space-y-2" }: {
  limits: NonNullable<BillingPlan["limits"]>; features: readonly PlanFeature[] | undefined; className?: string;
}) => (
  <ul className={className}>
    {[
      plural(limits.seats, "team seat", "team seats"),
      plural(limits.managedConnections, "managed connection", "managed connections"),
      limits.automationTokens > 0 ? plural(limits.automationTokens, "automation token", "automation tokens") : "No automation tokens",
      `${formatNumber(limits.emailsPerMonth)} emails a month`,
    ].map((item) => (
      <li key={item} className="flex items-center gap-2 text-sm text-fg-2">
        <Check size={16} aria-hidden className="text-success" />{item}
      </li>
    ))}
    {featureLines(features).map((l) => (
      <li key={l.text} data-feature-state={l.on ? "included" : "off"}
        className={`flex items-center gap-2 text-sm ${l.on ? "text-fg-2" : "text-muted"}`}>
        {l.on ? <Check size={16} aria-hidden className="text-success" /> : <Minus size={16} aria-hidden />}{l.text}
      </li>
    ))}
  </ul>
);

const PlanCard = ({ id, title, badges, head, limits, features, linesCls, footer }: {
  id: string; title: string; badges?: ReactNode; head?: ReactNode;
  limits?: NonNullable<BillingPlan["limits"]> | null; features?: readonly PlanFeature[] | undefined;
  linesCls?: string; footer?: ReactNode;
}) => (
  <Card aria-labelledby={id}>
    <CardHeader><div>
      <div className="flex flex-wrap items-center gap-2"><CardTitle id={id}>{title}</CardTitle>{badges}</div>
      {head}
    </div></CardHeader>
    {limits ? <PlanLines limits={limits} features={features} {...(linesCls ? { className: linesCls } : {})} /> : null}
    {footer}
  </Card>
);

const PriceLine = ({ cents, interval, size = "text-2xl" }: { cents: number; interval: PlanInterval | null | undefined; size?: string }) => (
  <p className="mt-2">
    <span className={`tabular ${size} font-extrabold tracking-display text-fg`}>{price(cents)}</span>
    <span className="text-sm text-muted">{interval === "year" ? " a year" : " a month"}</span>
  </p>
);

const ShopifyManage = ({ url }: { url: string | null }) => url
  ? <Button variant="secondary" asChild><a href={url} target="_top" rel="noopener noreferrer">Manage billing in Shopify</a></Button>
  : <p className="text-sm text-fg-2">{SHOPIFY_ADMIN_HINT}</p>;

const go = (url: string) => { window.location.assign(url); };
const checkoutMessage = (error: unknown) => (error instanceof ApiError ? CHECKOUT_ERRORS[error.reason ?? ""] : undefined);

export function PlanView() {
  const api = useApi();
  const [returned, setReturned] = useState<"success" | "cancelled" | "shopify" | null>(null);
  const [watchUntil, setWatchUntil] = useState<number | undefined>(undefined);
  const [watching, setWatching] = useState(false);
  const [firstShape, setFirstShape] = useState<string | null>(null);
  const [interval, setInterval] = useState<PlanInterval>("month");
  const [extra, setExtra] = useState(0);

  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const v = q.get("checkout");
    if (v === "success" || v === "cancelled") setReturned(v);
    else if (q.get("shopify") === "welcome") { setReturned("shopify"); setWatchUntil(Date.now() + PLAN_WATCH_MS); }
  }, []);
  useEffect(() => {
    if (watchUntil === undefined) return;
    setWatching(true);
    const t = window.setTimeout(() => setWatching(false), Math.max(0, watchUntil - Date.now()));
    return () => window.clearTimeout(t);
  }, [watchUntil]);

  const plan = usePlan({ poll: returned === "success", watchUntil });
  const shape = plan.data ? `${plan.data.status}|${plan.data.plan}|${plan.data.interval}|${plan.data.founding}` : null;
  useEffect(() => { if (returned === "shopify" && shape !== null) setFirstShape((f) => f ?? shape); }, [returned, shape]);

  const intent = (chosen: HubPlan) => ({ plan: chosen, interval, extraConnections: interval === "month" ? extra : 0 });
  const checkout = useIntentMutation<HubPlan, { checkoutUrl: string }>({
    keyOf: intent, run: (chosen, opt) => api.startPlanCheckout(intent(chosen), opt), invalidate: () => [],
    onSuccess: (r) => go(r.checkoutUrl),
    onError: (e) => {
      if (e instanceof ApiError && e.reason === "checkout_open" && typeof e.details.checkoutUrl === "string") go(e.details.checkoutUrl);
    },
  });
  const portal = useMutation({ mutationFn: () => api.openBillingPortal(), onSuccess: (r) => go(r.url) });

  const header = (
    <PageHeader title="Plan"
      description="One monthly price, clear limits, and you can leave any time. Usage comes from your prepaid wallet." />
  );
  if (plan.isPending) return <>{header}<LoadingRows rows={4} /></>;
  if (plan.isError) return <>{header}<ErrorNote error={plan.error} retry={() => plan.refetch()} /></>;

  const data = plan.data;
  const holds = HOLDS_PLAN.has(data.status);
  const settled = returned === "success" ? holds
    : returned === "shopify" ? !watching || (firstShape !== null && shape !== firstShape) : false;
  const fresh = planFeaturesFresh(plan);
  const shown = (f: readonly PlanFeature[] | undefined) => (fresh ? f : undefined);
  const zone = browserZone();
  const granted = grantSummary(data, zone);
  const notice = granted ? null : billingNotice(data, zone);
  const current = data.plan ? data.catalog.find((o) => o.plan === data.plan) : undefined;
  const shopify = data.billingProvider === "shopify";
  const dateLine = planDateLine(data, zone);

  return (
    <>
      {header}
      <div className="space-y-2">
        {(returned === "success" || returned === "shopify") && !settled ? (
          <NoticeStrip tone="info" role="status" className="p-4 text-info">
            {returned === "shopify"
              ? "Thanks. Shopify is confirming your plan. A change can take a few minutes to show here; this page checks again on its own."
              : "Thanks. Stripe is confirming your plan; it shows here in a moment."}
          </NoticeStrip>
        ) : null}
        {returned === "cancelled" && !holds ? (
          <p role="status" className="rounded-md bg-tray p-4 text-sm text-fg-2">Checkout was cancelled. Nothing was charged.</p>
        ) : null}
        {notice ? (
          <div role="alert" className={`flex flex-col gap-3 rounded-md p-4 text-sm sm:flex-row sm:items-center sm:justify-between ${
            notice.tone === "danger" ? "bg-danger-tint text-danger" : "bg-warn-tint text-warn"}`}>
            <p className="flex items-start gap-3"><WarningCircle size={20} aria-hidden className="mt-px shrink-0" />{notice.text}</p>
            {data.portalEnabled ? (
              <Button variant="secondary" onClick={() => portal.mutate()} disabled={portal.isPending} aria-busy={portal.isPending}>
                Fix billing
              </Button>
            ) : shopify && data.shopifyManageUrl ? <ShopifyManage url={data.shopifyManageUrl} /> : null}
          </div>
        ) : null}
        {granted ? (
          <div className="tray">
            <PlanCard id="plan-title" title={`Included plan: ${granted.name}`} badges={<Badge tone="success">Included</Badge>}
              head={granted.endLine ? <p className="mt-2 text-sm text-muted">{granted.endLine}</p> : null}
              limits={data.limits} features={shown(data.features)} />
          </div>
        ) : current && holds ? (
          <div className="tray grid grid-cols-1 gap-1.5 lg:grid-cols-[minmax(0,1fr)_380px] lg:gap-2">
            <PlanCard id="plan-title" title={`${current.name} plan`}
              badges={<>
                <Badge tone={PLAN_BADGE[data.status].tone}>{PLAN_BADGE[data.status].label}</Badge>
                {data.founding ? <Badge tone="accent">Founding rate</Badge> : null}
              </>}
              head={<>
                <PriceLine size="text-3xl" interval={data.interval}
                  cents={(data.founding && current.foundingPrices ? current.foundingPrices : current.prices)[data.interval ?? "month"]} />
                {dateLine ? <p className="text-sm text-muted">{dateLine}</p> : null}
                {onFreeFallback(data) ? <p className="text-sm text-muted">The free allowances apply until your card is updated.</p> : null}
              </>}
              limits={data.limits ?? current.limits} features={shown(data.limits ? data.features : current.features)}
              footer={data.extraConnections > 0 ? (
                <p className="mt-4 text-sm text-muted">
                  Includes {plural(data.extraConnections, "extra connection", "extra connections")} at{" "}
                  {price(data.extraConnectionPrice)} a month each.
                </p>
              ) : null} />
            <Card aria-labelledby="billing-title" className="self-start">
              <CardHeader><CardTitle id="billing-title">Billing</CardTitle></CardHeader>
              <div className="space-y-3">
                {shopify ? (
                  <>
                    <p className="text-sm text-muted">
                      Your plan is billed through Shopify. Change or cancel it on Shopify&apos;s plan page.
                    </p>
                    <ShopifyManage url={data.shopifyManageUrl} />
                  </>
                ) : (
                  <>
                    <p className="text-sm text-muted">
                      Change your card, see invoices, switch plans or cancel on Stripe&apos;s secure page.
                    </p>
                    {portal.isError ? <ErrorNote error={portal.error} /> : null}
                    <Button variant="secondary" onClick={() => portal.mutate()} disabled={!data.portalEnabled || portal.isPending}
                      aria-busy={portal.isPending} aria-describedby={data.portalEnabled ? undefined : "portal-off"}>Manage billing</Button>
                    {data.portalEnabled ? null : <DisabledReason id="portal-off">Billing is not available here yet.</DisabledReason>}
                  </>
                )}
              </div>
            </Card>
          </div>
        ) : (
          <section aria-labelledby="choose-title" className="space-y-3">
            {data.freeTier && data.limits && !data.readOnly ? (
              <div className="tray">
                <PlanCard id="free-title" title="Free allowances" badges={<Badge tone="success">Free</Badge>}
                  head={<p className="mt-2 text-sm text-muted">What your business can use without a plan. Choose a plan for more.</p>}
                  limits={data.limits} features={shown(data.features)} />
              </div>
            ) : null}
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 id="choose-title" className="text-lg font-bold">Choose a plan</h2>
              <Segmented label="Billing period" value={interval} onChange={setInterval}
                options={[{ value: "month", label: "Monthly" }, { value: "year", label: "Yearly, 2 months free" }]} />
            </div>
            {data.trialAvailable ? (
              <p className="text-sm text-muted">
                Every plan starts with a {data.trialDays}-day free trial. Your card is charged when it ends.
              </p>
            ) : null}
            {shopify ? (
              <div className="flex flex-col gap-3 rounded-md bg-tray p-4 sm:flex-row sm:items-center sm:justify-between">
                <p className="text-sm text-fg-2">Your business is billed through Shopify. Choose your plan on Shopify&apos;s plan page.</p>
                <ShopifyManage url={data.shopifyManageUrl} />
              </div>
            ) : null}
            {checkout.isError ? <ErrorNote error={checkout.error} message={checkoutMessage(checkout.error)} /> : null}
            <div className="grid grid-cols-1 gap-2 md:grid-cols-3">
              {data.catalog.map((offer) => {
                const busy = checkout.isPending && checkout.variables === offer.plan;
                return (
                  <PlanCard key={offer.plan} id={`offer-${offer.plan}`} title={offer.name}
                    badges={offer.foundingPrices ? <Badge tone="accent">Founding rate</Badge> : null}
                    head={<>
                      <PriceLine cents={(offer.foundingPrices ?? offer.prices)[interval]} interval={interval} />
                      {offer.foundingPrices ? <p className="text-xs text-muted">List price {price(offer.prices[interval])}</p> : null}
                    </>}
                    limits={offer.limits} features={shown(offer.features)} linesCls="mb-4 space-y-2"
                    footer={shopify ? null : (
                      <Button className="w-full" onClick={() => checkout.mutate(offer.plan)}
                        disabled={!data.checkoutEnabled || checkout.isPending} aria-busy={busy}
                        aria-describedby={data.checkoutEnabled ? undefined : "checkout-off"}>
                        {busy ? "Opening Stripe…" : `Choose ${offer.name}`}
                      </Button>
                    )} />
                );
              })}
            </div>
            {data.checkoutEnabled || shopify ? null : (
              <DisabledReason id="checkout-off">Paying for a plan is not switched on here yet.</DisabledReason>
            )}
            {shopify ? null : interval === "month" ? (
              <label className="flex flex-wrap items-center gap-3 text-sm text-fg-2">
                Extra managed connections, {price(data.extraConnectionPrice)} a month each
                <input type="number" inputMode="numeric" min={0} max={20} value={extra}
                  onChange={(e) => setExtra(Math.max(0, Math.min(20, Math.trunc(Number(e.target.value) || 0))))}
                  className="min-h-11 w-20 rounded-md bg-surface px-3 text-fg shadow-[inset_0_0_0_1px_var(--border-strong)]" />
              </label>
            ) : <p className="text-sm text-muted">Extra connections are sold with monthly plans.</p>}
          </section>
        )}
      </div>
    </>
  );
}
