// Demo plan feature switches (plans.md PL-26, agents.md G-15).
import { describe, expect, it } from "vitest";
import { type DemoWithClock, makeDemo, mkKeys } from "./fixture-kit";

const [NOW, REM, key] = [new Date("2026-10-21T19:00:00.000Z"), "appointment_reminder" as const, mkKeys("plan")];
const states = async (api: DemoWithClock) =>
  Object.fromEntries((await api.getBillingPlan()).features!.map((f) => [f.kind, f.offReason ?? f.state]));
const setRem = async (api: DemoWithClock, over: Record<string, unknown>) => {
  const s = await api.getAgentKindStatus(REM);
  return api.updateAgentKindSettings(REM, { ...s.settings, ...over, expectedRevision: s.revision }, key());
};
const WORDING = {
  channel: "email" as const, subject: "See you soon at {business_name}",
  body: "Hi {customer_first_name}, your appointment is {booking_start_local}. Change it at {booking_link}.", timingHours: 24,
};

describe("demo plan features", () => {
  it("tracks disabled -> not_approved -> included -> not_approved, kill, quiet hours, and zero budget (G-15)", async () => {
    const api = makeDemo(NOW);
    expect((await api.getBillingPlan()).features!.some((f) => f.kind === "missed_call_textback")).toBe(false);
    expect(await states(api)).toEqual({ [REM]: "disabled", review_request: "disabled", inquiry_followup: "included" });
    await setRem(api, { enabled: true });
    expect(await states(api)).toMatchObject({ [REM]: "not_approved" });
    const rev1 = await api.createTemplateRevision(REM, { expectedRevision: 0, ...WORDING }, key());
    expect(await states(api)).toMatchObject({ [REM]: "not_approved" });
    await api.approveTemplate(REM, { revision: 1, contentDigest: rev1.revisions[0]!.contentDigest }, key());
    expect(await states(api)).toMatchObject({ [REM]: "included", review_request: "disabled" });
    await api.createTemplateRevision(REM, {
      expectedRevision: 1, ...WORDING, body: "Hi {customer_first_name}, see you {booking_start_local}: {booking_link}", timingHours: 6,
    }, key());
    expect(await states(api)).toMatchObject({ [REM]: "not_approved" });

    const fu = await api.getFollowUpStatus();
    await api.updateFollowUpSettings({ ...fu.settings, enabled: true, expectedRevision: fu.revision }, key());
    expect(await states(api)).toMatchObject({ inquiry_followup: "included" });
    api.setGlobalAgentKill(true);
    expect(Object.values(await states(api)).every((s) => s === "paused")).toBe(true);
    api.setGlobalAgentKill(false);
    const rev2 = await api.getTemplate(REM);
    await api.approveTemplate(REM, { revision: 2, contentDigest: rev2.revisions[0]!.contentDigest }, key());
    await setRem(api, { maxCostMicrosPerDay: 0 });
    expect(await states(api)).toMatchObject({ inquiry_followup: "included", [REM]: "included" });
    expect((await api.startKindRun(REM, key())).stopReason).toBeNull();

    const budget = makeDemo(NOW), bs = await budget.getFollowUpStatus(), offers = async () => Object.fromEntries((await budget.getBillingPlan()).catalog.map((e) =>
      [e.plan, e.features!.find((f) => f.kind === "inquiry_followup")?.offReason ?? null]));
    budget.setOtherAgentSpend(1_000_000);
    expect([await states(budget), await offers()]).toMatchObject([{ inquiry_followup: "no_budget" }, { studio: "no_budget", pro: null }]);
    await budget.updateFollowUpSettings({ ...bs.settings, enabled: true, maxDraftsPerDay: 1, expectedRevision: bs.revision }, key());
    budget.setOtherAgentSpend(0); await budget.startFollowUpRun(key()); budget.setOtherAgentSpend(1_000_000);
    expect((await budget.getFollowUpStatus()).blockedBy).toBe("daily_cap");
    expect([await states(budget), await offers()]).toMatchObject([{ inquiry_followup: "no_budget" }, { studio: "no_budget", pro: null }]);

    const night = makeDemo(new Date("2026-10-21T07:00:00.000Z")); // 03:00 NY
    const ns = await night.getFollowUpStatus();
    await night.updateFollowUpSettings({ ...ns.settings, enabled: true, expectedRevision: ns.revision }, key());
    expect(await states(night)).toMatchObject({ inquiry_followup: "quiet_hours" });
  });
});
