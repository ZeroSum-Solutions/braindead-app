// enrichment.md E-4, E-6, E-7, E-10, E-14, E-17: domain helpers, row loaders, mappers, and eligibility rules.
import {
  ENRICHMENT_ERROR_CODES, type ContactProfileRecord, type EnrichmentErrorCode, type EnrichmentField,
  type EnrichmentRequestRecord, type EnrichmentResultRecord, type EnrichmentStatus,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { qFirst, qHit } from "../common.js";
import { usableEmail } from "../delivery/policy.js";
import { domainInRefusedRegion, regionVerdict } from "./region.js";

export const CONSUMER_MAIL_DOMAINS: ReadonlySet<string> = new Set((
  "gmail.com googlemail.com outlook.com hotmail.com live.com msn.com yahoo.com ymail.com rocketmail.com aol.com icloud.com me.com " +
  "mac.com proton.me protonmail.com pm.me gmx.com gmx.net mail.com zoho.com fastmail.com hey.com comcast.net verizon.net att.net " +
  "sbcglobal.net bellsouth.net cox.net charter.net earthlink.net juno.com yahoo.co.uk hotmail.co.uk outlook.co.uk live.co.uk " +
  "yandex.com mail.ru qq.com 163.com"
).split(" "));
const DOMAIN_RE = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/;
export function normalizeDomain(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const d = raw.trim().toLowerCase().replace(/^www\./, "");
  return d.length >= 3 && d.length <= 253 && DOMAIN_RE.test(d) && !d.includes("..") && d.includes(".") ? d : null;
}
export function emailDomain(email: string | null): string | null {
  const usable = usableEmail(email), at = usable?.lastIndexOf("@") ?? -1;
  return usable && at > 0 ? normalizeDomain(usable.slice(at + 1)) : null;
}
export function companyDomain(profileDomain: string | null, email: string | null): string | null {
  const candidate = normalizeDomain(profileDomain) ?? emailDomain(email);
  return candidate && !CONSUMER_MAIL_DOMAINS.has(candidate) ? candidate : null;
}
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

export interface ProfileRow {
  contact_id: string; company_name: string | null; company_domain: string | null; company_industry: string | null;
  company_description: string | null; company_employees: number | null; company_founded: number | null;
  company_location: string | null; company_linkedin_url: string | null; country: string | null;
  do_not_enrich_at: Date | null; do_not_enrich_reason: string | null;
  outside_eu_uk_attested_by: string | null; outside_eu_uk_attested_at: Date | null; revision: number; updated_at: Date;
}
export const PROFILE_COLUMNS = `contact_id, company_name, company_domain, company_industry, company_description,
  company_employees, company_founded, company_location, company_linkedin_url, country, do_not_enrich_at,
  do_not_enrich_reason, outside_eu_uk_attested_by, outside_eu_uk_attested_at, revision, updated_at`;
export const loadProfile = async (tx: Transaction, tenantId: string, contactId: string, lock = false) =>
  (await qFirst<ProfileRow>(tx,
    `SELECT ${PROFILE_COLUMNS} FROM crm_contact_profile WHERE tenant_id=$1 AND contact_id=$2${lock ? " FOR UPDATE" : ""}`,
    [tenantId, contactId])) ?? null;
export const profileRecord = (r: ProfileRow): ContactProfileRecord => ({
  contactId: r.contact_id, companyName: r.company_name, companyDomain: r.company_domain,
  companyIndustry: r.company_industry, companyDescription: r.company_description,
  companyEmployees: r.company_employees, companyFounded: r.company_founded,
  companyLocation: r.company_location, companyLinkedinUrl: r.company_linkedin_url,
  country: r.country, doNotEnrichAt: iso(r.do_not_enrich_at), doNotEnrichReason: r.do_not_enrich_reason,
  outsideEuUkAttestedAt: iso(r.outside_eu_uk_attested_at), revision: r.revision, updatedAt: r.updated_at.toISOString(),
});
export interface RequestRow {
  id: string; contact_id: string; op: "company.enrich"; status: EnrichmentStatus;
  final_reason: string | null; last_error: string | null; domain: string; price_cents: number; created_at: Date; updated_at: Date;
}
export const REQUEST_COLUMNS = "id, contact_id, op, status, final_reason, last_error, domain, price_cents, created_at, updated_at";
export const loadRequest = async (tx: Transaction, tenantId: string, id: string) =>
  (await qFirst<RequestRow>(tx, `SELECT ${REQUEST_COLUMNS} FROM enrichment_requests WHERE tenant_id=$1 AND id=$2`, [tenantId, id])) ?? null;
const TENANT_REASONS: ReadonlySet<string> = new Set([...ENRICHMENT_ERROR_CODES, "no_match", "rejected"]);
/** E-17: tenants see only allowlisted reason codes, never provider text. */
export const requestRecord = (r: RequestRow): EnrichmentRequestRecord => ({
  id: r.id, contactId: r.contact_id, op: r.op, status: r.status,
  reason: r.final_reason === null ? null : TENANT_REASONS.has(r.final_reason) ? r.final_reason : "enrichment_unavailable",
  domain: r.domain, priceCents: r.price_cents, createdAt: r.created_at.toISOString(), updatedAt: r.updated_at.toISOString(),
});
export interface ResultRow {
  id: string; request_id: string; contact_id: string; field: EnrichmentField; value: string;
  provider: string; treg_call_id: string; approval_id: string | null; fetched_at: Date; expires_at: Date;
}
export const RESULT_COLUMNS = "id, request_id, contact_id, field, value, provider, treg_call_id, approval_id, fetched_at, expires_at";
export const resultRecord = (r: ResultRow): EnrichmentResultRecord => ({
  id: r.id, requestId: r.request_id, contactId: r.contact_id, field: r.field, value: r.value,
  provider: r.provider, callId: r.treg_call_id, fetchedAt: r.fetched_at.toISOString(),
  expiresAt: r.expires_at.toISOString(), approvalId: r.approval_id,
});
export const FIELD_COLUMNS: Readonly<Record<EnrichmentField, { column: string; integer: boolean }>> = Object.freeze(Object.fromEntries(
  ["name", "domain", "industry", "description", "employees:1", "founded:1", "location", "linkedin_url"].map((spec) => {
    const [f, int] = spec.split(":");
    return [f!, { column: `company_${f}`, integer: Boolean(int) }];
  }),
) as Record<EnrichmentField, { column: string; integer: boolean }>);
export type Refusal = { readonly code: EnrichmentErrorCode };
export type Verdict = Refusal | { readonly code: null; readonly domain: string };
export const enrichmentLock = (tx: Transaction, key: string) =>
  tx.query("SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 0))", [key]);
/** Serialises a block with an apply on the same contact, even before a profile row exists. */
export const lockContactEnrichment = (tx: Transaction, tenantId: string, contactId: string) =>
  enrichmentLock(tx, `enrichment-contact:${tenantId}:${contactId}`);
export const utcDayStart = (at: Date) => new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()));

/** E-6: do_not_enrich_at flag or any suppression on the contact's email or phone. */
export async function enrichmentBlockedNow(
  tx: Transaction, tenantId: string, contactId: string, profile?: ProfileRow | null,
  contactRow?: { normalized_email: string | null; e164_phone: string | null },
): Promise<boolean> {
  const loaded = profile === undefined ? await loadProfile(tx, tenantId, contactId) : profile;
  if (loaded?.do_not_enrich_at) return true;
  const contact = contactRow ?? await qFirst<{ normalized_email: string | null; e164_phone: string | null }>(tx,
    "SELECT normalized_email, e164_phone FROM crm_contacts WHERE tenant_id=$1 AND id=$2", [tenantId, contactId]);
  if (!contact || (!contact.normalized_email && !contact.e164_phone)) return false;
  return qHit(tx,
    `SELECT 1 FROM suppressions WHERE tenant_id=$1
      AND (($2::text IS NOT NULL AND channel='email'::crm_consent_channel AND address=$2)
        OR ($3::text IS NOT NULL AND channel='sms'::crm_consent_channel AND address=$3)) LIMIT 1`,
    [tenantId, contact.normalized_email, contact.e164_phone]);
}
/** `sentDomain` freezes the domain sent by a stored request; moving it into a refused region still blocks. */
export async function enrichmentVerdict(
  tx: Transaction, input: { readonly tenantId: string; readonly contactId: string; readonly sentDomain?: string },
): Promise<Verdict | "no_contact"> {
  const contact = await qFirst<{ normalized_email: string | null; e164_phone: string | null }>(tx,
    "SELECT normalized_email, e164_phone FROM crm_contacts WHERE tenant_id=$1 AND id=$2", [input.tenantId, input.contactId]);
  if (!contact) return "no_contact";
  const profile = await loadProfile(tx, input.tenantId, input.contactId);
  const current = companyDomain(profile?.company_domain ?? null, contact.normalized_email), domain = input.sentDomain ?? current;
  if (!domain) return { code: "enrichment_no_company_domain" };
  if (await enrichmentBlockedNow(tx, input.tenantId, input.contactId, profile, contact)) return { code: "enrichment_blocked" };
  if (current && current !== domain && domainInRefusedRegion(current)) return { code: "enrichment_region_blocked" };
  const region = regionVerdict({ phone: contact.e164_phone, country: profile?.country ?? null, companyDomain: domain,
    emailDomain: emailDomain(contact.normalized_email), attested: profile?.outside_eu_uk_attested_at != null });
  return region === "blocked" ? { code: "enrichment_region_blocked" }
    : region === "unknown" ? { code: "enrichment_region_unknown" } : { code: null, domain };
}
