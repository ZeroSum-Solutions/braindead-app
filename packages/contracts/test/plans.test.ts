import { describe, expect, it } from "vitest";
import * as C from "../src/index.js";
import { chk } from "./helpers.js";

// PL-1, PL-2, PL-13, PL-22, PL-26
describe("plans catalog, grants, and features", () => {
  it("holds catalog prices/limits/lookup keys, validates grants, and maps features", () => {
    const cat = C.PLAN_CATALOG;
    expect([cat.solo.prices, cat.studio.prices, cat.pro.prices])
      .toEqual([{ month: 4_900, year: 49_000 }, { month: 9_900, year: 99_000 }, { month: 19_900, year: 199_000 }]);
    expect([cat.solo.foundingPrices, cat.studio.foundingPrices, cat.pro.foundingPrices])
      .toEqual([null, { month: 6_900, year: 69_000 }, { month: 13_900, year: 139_000 }]);
    expect([cat.solo.limits, cat.studio.limits, cat.pro.limits]).toEqual([
      { seats: 2, bookableResources: 1, managedConnections: 1, automationTokens: 0,
        modelAgents: true, voice: false, agentDailyCapCents: 100, emailsPerMonth: 1_000 },
      { seats: 6, bookableResources: 3, managedConnections: 3, automationTokens: 2,
        modelAgents: true, voice: false, agentDailyCapCents: 100, emailsPerMonth: 4_000 },
      { seats: 15, bookableResources: 10, managedConnections: 10, automationTokens: 10,
        modelAgents: true, voice: true, agentDailyCapCents: 300, emailsPerMonth: 15_000 },
    ]);
    expect(C.TESTER_GRANT).toEqual({ plan: "solo", days: 14 });
    // agents.md G-22: a company starts from its plan's allowance, so no plan can spend more than one agent kind could.
    expect(C.COMPANY_DAILY_BUDGET_CENTS).toEqual({ free: 5, solo: 100, studio: 100, pro: 300, comped: 300 });
    expect(C.COMPANY_DAILY_BUDGET_CENTS).toMatchObject({ free: C.FREE_PLAN_LIMITS.agentDailyCapCents,
      solo: cat.solo.limits.agentDailyCapCents, studio: cat.studio.limits.agentDailyCapCents, pro: cat.pro.limits.agentDailyCapCents });
    expect([C.EXTRA_CONNECTION_PRICE, C.MAX_EXTRA_CONNECTIONS, C.ALL_PLAN_PRICE_KEYS.includes(C.PLAN_ADDON_LOOKUP_KEY)])
      .toEqual([1_000, 20, true]);
    expect(C.ALL_PLAN_PRICE_KEYS).toEqual([
      "hub_connection_month", "hub_pro_founding_month", "hub_pro_founding_year", "hub_pro_month", "hub_pro_year",
      "hub_solo_month", "hub_solo_year", "hub_studio_founding_month", "hub_studio_founding_year", "hub_studio_month", "hub_studio_year",
    ]);
    const read = {
      billingProvider: "stripe", status: "trialing", plan: "solo", interval: "month", founding: false, foundingInvite: false,
      extraConnections: 0, trialEnd: "2026-11-20T00:00:00.000Z", currentPeriodEnd: "2026-11-20T00:00:00.000Z",
      cancelAtPeriodEnd: false, trialAvailable: false, trialDays: 0, paymentFailedAt: null, readOnlyAfter: null, readOnly: false,
      limits: { ...cat.solo.limits }, extraConnectionPrice: C.EXTRA_CONNECTION_PRICE, currency: "usd",
      checkoutEnabled: true, portalEnabled: true, shopifyManageUrl: null,
      catalog: Object.values(cat).map((e) => ({
        plan: e.plan, name: e.name, prices: { ...e.prices }, foundingPrices: null, limits: { ...e.limits },
      })),
    };
    const grant = { source: "grant", plan: "pro", grantedUntil: "2027-01-31T23:59:59.000Z" };
    expect(["grant" in C.billingPlanSchema.parse(read), C.billingPlanSchema.parse({ ...read, grant }).grant,
      C.billingPlanSchema.parse({ ...read, grant: { ...grant, grantedUntil: null } }).grant])
      .toEqual([false, grant, { ...grant, grantedUntil: null }]);
    chk(C.planGrantSchema, [{ source: "grant", plan: "pro", grantedUntil: null }], []);
    chk(C.billingPlanSchema, [], [
      { ...grant, source: "stripe" }, { ...grant, plan: "enterprise" }, { ...grant, grantedUntil: "2027-01-31" },
      { ...grant, note: "retainer" }, { ...grant, grantedBy: "Dana" }, { source: "grant", plan: "pro" },
    ].map((g) => ({ ...read, grant: g })));
    const all = (v: "on" | "disabled" | "read_only") =>
      ({ appointment_reminder: v, review_request: v, inquiry_followup: v, missed_call_textback: v });
    const studio = cat.studio.limits, pro = cat.pro.limits;
    expect(C.planFeatures(studio, { ...all("on"), review_request: "disabled", inquiry_followup: "stopped",
      appointment_reminder: "paused" })).toEqual([
      { kind: "appointment_reminder", label: "Appointment reminders", state: "off", offReason: "paused" },
      { kind: "review_request", label: "Review requests", state: "off", offReason: "disabled" },
      { kind: "inquiry_followup", label: "Agents that draft with AI", state: "off", offReason: "stopped" },
    ]);
    expect([C.planFeatures(studio, all("on")).every((f) => f.state === "included" && f.offReason === null),
      C.planFeatures(studio, all("disabled")).some((f) => f.state === "included"),
      C.planFeatures(studio, all("read_only")).every((f) => f.state === "off" && f.offReason === "read_only"),
      C.planFeatures(null, all("on")).length]).toEqual([true, false, true, C.PLAN_FEATURES.length]);
    const kinds = (l: C.PlanLimits) => C.planFeatures(l, all("on")).map((f) => f.kind);
    expect([kinds(C.FREE_PLAN_LIMITS), kinds(cat.solo.limits), kinds(studio), kinds(pro)]).toEqual([
      ["appointment_reminder", "review_request"], ["appointment_reminder", "review_request", "inquiry_followup"],
      ["appointment_reminder", "review_request", "inquiry_followup"],
      ["appointment_reminder", "review_request", "inquiry_followup", "missed_call_textback"],
    ]);
    expect([C.planFeatures({ ...pro, voice: false }, all("on")).map((f) => f.kind).includes("missed_call_textback"),
      C.planFeatures({ ...pro, modelAgents: false }, all("on")).map((f) => f.kind).includes("inquiry_followup")]).toEqual([false, false]);
    const b = { readOnly: false, running: true, blockedBy: null, approved: true, equipped: true } as const;
    const w = { readOnly: true, running: false, blockedBy: "global_killed", approved: false, equipped: false } as const;
    const cases: readonly Parameters<typeof C.planFeatureSwitch>[0][] = [b, w, { ...w, readOnly: false },
      { ...w, readOnly: false, running: true }, { ...b, blockedBy: "disabled", approved: false },
      { ...b, blockedBy: "tenant_killed" }, { ...b, blockedBy: "quiet_hours", approved: false },
      { ...b, blockedBy: "cost_cap", approved: false }, { ...b, approved: false, equipped: false }, { ...b, equipped: false }];
    expect(cases.map(C.planFeatureSwitch)).toEqual(["on", "read_only", "not_running", "paused", "disabled", "stopped",
      "quiet_hours", "no_budget", "not_approved", "missing_setup"]);
    expect([C.planFeatureBlock("daily_cap"), C.planFeatureBlock("stalled"), C.planFeatureBlock(null)]).toEqual([null, null, null]);
    for (const r of ["global_killed", "disabled", "tenant_killed", "quiet_hours", "cost_cap"] as const) {
      expect(C.planFeatureBlock(r)).toBe(r);
    }
    expect([C.planFeatureRunners("inquiry_followup", null), C.planFeatureRunners("missed_call_textback", null),
      C.planFeatureRunners("appointment_reminder", "email"), C.planFeatureRunners("review_request", "sms"),
      C.planFeatureRunners("review_request", null)])
      .toEqual([["followup"], ["delivery_sms"], ["templated", "delivery_email"], ["templated", "delivery_sms"], ["templated"]]);
    chk(C.planFeatureSchema, [{ kind: "missed_call_textback", label: "x", state: "off", offReason: "disabled" }],
      [{ kind: "document_intake", label: "x", state: "included", offReason: null }]);
  });
});
