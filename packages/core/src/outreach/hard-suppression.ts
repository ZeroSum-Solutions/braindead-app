import { trimEndChar } from "../common.js";
// Hard suppression for cold outreach (owner rule, 2026-11-07): never contact Broken English or Rise Movement.
const BRAND_TOKENS: readonly string[] = ["brokenenglish", "risemovement"];
export const HARD_SUPPRESSED_DOMAINS: readonly string[] = Object.freeze([
  "brokenenglishjewelry.com", "risemovement.studio", "rise-movement.com", "risemovement.com",
]);
export const HARD_SUPPRESSED_COMPANIES: readonly string[] = Object.freeze([
  "Broken English", "Broken English Jewelry", "Broken English Jewelry LLC", "Rise Movement", "Rise Movement Studio",
]);
export const HARD_SUPPRESSED_PEOPLE: readonly string[] = Object.freeze(["Jason Walsh", "Polina Schultz"]);
const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
const [COMPANIES, PEOPLE] = [HARD_SUPPRESSED_COMPANIES.map(squash), HARD_SUPPRESSED_PEOPLE.map(squash)];
const cleanHost = (h: string) => trimEndChar(h, ".").replace(/^www\./, "");

export function normaliseDomain(input: string): string {
  const raw = input.trim().toLowerCase();
  if (/^https?:\/\//.test(raw)) {
    try { return cleanHost(new URL(raw).hostname); } catch { /* loose parse below */ }
  }
  const at = raw.lastIndexOf("@");
  const host = (at >= 0 ? raw.slice(at + 1) : raw).replace(/^https?:\/\//, "");
  const cut = host.search(/[/?#:]/);
  return cleanHost(cut >= 0 ? host.slice(0, cut) : host);
}

export interface OutreachCandidate {
  readonly email?: string | null; readonly domain?: string | null; readonly website?: string | null;
  readonly company?: string | null; readonly name?: string | null;
}
export type SuppressionHit = "domain" | "company" | "person";
const hasToken = (flat: string) => BRAND_TOKENS.some((t) => flat.includes(t));
const domainHit = (h: string) =>
  h !== "" && (HARD_SUPPRESSED_DOMAINS.some((d) => h === d || h.endsWith(`.${d}`)) || hasToken(squash(h)));
const companyHit = (c: string) => { const f = squash(c); return f !== "" && (hasToken(f) || COMPANIES.includes(f)); };
const personHit = (name?: string | null, email?: string | null) => {
  if (name && PEOPLE.includes(squash(name))) return true;
  const at = email?.lastIndexOf("@") ?? -1;
  const raw = email && at > 0 ? email.slice(0, at) : "";
  const [local, base] = [squash(raw), squash(raw.split("+")[0] ?? "")]; // plus-tag alias: jason.walsh+x@
  return local !== "" && PEOPLE.some((p) => local === p || base === p);
};
export function hardSuppressionHit(c: OutreachCandidate): SuppressionHit | null {
  const hosts = [c.email, c.domain, c.website].filter((v): v is string => !!v?.trim()).map(normaliseDomain);
  return hosts.some(domainHit) ? "domain" : c.company && companyHit(c.company) ? "company"
    : personHit(c.name, c.email) ? "person" : null;
}
export const isHardSuppressed = (c: OutreachCandidate): boolean => hardSuppressionHit(c) !== null;
export function filterHardSuppressed<T extends OutreachCandidate>(
  list: readonly T[],
): { readonly kept: T[]; readonly removed: { readonly item: T; readonly reason: SuppressionHit }[] } {
  const kept: T[] = [];
  const removed: { item: T; reason: SuppressionHit }[] = [];
  for (const item of list) {
    const reason = hardSuppressionHit(item);
    if (reason) removed.push({ item, reason }); else kept.push(item);
  }
  return { kept, removed };
}
