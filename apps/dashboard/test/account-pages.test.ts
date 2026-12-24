// Account > Plan, Settings, Activity, and business profile form (PL-8..PL-27, BP-2..BP-20, B05).
import { createElement as h } from "react";
import { describe, expect, it, vi } from "vitest";
import {
  actionLogEntrySchema, FREE_PLAN_LIMITS, PLAN_CATALOG, PLAN_FEATURE_OFF_REASONS, planFeatures, type BillingPlan, type BusinessProfile,
} from "@zs/contracts";
import { ActivityView, ACTIVITY_OWNER_ONLY, ReceiptView, receiptHref } from "../src/components/account/activity-view";
import {
  billingNotice, featureLines, grantSummary, onFreeFallback, PLAN_BADGE, planDateLine, PlanView, planFeaturesFresh, SHOPIFY_ADMIN_HINT,
} from "../src/components/account/plan-view";
import {
  BUSINESS_DEMO_NOTE, BUSINESS_NOT_AVAILABLE, BUSINESS_OWNER_ONLY, FACTS_UNAVAILABLE, SettingsView,
} from "../src/components/account/settings-view";
import { codeRefusal, redeemedText } from "../src/components/account/tester-code";
import { actionLabel, actorLabel, approvalBadge, recordHref } from "../src/lib/action-log";
import { ApiError, createApi, isApiError } from "../src/lib/api";
import { demoError } from "../src/lib/api/errors";
import { createDemoActions, DEMO_APPROVED_ACTION_ID } from "../src/lib/api/demo/actions";
import { createDemoBilling } from "../src/lib/api/demo/billing";
import { DEMO_BUSINESS } from "../src/lib/api/demo/seed";
import {
  countryChoices, draftForm, factProvenance, fieldFromIssuePath, newerProfile, normalizedForm, readBusinessForm, toBusinessForm,
} from "../src/lib/business-profile";
import { PLAN_POLL_MS, PLAN_WATCH_MS, PLAN_WATCH_POLL_MS, planRefetchInterval } from "../src/lib/queries";
import { businessFixture, esc, has, lacks, lacksRe, matches, renderClean, renderData } from "./dashboard-kit";
import { failQuery, keys } from "./helpers/render";

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(), useRouter: () => ({ push() {}, replace() {} }), usePathname: () => "/account/activity",
}));
const MIDNIGHT = "2026-11-21T03:30:00.000Z", base = await createDemoBilling().getBillingPlan();
const p = (change: Partial<BillingPlan> = {}): BillingPlan =>
  ({ ...base, status: "active", trialEnd: null, currentPeriodEnd: MIDNIGHT, ...change });
const rp = (data: BillingPlan, opts?: { updatedAt: number }) =>
  renderClean(h(PlanView), { fill: (c) => c.setQueryData(keys.plan, data, opts) });
type FState = "on" | "disabled" | "stopped" | "paused";
const pf = (a: FState, r: FState, i: FState, m: FState = "disabled") =>
  planFeatures(PLAN_CATALOG.studio.limits, { appointment_reminder: a, review_request: r, inquiry_followup: i, missed_call_textback: m });
const BUSINESS = businessFixture({
  legalName: "Halden & Rowe Ltd", phoneE164: "+442079460000", timeZone: "Europe/London", currency: "EUR",
  postalAddress: { line1: "12 Mill Lane", city: "Leeds", country: "GB" }, revision: 2,
});

describe("account pages: plan, settings, activity, and business profile form", () => {
  it("handles plan dates, warnings, free-tier fallback, grants, features, Shopify, and polling (PL-8..PL-27)", async () => {
    const t = Date.parse(MIDNIGHT), w = t + PLAN_WATCH_MS, iv = planRefetchInterval, bn = billingNotice;
    const pastDue = p({ status: "past_due", paymentFailedAt: "2026-11-14T00:00:00.000Z", readOnlyAfter: MIDNIGHT });
    const failing = p({ freeTier: true, status: "past_due", paymentFailedAt: "2026-11-14T00:00:00.000Z", readOnlyAfter: MIDNIGHT });
    const ending = p({ freeTier: true, status: "canceled", readOnlyAfter: MIDNIGHT });
    const granted = p({ grant: { source: "grant", plan: "pro", grantedUntil: MIDNIGHT }, status: "none", plan: null, interval: null,
      limits: { ...base.catalog[2]!.limits } }), fail = bn(pastDue, "Asia/Tokyo");
    const rd = { isFetchedAfterMount: true, fetchStatus: "idle" as const, isRefetchError: false }, live = pf("on", "disabled", "stopped");
    const byReason = Object.fromEntries(PLAN_FEATURE_OFF_REASONS.map((r) => [r, featureLines(planFeatures(PLAN_CATALOG.solo.limits,
      { appointment_reminder: r, review_request: "on", inquiry_followup: "on", missed_call_textback: "on" }))[0]!]));
    const allOn = await createDemoBilling({
      switches: async () => ({ appointment_reminder: "on", review_request: "on", inquiry_followup: "on", missed_call_textback: "on" }),
    }).getBillingPlan();
    const billing = createDemoBilling(), wallet = await billing.getWallet();
    const liveApi = createApi({ mode: "live" }).api as unknown as Record<string, unknown>;
    expect([
      planDateLine(p(), "Pacific/Honolulu"), planDateLine(p(), "Asia/Tokyo"),
      planDateLine(p({ cancelAtPeriodEnd: true }), "Pacific/Honolulu"),
      planDateLine(p({ status: "trialing", trialEnd: MIDNIGHT }), "Asia/Tokyo"), planDateLine(p({ status: "canceled" }), "UTC"),
      bn(p(), "UTC"), fail, bn(p({ status: "unpaid", readOnly: true }), "UTC")?.tone,
      bn(failing, "UTC", t - 1)?.text, onFreeFallback(failing, t), onFreeFallback({ ...failing, freeTier: false }, t),
      bn(failing, "UTC", t)?.text, bn(ending, "UTC", t - 1)?.text, bn(ending, "UTC", t),
      grantSummary(granted, "Asia/Tokyo"), grantSummary(p({ grant: { source: "grant", plan: "studio", grantedUntil: null } }), "UTC"),
      grantSummary(p(), "UTC"), featureLines(live), featureLines(pf("paused", "on", "on"))[0], featureLines(undefined),
      Object.values(byReason).every((l) => !l.on),
      featureLines(pf("read_only" as never, "read_only" as never, "read_only" as never, "read_only" as never)).every((l) => !l.on),
      planFeaturesFresh(rd), planFeaturesFresh({ ...rd, fetchStatus: "fetching" }), planFeaturesFresh({ ...rd, fetchStatus: "paused" }),
      planFeaturesFresh({ ...rd, isRefetchError: true }), planFeaturesFresh({ ...rd, isFetchedAfterMount: false, fetchStatus: "fetching" }),
      (await billing.getBillingPlan()).features!.map((f) => f.state), allOn.features!.map((f) => f.state), PLAN_BADGE.past_due.label,
      iv({ status: "active" }, { watchUntil: w }, t), iv({ status: "active" }, { watchUntil: w }, w - 1),
      iv({ status: "active" }, { watchUntil: w }, w), iv({ status: "none" }, { poll: true }, t),
      iv({ status: "active" }, { poll: true }, t), iv(undefined, {}, t), wallet.available,
      liveApi.getUsage, liveApi.getChecklist, liveApi.listConnections, typeof liveApi.getWallet,
    ]).toEqual([
      "Renews Friday, November 20", "Renews Saturday, November 21", "Ends Friday, November 20. Nothing more is charged.",
      "Trial ends Saturday, November 21. Your card is charged $99 a month from then, unless you cancel first under Billing.", null, null,
      { tone: "warn", text: expect.stringContaining("Update your card by Saturday, November 21") }, "danger",
      expect.stringContaining("the business moves to the free allowances"), true, false,
      "Your last payment failed, so the business now has the free allowances. Update your card to return to your plan.",
      expect.stringContaining("moves to the free allowances"), null,
      { name: "Pro", endLine: "Included until Saturday, November 21." }, { name: "Studio", endLine: null }, null,
      [{ text: "Appointment reminders", on: true }, { text: "Review requests: off until you turn it on", on: false },
        { text: "Agents that draft with AI: stopped", on: false }],
      { text: "Appointment reminders: paused by support", on: false }, [], true, true, true, true, false, false, false,
      ["off", "off", "off"], ["included", "included", "included"], "Payment failed",
      PLAN_WATCH_POLL_MS, PLAN_WATCH_POLL_MS, false, PLAN_POLL_MS, false, false, wallet.balance - wallet.reserved,
      undefined, undefined, undefined, "function",
    ]);
    const ar = (s: string) => `Appointment reminders: ${s}`;
    expect(Object.fromEntries(Object.entries(byReason).map(([k, v]) => [k, v.text]))).toEqual({
      read_only: ar("paused until the plan is paid"), not_running: ar("not running right now"), paused: ar("paused by support"),
      disabled: ar("off until you turn it on"), stopped: ar("stopped"), quiet_hours: ar("waiting for quiet hours to end"),
      no_budget: ar("paused, the daily AI budget is used up or set to zero"),
      not_approved: ar("waiting for you to approve its message"),
      missing_setup: ar("waiting for a sending number or link its message needs"),
    });
    lacksRe(JSON.stringify(fail), /refund/i); lacksRe(bn(failing, "UTC", t - 1)?.text ?? "", /read-only/);
    lacksRe(JSON.stringify([await billing.getBillingPlan(), wallet]), /deposit|payout|refund|text message|text number|\bsms\b|gmail/i);
    has(rp(p({ freeTier: true, status: "none", plan: null, interval: null,
      limits: { ...FREE_PLAN_LIMITS } })),
      "Free allowances", "100 emails a month", "1 automation token<", "Choose a plan");
    const gHtml = rp(granted), noBanner = rp(p({ grant: { source: "grant", plan: "solo", grantedUntil: null },
      status: "past_due", paymentFailedAt: "2026-11-14T00:00:00.000Z", readOnlyAfter: MIDNIGHT }));
    has(gHtml, "Included plan: Pro"); matches(gHtml, /Included until (Friday, November 20|Saturday, November 21)\./);
    lacksRe(gHtml, /Choose a plan|Choose Pro|Choose Solo|Manage billing|Fix billing|read-only/);
    has(noBanner, "Included plan: Solo"); lacks(noBanner, "Update your card"); lacks(rp(base), "Included plan");
    lacksRe(rp(p({ features: live })), /Appointment reminders|Review requests/);
    const current = { updatedAt: Date.now() + 60_000 }, fHtml = rp(p({ features: live }), current);
    matches(fHtml, /data-feature-state="included"[^>]*>.*?Appointment reminders<\/li>/);
    has(fHtml, "Review requests: off until you turn it on", "Agents that draft with AI: stopped");
    lacksRe(fHtml, /Review requests<|Agents that draft with AI</);
    const pickerSw = {
      appointment_reminder: "on", review_request: "disabled", inquiry_followup: "disabled", missed_call_textback: "on",
    } as const;
    const picker = rp({ ...p({ status: "none", plan: null, limits: null }),
      catalog: base.catalog.map((o) => ({ ...o, features: planFeatures(o.limits, pickerSw) })) }, current);
    matches(picker, /Missed-call text back<\/li>/); lacksRe(picker, /Missed-call text back:|Rule-based agents/);
    has(picker, "Agents that draft with AI: off until you turn it on");
    has(rp(base), "Studio plan", ">Trial<", "Billing is not available here yet.");
    has(rp({ ...base, status: "none", plan: null, limits: null }), "Choose Solo", "Paying for a plan is not switched on here yet.");
    const url = "https://admin.shopify.com/store/halden-rowe/charges/zs-business-connections/pricing_plans";
    const shopify = { ...base, billingProvider: "shopify" as const, checkoutEnabled: false, portalEnabled: false, shopifyManageUrl: url };
    const held = rp({ ...shopify, status: "active" }), sp = rp({ ...shopify, status: "none", plan: null, limits: null });
    const unk = rp({ ...shopify, status: "none", plan: null, limits: null, shopifyManageUrl: null });
    has(held, "Manage billing in Shopify", `href="${url}"`); lacks(held, "Billing is not available here yet.");
    has(sp, "Manage billing in Shopify");
    lacksRe(sp, /Choose Solo|Extra managed connections|Paying for a plan is not switched on here yet\./);
    has(unk, esc(SHOPIFY_ADMIN_HINT).replaceAll(">", "&gt;")); lacks(unk, "Manage billing in Shopify");
  });

  it("offers paid plans during a tester's grant and says what is charged, when and how to stop it (PL-28, PL-29)", () => {
    const trial = (c: Partial<BillingPlan> = {}) => planDateLine(p({ status: "trialing", trialEnd: MIDNIGHT, ...c }), "UTC");
    const founding = { month: 6900, year: 69000 }, catalog = base.catalog.map((o) => (o.plan === "studio" ? { ...o, foundingPrices: founding } : o));
    expect([
      trial({ extraConnections: 2 }), trial({ interval: "year" }), trial({ founding: true, catalog }), trial({ founding: true }), trial({ plan: null }),
      trial({ interval: null }), trial({ billingProvider: "shopify" }), trial({ cancelAtPeriodEnd: true }),
    ]).toEqual([
      ...["$119 a month ", "$990 a year ", "$69 a month ", "$69 a month ", "", ""].map((c) =>
        `Trial ends Saturday, November 21. Your card is charged ${c}from then, unless you cancel first under Billing.`),
      "Trial ends Saturday, November 21. Shopify charges you from then, unless you cancel first under Billing.",
      "Trial ends Saturday, November 21. Nothing is charged.",
    ]);
    const free = { freeTier: true, status: "none", plan: null, interval: null, trialAvailable: true, trialDays: 14 } as const;
    const testing = p({ ...free, grant: { source: "tester", plan: "solo", grantedUntil: MIDNIGHT }, limits: { ...PLAN_CATALOG.solo.limits } });
    const html = rp(testing);
    has(html, "Included plan: Solo", "Nothing is charged. After that you have the free allowances.", "Choose a plan", "Choose Pro",
      "Every plan starts with a 14-day free trial. When it ends your card is charged the price shown and any extra connections", "from the Billing card on this page.");
    lacksRe(html, /AI-drafted replies need a plan|role="alert"/);
    const freeHtml = rp(p({ ...free, limits: { ...FREE_PLAN_LIMITS } }));
    has(freeHtml, "AI-drafted replies need a plan.", "I have a tester code", "gives your business Solo for 14 days, with no card");
    has(rp(p({ freeTier: true, status: "past_due", paymentFailedAt: MIDNIGHT, readOnlyAfter: MIDNIGHT, limits: { ...FREE_PLAN_LIMITS } })),
      "until your card is updated. AI-drafted replies need a plan.");
    has(rp(p({ founding: true })), "$69");
    const failed = rp({ ...testing, status: "past_due", plan: "pro", interval: "month", paymentFailedAt: MIDNIGHT, readOnlyAfter: MIDNIGHT, portalEnabled: true });
    has(failed, "Your last payment failed. Update your card to return to your plan.", "Fix billing", "Included plan: Solo", "After that you have the free allowances.");
    lacks(failed, "Choose Pro", "Nothing is charged");
    // A paid plan that lapsed to the Free allowances may use one; inside its days of grace it may not.
    const lapsed = { freeTier: true, status: "past_due", paymentFailedAt: MIDNIGHT, limits: { ...FREE_PLAN_LIMITS } } as const;
    has(rp(p({ ...lapsed, readOnlyAfter: MIDNIGHT })), "I have a tester code", "until your card is updated. AI-drafted replies need a plan.");
    lacks(rp(p({ ...lapsed, readOnlyAfter: "2999-01-01T00:00:00.000Z" })), "tester code");
    // Only a business on the Free allowances can use a code: not a tester, a subscriber, a comped or a read-only one.
    for (const page of [html, failed, rp(base), rp(p({ ...free, freeTier: false, limits: null })), rp(p({ ...free, status: "canceled", readOnly: true, limits: null }))])
      lacks(page, "tester code");
    expect([redeemedText({ plan: "solo", grantedUntil: MIDNIGHT }, "Solo", "UTC"), redeemedText({ plan: "solo", grantedUntil: MIDNIGHT }, "Solo", "UTC", true)])
      .toEqual(["Your business has Solo until Saturday, November 21. Nothing is charged.", "Your business has Solo until Saturday, November 21."]);
    expect([new ApiError("rate_limited", "x", 429), new ApiError("not_found", "x", 404), demoError("Conflict", { reason: "checkout_open" }),
      demoError("Conflict", { reason: "tester_code_used" }), new ApiError("network", "x")].map(codeRefusal))
      .toEqual(["Too many tries. Wait an hour, then try again.", "Tester codes are not available here yet.",
        "You opened a checkout in the last hour. Wait an hour, then use the code.", undefined, undefined]);
  });

  it("renders settings/activity and validates business profile form (BP-2..BP-20, B05)", async () => {
    const sv = (data: unknown = BUSINESS, opts?: { staff?: boolean }) => renderData(h(SettingsView), [[keys.business, data]], opts);
    const html = sv(), staff = sv(BUSINESS, { staff: true }), locked = sv({ ...BUSINESS, factsUnavailable: true });
    const loading = renderClean(h(SettingsView)), missing = renderClean(h(SettingsView), {
      fill: (c) => failQuery(c, keys.business, new ApiError("not_found", "We could not find that.", 404)),
    });
    has(html, `value="${esc(DEMO_BUSINESS)}"`, `value="${esc("Halden & Rowe Ltd")}"`, 'value="+442079460000"',
      'value="12 Mill Lane"', BUSINESS_DEMO_NOTE);
    matches(html, /<option value="EUR" selected="">EUR · Euro<\/option>/, /<option value="GB" selected="">United Kingdom<\/option>/,
      /<button[^>]*type="submit"[^>]*disabled=""[^>]*>Save changes/);
    lacksRe(html, /saved to your business|\+1 212 555 0142<\/|Only an owner can change/);
    has(loading, 'aria-label="Loading business details"'); lacks(loading, "Save changes");
    for (const live of [false, true]) {
      lacksRe(renderClean(h(SettingsView), { live }),
        /Coming soon|Notifications|New booking|Agent needs approval|Monday results|role="switch"/);
    }
    has(staff, BUSINESS_OWNER_ONLY); lacks(staff, BUSINESS_DEMO_NOTE);
    matches(staff, /<fieldset[^>]*disabled=""/, /<button[^>]*type="submit"[^>]*disabled=""[^>]*aria-describedby="business-locked"/);
    has(missing, BUSINESS_NOT_AVAILABLE, `value="${esc(DEMO_BUSINESS)}"`);
    matches(missing, /<option value="" selected="">Not available<\/option>/, /<fieldset[^>]*disabled=""/,
      /<button[^>]*type="submit"[^>]*disabled=""/);
    lacksRe(missing, /<option value="USD" selected="">/);
    const unavail = FACTS_UNAVAILABLE.replaceAll("'", "&#x27;");
    for (const f of ["hours", "tone", "policies"]) has(locked, `data-testid="provenance-${f}" class="mt-1 text-xs text-meta">${unavail}`);
    matches(locked, /<fieldset id="biz-hours"[^>]*disabled=""/, /<fieldset id="biz-policies"[^>]*disabled=""/,
      /<textarea[^>]*id="biz-tone"[^>]*disabled=""|<textarea[^>]*disabled=""[^>]*id="biz-tone"/);
    lacksRe(locked, /<input[^>]*id="biz-name"[^>]*disabled=""/);

    const api = createDemoActions({ clock: { now: () => new Date("2026-11-20T15:00:00.000Z") } }), id = DEMO_APPROVED_ACTION_ID;
    const first = await api.listActions({ limit: 3 });
    for (const item of first.items) expect(actionLogEntrySchema.parse(item)).toEqual(item);
    const rest = await api.listActions({ cursor: first.nextCursor!, limit: 10 }), all = [...first.items, ...rest.items];
    const zero = "00000000-0000-4000-8000-000000000000";
    await expect(api.getAction(zero)).rejects.toSatisfy((e) => isApiError(e, "not_found"));
    for (const cursor of ["", zero]) await expect(api.listActions({ cursor })).rejects.toSatisfy((e) => isApiError(e, "validation"));
    expect([first.items.length, rest.nextCursor, new Set(all.map((i) => i.id)).size, all.map((i) => i.createdAt),
      actorLabel({ kind: "agent", agent: "inquiry_followup" }), actorLabel({ kind: "system", name: "public_intake" }),
      actorLabel({ kind: "person", memberId: null, role: null }), actorLabel({ kind: "person", memberId: id, role: "staff" }),
      actionLabel("inbox.reply.send"), approvalBadge({ id, status: "approved" }), approvalBadge({ id, status: "expired" }).label,
      approvalBadge({ id, status: "revoked" }).label, recordHref({ type: "contact", id }), recordHref({ type: "booking", id })]).toEqual([
      3, null, all.length, [...all.map((i) => i.createdAt)].sort().reverse(),
      "Follow-up agent", "Your booking page", "A former member", "Staff", "Inbox reply send",
      { label: "Approved", tone: "success" }, "Approval expired", "Approval revoked", `/customers/${id}`, null]);
    const page = await api.listActions(), list = renderData(h(ActivityView), [[keys.actions, { pages: [page], pageParams: [null] }]]);
    has(list, "Activity", "Follow-up agent", `href="${receiptHref(id)}"`);
    const cards = [...list.matchAll(/<a [^>]*data-approval-card=""[^>]*>/g)].map((m) => m[0]);
    expect(cards.length).toBe(page.items.filter((i) => i.approval).length);
    for (const card of cards) matches(card, /href="\/account\/activity\/[0-9a-f-]{36}"/);
    const entry = await api.getAction(id), ce = (await api.listActions({ limit: 20 })).items.find((i) => i.target.type === "contact")!;
    has(renderData(h(ReceiptView, { id: entry.id }), [[keys.action(entry.id), entry]]),
      `data-receipt="${entry.id}"`, entry.target.id, entry.approval!.id, "Approved");
    const ch = renderData(h(ReceiptView, { id: ce.id }), [[keys.action(ce.id), ce]]);
    has(ch, `>${ce.id}<`, `href="/customers/${ce.target.id}"`); matches(ch, /<time dateTime="/i);
    const aStaff = renderClean(h(ActivityView), { staff: true }); has(aStaff, ACTIVITY_OWNER_ONLY); lacks(aStaff, "data-action=");

    const CLOSED = { mon: null, tue: null, wed: null, thu: null, fri: null, sat: null, sun: null };
    const ADDR = { line1: "12 Mill Lane", city: "Leeds", country: "GB" } as const;
    const MARK = { setBy: "a1b2c3d4-1a3f-4b5c-9d7e-000000000001", setAt: "2026-11-22T10:00:00.000Z", revision: 2 };
    const prof = (change: Partial<BusinessProfile> = {}) => businessFixture({ displayName: "Halden & Rowe", ...change });
    const bp = (patch: Partial<ReturnType<typeof toBusinessForm>>, svd = prof()) =>
      readBusinessForm(svd, { ...toBusinessForm(svd), ...patch });
    const em = (n: number) => "😀".repeat(n), fp = factProvenance, np = newerProfile, rb = readBusinessForm;
    const badErr = (patch: Partial<ReturnType<typeof toBusinessForm>>, field: string) =>
      expect(bp(patch)).toMatchObject({ ok: false, errors: { [field]: expect.any(String) } });
    const full = prof({ legalName: "Halden & Rowe Ltd", phoneE164: "+442079460000", timeZone: "Europe/London", postalAddress: ADDR });
    const saved = prof({ description: "Jewellers since 1952.", services: ["Repairs", "Bridal consultation"] });
    const partial = bp({ postalCode: "LS1 4AB" }), withPhone = prof({ phoneE164: "+442079460000" });
    const cc = countryChoices(), cached = prof({ revision: 2, displayName: "Saved" }), next = prof({ revision: 3 });
    const withFacts = prof({ revision: 3, tone: "Warm." }), older = { ...prof({ revision: 3 }), factsUnavailable: true as const };
    const draft = { form: { ...toBusinessForm(older as BusinessProfile), legalName: "New Ltd" }, factsLocked: true };
    const pol = [{ title: "Refunds", text: "Ten days.", setBy: "m", setAt: "2026-11-22T10:00:00.000Z", revision: 3 }];
    const lp = prof({ revision: 3, tone: "Warm.", policies: pol }), loaded = toBusinessForm(lp), rebased = draftForm(draft, loaded, false);
    const f = toBusinessForm(prof());
    f.hours.mon = { isOpen: true, open: "09:00", close: "17:30" }; f.hours.sat = { isOpen: true, open: "18:00", close: "00:00" };
    const sh = prof({ hours: { ...CLOSED, sat: { open: "18:00", close: "24:00" } } }), shown = toBusinessForm(sh);
    const ro = prof({ hours: { ...CLOSED, mon: { open: "09:00", close: "17:00" } } });
    const sp = prof({ policies: [{ title: "Refunds", text: "Within 14 days.", ...MARK }] });
    const later = { ...MARK, setAt: "2026-11-23T10:00:00.000Z", revision: 3 };
    const listed = prof({ policies: [{ title: "Refunds", text: "Within 14 days.", ...MARK }], factMarks: { policies: later } });
    const bf = toBusinessForm(prof()), unavailP = { ...prof(), factsUnavailable: true as const };
    const uf = { ...toBusinessForm(unavailP), legalName: "Halden Ltd", tone: "", policies: [], hours: toBusinessForm(prof()).hours };
    uf.hours.mon = { isOpen: true, open: "", close: "" };
    expect(toBusinessForm(prof())).toEqual({
      displayName: "Halden & Rowe", legalName: "", phone: "", timeZone: "", currency: "USD", line1: "", line2: "", city: "", region: "",
      postalCode: "", country: "", description: "", services: "", tone: "", policies: [],
      hours: Object.fromEntries(Object.keys(CLOSED).map((d) => [d, { isOpen: false, open: "", close: "" }])),
    });
    expect(toBusinessForm(prof({ postalAddress: { ...ADDR, line2: "Unit 4", postalCode: "LS1 4AB" } })))
      .toMatchObject({ line1: "12 Mill Lane", line2: "Unit 4", city: "Leeds", region: "", postalCode: "LS1 4AB", country: "GB" });
    expect(toBusinessForm(saved)).toMatchObject({ description: "Jewellers since 1952.", services: "Repairs\nBridal consultation" });
    expect(rebased).toMatchObject({ legalName: "New Ltd", tone: "Warm.", hours: loaded.hours, policies: loaded.policies });
    expect(bp({ phone: "020 7946 0000" })).toMatchObject({ ok: false, errors: { phone: expect.stringContaining("country code") } });
    expect(cc.find((c) => c.code === "GB")?.name).toMatch(/United Kingdom/);
    expect(normalizedForm({ ...bf, hours: { ...bf.hours, mon: { isOpen: false, open: "09:00", close: "17:00" } },
      policies: [{ title: " ", text: "" }] })).toEqual(normalizedForm(bf));
    expect(normalizedForm({ ...bf, policies: [{ title: "Refunds", text: "" }] })).not.toEqual(normalizedForm(bf));
    for (const [patch, changes, svd] of [
      [{}, {}, full], [{ legalName: " Halden & Rowe Ltd ", timeZone: "Europe/London", currency: "EUR" },
        { legalName: "Halden & Rowe Ltd", timeZone: "Europe/London", currency: "EUR" }],
      [{ legalName: " ", phone: "", timeZone: "", line1: "", city: "", country: "" },
        { legalName: null, phoneE164: null, timeZone: null, postalAddress: null }, full],
      [{ phone: "+44 (20) 7946-0000" }, { phoneE164: "+442079460000" }], [{ phone: "  " }, { phoneE164: null }, withPhone],
      [{ line1: "12 Mill Lane ", city: "Leeds", country: "GB", postalCode: "LS1 4AB" },
        { postalAddress: { line1: "12 Mill Lane", city: "Leeds", postalCode: "LS1 4AB", country: "GB" } }],
      [{ region: " West Yorkshire " }, {}, prof({ postalAddress: { ...ADDR, region: "West Yorkshire" } })],
      [{}, {}, saved], [{ description: "  Jewellers.  " }, { description: "Jewellers." }],
      [{ description: "  " }, { description: null }, saved],
      [{ services: " Repairs \n\r\n Bridal consultation\n" }, { services: ["Repairs", "Bridal consultation"] }],
      [{ services: "" }, { services: [] }, saved], [{ tone: "  Warm.  " }, { tone: "Warm." }],
      [{ tone: "" }, { tone: null }, prof({ tone: "Warm." })],
      [{ policies: [{ title: " Refunds ", text: " Within 14 days. " }, { title: "", text: " " }] },
        { policies: [{ title: "Refunds", text: "Within 14 days." }] }],
      [{}, {}, sp], [{ policies: [] }, { policies: [] }, sp],
    ] as Array<[Partial<ReturnType<typeof toBusinessForm>>, Record<string, unknown>, BusinessProfile?]>) {
      expect(bp(patch, svd)).toEqual({ ok: true, changes });
    }
    expect([
      !partial.ok && Object.keys(partial.errors).sort(), bp({ displayName: em(120) }).ok, bp({ legalName: em(200) }).ok,
      bp({ legalName: em(201) }).ok, bp({ services: Array.from({ length: 20 }, (_, i) => `Service ${i}`).join("\n") }).ok,
      cc.every((c, i) => i === 0 || cc[i - 1]!.name.localeCompare(c.name) <= 0),
      np(cached, prof({ revision: 1 })), np(cached, next), np(prof({ revision: 3 }), next), np(undefined, next),
      np(withFacts, older), np(older, withFacts), rb(lp, rebased), draftForm(draft, loaded, true),
      draftForm({ form: draft.form, factsLocked: false }, loaded, false), draftForm(null, loaded, false),
      rb(prof(), f), shown.hours.sat, rb(sh, shown),
      rb(sh, { ...shown, hours: { ...shown.hours, sat: { ...shown.hours.sat, isOpen: false } } }),
      rb({ ...ro, hours: { ...ro.hours!, mon: { close: "17:00", open: "09:00" } } }, toBusinessForm(ro)),
      fp(prof(), "hours"), fp(prof(), "policies"), fp(prof({ tone: "Warm." }), "tone"),
      fp(prof({ tone: "Warm.", factMarks: { tone: MARK } }), "tone"), fp(prof({ tone: null, factMarks: { tone: MARK } }), "tone"),
      fp(listed, "policies"), fp({ ...listed, factMarks: {} }, "policies"), rb(unavailP, uf),
    ]).toEqual([
      ["city", "country", "line1"], true, true, false, true, true, cached, next, next, next, withFacts, withFacts,
      { ok: true, changes: { legalName: "New Ltd" } }, draft.form, draft.form, loaded,
      { ok: true, changes: { hours: { ...CLOSED, mon: { open: "09:00", close: "17:30" }, sat: { open: "18:00", close: "24:00" } } } },
      { isOpen: true, open: "18:00", close: "00:00" }, { ok: true, changes: {} }, { ok: true, changes: { hours: null } },
      { ok: true, changes: {} }, { known: false }, { known: false }, { known: true, mark: null },
      { known: true, mark: { setBy: MARK.setBy, setAt: MARK.setAt } }, { known: false },
      { known: true, mark: { setBy: later.setBy, setAt: later.setAt } },
      { known: true, mark: { setBy: MARK.setBy, setAt: MARK.setAt } }, { ok: true, changes: { legalName: "Halden Ltd" } },
    ]);
    for (const phone of ["---", "( )", " . "]) expect(bp({ phone }, withPhone).ok, phone).toBe(false);
    for (const displayName of [em(121), "  ", "x".repeat(121)]) badErr({ displayName }, "displayName");
    badErr({ description: "x".repeat(2001) }, "description"); badErr({ tone: "x".repeat(501) }, "tone");
    for (const services of ["Repairs\nrepairs", Array.from({ length: 21 }, (_, i) => `Service ${i}`).join("\n"), "x".repeat(81)]) {
      badErr({ services }, "services");
    }
    for (const [open, close] of [["10:00", ""], ["17:00", "09:00"]] as const) {
      const hf = toBusinessForm(prof()); hf.hours.tue = { isOpen: true, open, close };
      expect(rb(prof(), hf)).toMatchObject({ ok: false, errors: { hours: expect.any(String) } });
    }
    for (const policies of [[{ title: "Refunds", text: "" }], [{ title: "Refunds", text: "a" }, { title: "refunds", text: "b" }],
      [{ title: "Re\nfunds", text: "a" }], Array.from({ length: 11 }, (_, i) => ({ title: `P${i}`, text: "a" }))]) {
      badErr({ policies }, "policies");
    }
    for (const [ip, fld] of [["changes.description", "description"], ["changes.services.0", "services"], ["changes.timeZone", "timeZone"],
      ["changes.currency", "currency"], ["changes.phoneE164", "phone"], ["changes.postalAddress.city", "city"],
      ["changes.postalAddress", "line1"], ["expectedRevision", null], ["changes.hours.mon.close", "hours"],
      ["changes.tone", "tone"], ["changes.policies.0.title", "policies"]] as const) expect(fieldFromIssuePath(ip), ip).toBe(fld);
  });
});
