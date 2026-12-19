// enrichment.md E-13: keep only the eight allowlisted fields, strictly bounded.
import { ENRICHMENT_FIELDS, type EnrichmentField } from "@zs/contracts";
import type { EnrichmentFields } from "./port.js";

const TEXT_MAX: Readonly<Record<EnrichmentField, number>> = {
  name: 200, domain: 200, industry: 200, description: 1000, employees: 0, founded: 0, location: 200, linkedin_url: 300,
};
const LINKEDIN_RE = /^https:\/\/([a-z0-9-]+\.)?linkedin\.com\/company\/[^\s]+$/i;

const clean = (value: unknown, max: number): string | null => {
  if (typeof value !== "string") return null;
  const text = value.replaceAll("\u0000", "").trim();
  return text.length >= 1 && text.length <= max ? text : null;
};

const boundedInt = (value: unknown, re: RegExp, min: number, max: number): string | null => {
  const n = typeof value === "string" && re.test(value) ? Number(value) : value;
  return typeof n === "number" && Number.isSafeInteger(n) && n >= min && n <= max ? String(n) : null;
};

function linkedinCompanyPath(text: string): boolean {
  try {
    const url = new URL(text);
    return url.protocol === "https:" && /^\/company\/[^/]+/.test(url.pathname) && !url.pathname.split("/").includes("..");
  } catch { return false; }
}

export function minimizeField(field: EnrichmentField, value: unknown, now: Date): string | null {
  if (field === "employees") return boundedInt(value, /^\d{1,9}$/, 0, 2_000_000_000);
  if (field === "founded") return boundedInt(value, /^\d{4}$/, 1000, now.getUTCFullYear());
  if (field === "linkedin_url") {
    const text = clean(value, TEXT_MAX.linkedin_url);
    return text !== null && LINKEDIN_RE.test(text) && linkedinCompanyPath(text) ? text : null;
  }
  return clean(value, TEXT_MAX[field]);
}

export function minimizeOutput(output: unknown, now: Date): EnrichmentFields {
  if (typeof output !== "object" || output === null || Array.isArray(output)) return {};
  const src = output as Record<string, unknown>;
  const kept: Partial<Record<EnrichmentField, string>> = {};
  for (const field of ENRICHMENT_FIELDS) {
    if (!Object.hasOwn(src, field)) continue;
    const value = minimizeField(field, src[field], now);
    if (value !== null) kept[field] = value;
  }
  return kept;
}
