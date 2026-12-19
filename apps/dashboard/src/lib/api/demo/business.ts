/** Demo business profile (business-profile.md BP-5..BP-7, BP-11, BP-19). */
import * as C from "@zs/contracts";
import type { BusinessApi } from "../types";
import * as S from "./shared";

export interface DemoBusinessControls { editBusinessElsewhere(changes?: C.BusinessProfileChanges): C.BusinessProfile }
export type DemoBusinessContext = Omit<S.DemoCtx, "newId">;
export interface DemoBusinessInternals { profileTimeZone(): string | null; confirmTimeZone(zone: string): void }
const SCALAR_KEYS = [
  "displayName", "legalName", "phoneE164", "timeZone", "currency", "postalAddress", "description", "services", "hours", "tone",
] as const;

export function createDemoBusiness(ctx: DemoBusinessContext): BusinessApi & DemoBusinessControls & DemoBusinessInternals {
  let profile: C.BusinessProfile = {
    displayName: S.DEMO_BUSINESS, legalName: null, phoneE164: null, timeZone: null, currency: "USD",
    postalAddress: null, description: null, services: [], hours: null, tone: null, policies: [], factMarks: {},
    revision: 1, updatedAt: ctx.now().toISOString(),
  };
  const content = (fact: (typeof C.MARKED_FACTS)[number], from: C.BusinessProfile) =>
    fact === "policies" ? from.policies.map(({ title, text }) => ({ title, text })) : from[fact];
  function apply(changes: C.BusinessProfileChanges, marked = true): void {
    const next: C.BusinessProfile = { ...profile, revision: profile.revision + 1, updatedAt: ctx.now().toISOString() };
    const mark: C.FactMark = { setBy: ctx.actor().userId, setAt: next.updatedAt, revision: next.revision };
    for (const k of SCALAR_KEYS) if (changes[k] !== undefined) (next as Record<string, unknown>)[k] = changes[k];
    if (changes.policies !== undefined) {
      next.policies = changes.policies.map((p) =>
        profile.policies.find((o) => o.title === p.title && o.text === p.text) ?? { ...p, ...mark });
    }
    const marks = { ...profile.factMarks };
    for (const fact of C.MARKED_FACTS) {
      if (JSON.stringify(content(fact, next)) === JSON.stringify(content(fact, profile))) continue;
      if (marked) marks[fact] = mark; else delete marks[fact];
    }
    next.factMarks = marks; profile = next;
  }
  return {
    getBusiness: async () => { await ctx.wait(); return S.clone(profile); },
    async updateBusiness(input, opts) {
      await S.ensureOwner(ctx);
      return ctx.idempotent("business.profile.update", input, opts, () => {
        const req = ctx.parse(C.updateBusinessProfileRequestSchema, input);
        S.checkRevision(profile.revision, req.expectedRevision);
        apply(req.changes);
        return S.clone(profile);
      });
    },
    profileTimeZone: () => profile.timeZone,
    confirmTimeZone(zone) { apply({ timeZone: zone }, false); },
    editBusinessElsewhere(changes = { legalName: `${profile.displayName} Ltd` }) { apply(changes); return S.clone(profile); },
  };
}
