// One model budget per company (agents.md G-22): the amount of every plan standing.
import { describe, expect, it } from "vitest";
import { COMPANY_DAILY_BUDGET_CENTS, type HubPlan } from "@zs/contracts";
import { companyBudgetMicros } from "../../src/index.js";

const now = new Date("2026-12-24T09:00:00.000Z"), past = new Date(now.getTime() - 1), later = new Date(now.getTime() + 1);
const row = { plan: null, status: "none", free_tier: false, extra_connections: 0, read_only_after: null,
  granted_plan: null, granted_until: null, tester_code_id: null } as const;
const paid = (plan: HubPlan) => ({ ...row, plan, status: "active" as const });
const usd = (cents: number) => cents * 10_000;

describe("company budget amounts (G-22)", () => {
  it.each([
    ["comped, no plan row", undefined, usd(300)], ["comped with a row", row, usd(300)],
    ["free", { ...row, free_tier: true }, usd(5)],
    ["Solo", paid("solo"), usd(100)], ["Studio", paid("studio"), usd(100)], ["Pro", paid("pro"), usd(300)],
    ["Solo on trial", { ...paid("solo"), status: "trialing" as const }, usd(100)],
    ["Pro in its grace days", { ...paid("pro"), status: "past_due" as const, read_only_after: later }, usd(300)],
    ["lapsed paid plan", { ...paid("pro"), status: "canceled" as const, read_only_after: now }, 0],
    ["comped but read-only", { ...row, read_only_after: past }, 0],
    ["free after its paid plan lapsed", { ...paid("pro"), free_tier: true, read_only_after: past }, usd(5)],
    ["self-signed-up, then paid Pro", { ...paid("pro"), free_tier: true }, usd(300)],
    ["self-signed-up with an active Pro grant", { ...row, free_tier: true, granted_plan: "pro" as const, granted_until: later }, usd(300)],
    ["held Solo, not self-signed-up, first payment open", { ...paid("solo"), status: "incomplete" as const }, usd(100)],
    ["free with a first payment still open", { ...paid("pro"), free_tier: true, status: "incomplete" as const }, usd(5)],
    ["granted Solo over a paid Pro", { ...paid("pro"), granted_plan: "solo" as const }, usd(100)],
    ["granted Pro over a lapsed plan", { ...paid("solo"), read_only_after: past, granted_plan: "pro" as const, granted_until: later }, usd(300)],
    ["free after its grant ended this instant", { ...row, free_tier: true, granted_plan: "pro" as const, granted_until: now }, usd(5)],
    ["comped after its grant ended", { ...row, granted_plan: "solo" as const, granted_until: past }, usd(300)],
  ])("%s", (_name, r, micros) => expect(companyBudgetMicros(r, now)).toBe(micros));

  it("has a finite amount for every standing, so no company is without a ceiling", () => {
    for (const cents of Object.values(COMPANY_DAILY_BUDGET_CENTS)) expect(Number.isInteger(cents) && cents > 0).toBe(true);
  });
});
