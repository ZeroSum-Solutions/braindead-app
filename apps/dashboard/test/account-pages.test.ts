// Account > Plan and Settings (stripe.md, delivery.md D-4, PL-8..PL-27, BP-10..BP-19).
import { createElement as h } from "react";
import { describe, expect, it } from "vitest";
import { PLAN_CATALOG, PLAN_FEATURE_OFF_REASONS, planFeatures, type BillingPlan, type BusinessProfile } from "@zs/contracts";
import {
  billingNotice, featureLines, grantSummary, onFreeFallback, PLAN_BADGE, planDateLine, PlanView, planFeaturesFresh, SHOPIFY_ADMIN_HINT,
} from "../src/components/account/plan-view";
import {
  BUSINESS_DEMO_NOTE, BUSINESS_NOT_AVAILABLE, BUSINESS_OWNER_ONLY, FACTS_UNAVAILABLE, SettingsView,
} from "../src/components/account/settings-view";
import { ApiError, createApi } from "../src/lib/api";
import { createDemoBilling } from "../src/lib/api/demo/billing";
import { DEMO_BUSINESS } from "../src/lib/api/demo/seed";
import { PLAN_POLL_MS, PLAN_WATCH_MS, PLAN_WATCH_POLL_MS, planRefetchInterval } from "../src/lib/queries";
import { has, lacks, renderClean } from "./dashboard-kit";
import { failQuery, keys } from "./helpers/render";

const MIDNIGHT = "2026-11-21T03:30:00.000Z";
const base = await createDemoBilling().getBillingPlan();
const plan = (change: Partial<BillingPlan> = {}): BillingPlan =>
  ({ ...base, status: "active", trialEnd: null, currentPeriodEnd: MIDNIGHT, ...change });
const rp = (data: BillingPlan, opts?: { updatedAt: number }) =>
  renderClean(h(PlanView), { fill: (c) => c.setQueryData(keys.plan, data, opts) });
const esc = (s: string) => s.replaceAll("&", "&amp;");
type FState = "on" | "disabled" | "stopped" | "paused";
const pf = (a: FState, r: FState, i: FState, m: FState = "disabled") =>
  planFeatures(PLAN_CATALOG.studio.limits, { appointment_reminder: a, review_request: r, inquiry_followup: i, missed_call_textback: m });

describe("plan", () => {
  it("dates renewals/trials/ends in viewer zone and warns on past_due/unpaid (PL-8)", () => {
    expect([planDateLine(plan(), "Pacific/Honolulu"), planDateLine(plan(), "Asia/Tokyo"),
      planDateLine(plan({ cancelAtPeriodEnd: true }), "Pacific/Honolulu"),
      planDateLine(plan({ status: "trialing", trialEnd: MIDNIGHT }), "Asia/Tokyo"), planDateLine(plan({ status: "canceled" }), "UTC")])
      .toEqual(["Renews Friday, November 20", "Renews Saturday, November 21", "Ends Friday, November 20. Nothing more is charged.",
        "Trial ends Saturday, November 21. Your card is charged then.", null]);
    expect(billingNotice(plan(), "UTC")).toBeNull();
    const fail = billingNotice(plan({ status: "past_due", paymentFailedAt: "2026-11-14T00:00:00.000Z", readOnlyAfter: MIDNIGHT }),
      "Asia/Tokyo");
    expect(fail).toEqual({ tone: "warn", text: expect.stringContaining("Update your card by Saturday, November 21") });
    expect(billingNotice(plan({ status: "unpaid", readOnly: true }), "UTC")?.tone).toBe("danger");
    expect(JSON.stringify(fail)).not.toMatch(/refund/i);
  });

  it("handles free-tier fallback and operator grants without checkout/billing noise (PL-22, PL-27)", () => {
    const t = Date.parse(MIDNIGHT);
    const failing = plan({ freeTier: true, status: "past_due", paymentFailedAt: "2026-11-14T00:00:00.000Z", readOnlyAfter: MIDNIGHT });
    expect(billingNotice(failing, "UTC", t - 1)?.text).toContain("the business moves to the free allowances");
    expect(billingNotice(failing, "UTC", t - 1)?.text).not.toMatch(/read-only/);
    expect([onFreeFallback(failing, t), onFreeFallback({ ...failing, freeTier: false }, t)]).toEqual([true, false]);
    expect(billingNotice(failing, "UTC", t)?.text)
      .toBe("Your last payment failed, so the business now has the free allowances. Update your card to return to your plan.");
    const ending = plan({ freeTier: true, status: "canceled", readOnlyAfter: MIDNIGHT });
    expect(billingNotice(ending, "UTC", t - 1)?.text).toContain("moves to the free allowances");
    expect(billingNotice(ending, "UTC", t)).toBeNull();
    has(rp(plan({ freeTier: true, status: "none", plan: null, interval: null,
      limits: { ...base.catalog[0]!.limits, seats: 1, managedConnections: 1, automationTokens: 1, emailsPerMonth: 100 } })),
      "Free allowances", "100 emails a month", "1 automation token<", "Choose a plan");

    const granted = plan({ grant: { source: "grant", plan: "pro", grantedUntil: MIDNIGHT }, status: "none", plan: null, interval: null,
      limits: { ...base.catalog[2]!.limits } });
    expect([grantSummary(granted, "Asia/Tokyo"), grantSummary(plan({ grant: { source: "grant", plan: "studio", grantedUntil: null } }),
      "UTC"), grantSummary(plan(), "UTC")])
      .toEqual([{ name: "Pro", endLine: "Included until Saturday, November 21." }, { name: "Studio", endLine: null }, null]);
    const html = rp(granted);
    has(html, "Included plan: Pro");
    expect(html).toMatch(/Included until (Friday, November 20|Saturday, November 21)\./);
    expect(html).not.toMatch(/Choose a plan|Choose Pro|Choose Solo|Manage billing|Fix billing|read-only/);
    const noBanner = rp(plan({ grant: { source: "grant", plan: "solo", grantedUntil: null },
      status: "past_due", paymentFailedAt: "2026-11-14T00:00:00.000Z", readOnlyAfter: MIDNIGHT }));
    has(noBanner, "Included plan: Solo"); lacks(noBanner, "Update your card"); lacks(rp(base), "Included plan");
  });

  it("never calls off agent features included and hides stale cached features (PL-26)", async () => {
    const live = pf("on", "disabled", "stopped");
    expect(featureLines(live)).toEqual([
      { text: "Appointment reminders", on: true }, { text: "Review requests: off until you turn it on", on: false },
      { text: "Agents that draft with AI: stopped", on: false },
    ]);
    expect(featureLines(pf("paused", "on", "on"))[0]).toEqual({ text: "Appointment reminders: paused by support", on: false });
    const byReason = Object.fromEntries(PLAN_FEATURE_OFF_REASONS.map((r) => [r, featureLines(planFeatures(PLAN_CATALOG.solo.limits,
      { appointment_reminder: r, review_request: "on", inquiry_followup: "on", missed_call_textback: "on" }))[0]!]));
    expect(Object.fromEntries(Object.entries(byReason).map(([k, v]) => [k, v.text]))).toEqual({
      read_only: "Appointment reminders: paused until the plan is paid", not_running: "Appointment reminders: not running right now",
      paused: "Appointment reminders: paused by support", disabled: "Appointment reminders: off until you turn it on",
      stopped: "Appointment reminders: stopped", quiet_hours: "Appointment reminders: waiting for quiet hours to end",
      no_budget: "Appointment reminders: paused, its daily AI budget is used up or set to zero",
      not_approved: "Appointment reminders: waiting for you to approve its message",
      missing_setup: "Appointment reminders: waiting for a sending number or link its message needs",
    });
    expect(Object.values(byReason).every((l) => !l.on)).toBe(true);
    expect(featureLines(undefined)).toEqual([]);
    expect(featureLines(pf("read_only" as never, "read_only" as never, "read_only" as never, "read_only" as never))
      .every((l) => !l.on)).toBe(true);
    expect(rp(plan({ features: live }))).not.toMatch(/Appointment reminders|Review requests/);
    const rd = { isFetchedAfterMount: true, fetchStatus: "idle" as const, isRefetchError: false };
    expect([planFeaturesFresh(rd), planFeaturesFresh({ ...rd, fetchStatus: "fetching" }),
      planFeaturesFresh({ ...rd, fetchStatus: "paused" }), planFeaturesFresh({ ...rd, isRefetchError: true }),
      planFeaturesFresh({ ...rd, isFetchedAfterMount: false, fetchStatus: "fetching" })]).toEqual([true, true, false, false, false]);
    const current = { updatedAt: Date.now() + 60_000 }, html = rp(plan({ features: live }), current);
    expect(html).toMatch(/data-feature-state="included"[^>]*>.*?Appointment reminders<\/li>/);
    has(html, "Review requests: off until you turn it on", "Agents that draft with AI: stopped");
    expect(html).not.toMatch(/Review requests<|Agents that draft with AI</);
    const picker = rp({ ...plan({ status: "none", plan: null, limits: null }),
      catalog: base.catalog.map((o) => ({ ...o, features: planFeatures(o.limits,
        { appointment_reminder: "on", review_request: "disabled", inquiry_followup: "disabled", missed_call_textback: "on" }) })) },
      current);
    expect(picker).toMatch(/Missed-call text back<\/li>/);
    expect(picker).not.toMatch(/Missed-call text back:|Rule-based agents/);
    has(picker, "Agents that draft with AI: off until you turn it on");
    expect((await createDemoBilling().getBillingPlan()).features!.map((f) => f.state)).toEqual(["off", "off", "off"]);
    const allOn = await createDemoBilling({
      switches: async () => ({ appointment_reminder: "on", review_request: "on", inquiry_followup: "on", missed_call_textback: "on" }),
    }).getBillingPlan();
    expect(allOn.features!.map((f) => f.state)).toEqual(["included", "included", "included"]);
  });

  it("renders demo/Shopify billing, polling, contract wording, and live API surface (PL-18, PL-19)", async () => {
    expect(PLAN_BADGE.past_due.label).toBe("Payment failed");
    has(rp(base), "Studio plan", ">Trial<", "Billing is not available here yet.");
    has(rp({ ...base, status: "none", plan: null, limits: null }), "Choose Solo", "Paying for a plan is not switched on here yet.");
    const url = "https://admin.shopify.com/store/halden-rowe/charges/zs-business-connections/pricing_plans";
    const shopify = { ...base, billingProvider: "shopify" as const, checkoutEnabled: false, portalEnabled: false, shopifyManageUrl: url };
    const held = rp({ ...shopify, status: "active" });
    has(held, "Manage billing in Shopify", `href="${url}"`); lacks(held, "Billing is not available here yet.");
    const sp = rp({ ...shopify, status: "none", plan: null, limits: null });
    has(sp, "Manage billing in Shopify");
    expect(sp).not.toMatch(/Choose Solo|Extra managed connections|Paying for a plan is not switched on here yet\./);
    const unk = rp({ ...shopify, status: "none", plan: null, limits: null, shopifyManageUrl: null });
    has(unk, esc(SHOPIFY_ADMIN_HINT).replaceAll(">", "&gt;")); lacks(unk, "Manage billing in Shopify");

    const now = Date.parse(MIDNIGHT), w = now + PLAN_WATCH_MS;
    expect([planRefetchInterval({ status: "active" }, { watchUntil: w }, now),
      planRefetchInterval({ status: "active" }, { watchUntil: w }, w - 1),
      planRefetchInterval({ status: "active" }, { watchUntil: w }, w),
      planRefetchInterval({ status: "none" }, { poll: true }, now),
      planRefetchInterval({ status: "active" }, { poll: true }, now), planRefetchInterval(undefined, {}, now)])
      .toEqual([PLAN_WATCH_POLL_MS, PLAN_WATCH_POLL_MS, false, PLAN_POLL_MS, false, false]);
    const billing = createDemoBilling(), wallet = await billing.getWallet();
    expect(JSON.stringify([await billing.getBillingPlan(), wallet]))
      .not.toMatch(/deposit|payout|refund|text message|text number|\bsms\b|gmail/i);
    expect(wallet.available).toBe(wallet.balance - wallet.reserved);
    const liveApi = createApi({ mode: "live" }).api as unknown as Record<string, unknown>;
    for (const n of ["getUsage", "getChecklist", "listConnections"]) expect(liveApi[n], n).toBeUndefined();
    expect(typeof liveApi.getWallet).toBe("function");
  });
});

const BUSINESS: BusinessProfile = {
  displayName: DEMO_BUSINESS, legalName: "Halden & Rowe Ltd", phoneE164: "+442079460000", timeZone: "Europe/London", currency: "EUR",
  postalAddress: { line1: "12 Mill Lane", city: "Leeds", country: "GB" }, description: null, services: [], hours: null, tone: null,
  policies: [], factMarks: {}, revision: 2, updatedAt: "2026-10-23T10:00:00.000Z",
};

describe("settings", () => {
  it("fills fields, shows loading/no notifications, and locks for staff, 404, and unavailable facts (BP-10..BP-19)", () => {
    const html = renderClean(h(SettingsView), { fill: (c) => c.setQueryData(keys.business, BUSINESS) });
    has(html, `value="${esc(DEMO_BUSINESS)}"`, `value="${esc("Halden & Rowe Ltd")}"`, 'value="+442079460000"',
      'value="12 Mill Lane"', BUSINESS_DEMO_NOTE);
    expect(html).toMatch(/<option value="EUR" selected="">EUR · Euro<\/option>/);
    expect(html).toMatch(/<option value="GB" selected="">United Kingdom<\/option>/);
    expect(html).not.toMatch(/saved to your business|\+1 212 555 0142<\/|Only an owner can change/);
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*disabled=""[^>]*>Save changes/);
    const loading = renderClean(h(SettingsView));
    has(loading, 'aria-label="Loading business details"'); lacks(loading, "Save changes");
    for (const live of [false, true]) {
      expect(renderClean(h(SettingsView), { live }))
        .not.toMatch(/Coming soon|Notifications|New booking|Agent needs approval|Monday results|role="switch"/);
    }
    const staff = renderClean(h(SettingsView), { staff: true, fill: (c) => c.setQueryData(keys.business, BUSINESS) });
    has(staff, BUSINESS_OWNER_ONLY); lacks(staff, BUSINESS_DEMO_NOTE);
    expect(staff).toMatch(/<fieldset[^>]*disabled=""/);
    expect(staff).toMatch(/<button[^>]*type="submit"[^>]*disabled=""[^>]*aria-describedby="business-locked"/);
    const missing = renderClean(h(SettingsView), {
      fill: (c) => failQuery(c, keys.business, new ApiError("not_found", "We could not find that.", 404)),
    });
    has(missing, BUSINESS_NOT_AVAILABLE, `value="${esc(DEMO_BUSINESS)}"`);
    expect(missing).toMatch(/<option value="" selected="">Not available<\/option>/);
    expect(missing).not.toMatch(/<option value="USD" selected="">/);
    expect(missing).toMatch(/<fieldset[^>]*disabled=""/); expect(missing).toMatch(/<button[^>]*type="submit"[^>]*disabled=""/);
    const locked = renderClean(h(SettingsView), { fill: (c) => c.setQueryData(keys.business, { ...BUSINESS, factsUnavailable: true }) });
    const unavail = FACTS_UNAVAILABLE.replaceAll("'", "&#x27;");
    for (const f of ["hours", "tone", "policies"]) has(locked, `data-testid="provenance-${f}" class="mt-1 text-xs text-meta">${unavail}`);
    expect(locked).toMatch(/<fieldset id="biz-hours"[^>]*disabled=""/);
    expect(locked).toMatch(/<fieldset id="biz-policies"[^>]*disabled=""/);
    expect(locked).toMatch(/<textarea[^>]*id="biz-tone"[^>]*disabled=""|<textarea[^>]*disabled=""[^>]*id="biz-tone"/);
    expect(locked).not.toMatch(/<input[^>]*id="biz-name"[^>]*disabled=""/);
  });
});
