import { z } from "zod";
import type { BusinessHours, BusinessPolicy, Weekday } from "./business.js";

// Listed locally so business.ts/index.ts load order never hits TDZ.
const WEEKDAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const satisfies readonly Weekday[];
/** BP-21: prompt placeholder for unset facts (never guess). */
export const NOT_KNOWN = "not known" as const;
export interface FactProvenance { readonly setBy: string | null; readonly setAt: string | null }
export type Fact<T> = ({ readonly status: "known"; readonly value: T } & FactProvenance) | { readonly status: "not_known" };
export interface CompanyFacts {
  readonly name: Fact<string>; readonly description: Fact<string>; readonly services: Fact<readonly string[]>;
  readonly timeZone: Fact<string>; readonly hours: Fact<BusinessHours>; readonly tone: Fact<string>;
  readonly policies: { readonly status: "known"; readonly value: readonly BusinessPolicy[] } | { readonly status: "not_known" };
}
const notKnown = z.literal(NOT_KNOWN);
const dayEntries = Object.fromEntries(WEEKDAYS.map((d) => [d, z.string()])) as Record<Weekday, z.ZodString>;
/** BP-21: prompt projection without member attribution. */
export const companyFactsPromptSchema = z.strictObject({
  name: z.string(), description: z.string().or(notKnown), services: z.array(z.string()).or(notKnown),
  timeZone: z.string().or(notKnown), hours: z.strictObject(dayEntries).or(notKnown),
  tone: z.string().or(notKnown), policies: z.array(z.strictObject({ title: z.string(), text: z.string() })).or(notKnown),
});
export type CompanyFactsPrompt = z.infer<typeof companyFactsPromptSchema>;
export const COMPANY_FACTS_RULE = [
  "The JSON object's \"company\" value holds the business's own facts as its owner set them.",
  `A fact that reads "${NOT_KNOWN}" is not known: do not guess it, and say the business will confirm it.`,
  "Follow the tone note when one is given. Never state an opening time, a policy or a service the facts do not give.",
].join(" ");
export function companyFactsForPrompt(facts: CompanyFacts): CompanyFactsPrompt {
  const map = <T, R>(f: Fact<T>, fn: (v: T) => R): R | typeof NOT_KNOWN => (f.status === "known" ? fn(f.value) : NOT_KNOWN);
  return {
    name: map(facts.name, (v) => v), description: map(facts.description, (v) => v),
    services: map(facts.services, (v) => [...v]), timeZone: map(facts.timeZone, (v) => v),
    hours: map(facts.hours, (h) => Object.fromEntries(
      WEEKDAYS.map((d) => [d, h[d] ? `${h[d].open}-${h[d].close}` : "closed"]),
    ) as Record<Weekday, string>),
    tone: map(facts.tone, (v) => v),
    policies: facts.policies.status === "known" ? facts.policies.value.map(({ title, text }) => ({ title, text })) : NOT_KNOWN,
  };
}
