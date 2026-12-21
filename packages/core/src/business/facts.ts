// BP-19, BP-21: sole company-facts read for agent prompts (guarded by test/company-facts.test.ts).
import type { CompanyFacts, Fact, FactMark } from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { getBusinessProfile } from "./handlers.js";

const notKnown = { status: "not_known" } as const;
const known = <T>(value: T, mark?: FactMark): Fact<T> =>
  ({ status: "known", value, setBy: mark?.setBy ?? null, setAt: mark?.setAt ?? null });
const opt = <T>(value: T | null, mark?: FactMark): Fact<T> => (value === null ? notKnown : known(value, mark));

export async function readCompanyFacts(tx: Transaction, tenantId: string): Promise<CompanyFacts> {
  const { displayName, description, services, timeZone, hours, tone, policies, factMarks: m } = await getBusinessProfile(tx, tenantId);
  return {
    name: known(displayName, m.displayName),
    description: opt(description, m.description),
    services: services.length === 0 ? notKnown : known(services, m.services),
    timeZone: opt(timeZone, m.timeZone),
    hours: opt(hours, m.hours),
    tone: opt(tone, m.tone),
    policies: policies.length === 0 ? notKnown : { status: "known", value: policies },
  };
}
