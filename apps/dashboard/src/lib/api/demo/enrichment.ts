/** Demo company enrichment (enrichment.md E-4, E-6, E-14, E-17). */
import * as C from "@zs/contracts";
import { contactNotFound, proposalNotFound } from "../errors";
import type { EnrichmentDecision, WriteOptions } from "../types";
import { contactId } from "./seed";
import * as S from "./shared";

interface EnrichmentCtx extends Omit<S.DemoCtx, "parse"> {
  hasContact(id: string): boolean; contactName(id: string): string | null; contactDomain(id: string): string | null;
}
const FREE_MAIL = new Set([
  "gmail.com", "googlemail.com", "yahoo.com", "outlook.com", "hotmail.com", "icloud.com", "aol.com", "proton.me", "protonmail.com",
]);
const REFUSED_TLDS = new Set(["de", "fr", "nl", "es", "it", "ie", "uk", "se", "dk", "fi", "pl", "pt", "at", "be", "no", "eu"]);
const COLUMNS: Readonly<Record<C.EnrichmentField, keyof C.ContactProfileRecord>> = {
  name: "companyName", domain: "companyDomain", industry: "companyIndustry", description: "companyDescription",
  employees: "companyEmployees", founded: "companyFounded", location: "companyLocation", linkedin_url: "companyLinkedinUrl",
};
const NUMERIC = new Set<C.EnrichmentField>(["employees", "founded"]);
const reqId = (n: number) => S.seqUuid("7a9c1e3f-5b7d-4f9a-8b2c-", n);
const resId = (n: number) => S.seqUuid("6c8e0a2b-4d6f-4b8a-9c1e-", n);
export const proposalId = (n: number) => S.seqUuid("8d2f4b6a-1c3e-4a5b-9e7f-", n);
export const BRENNAN_ID = contactId(4), VANDERMEER_ID = contactId(10);
const LOOKUPS: [string, string, string, number, [C.EnrichmentField, string][]][] = [
  [VANDERMEER_ID, "vandermeer.example", "call_demo_vandermeer", 5,
    [["name", "Vandermeer & Co."], ["industry", "Fine art advisory"], ["founded", "2009"]]],
  [BRENNAN_ID, "brennan-studio.example", "call_demo_brennan", 3, [
    ["name", "Brennan Studio"], ["industry", "Architecture and interior design"], ["employees", "12"],
    ["location", "Brooklyn, NY, US"], ["linkedin_url", "https://www.linkedin.com/company/brennan-studio"],
  ]],
];
const emptyProfile = (cid: string, updatedAt: string): C.ContactProfileRecord => ({
  contactId: cid, companyName: null, companyDomain: null, companyIndustry: null, companyDescription: null,
  companyEmployees: null, companyFounded: null, companyLocation: null, companyLinkedinUrl: null, country: null,
  doNotEnrichAt: null, doNotEnrichReason: null, outsideEuUkAttestedAt: null, revision: 1, updatedAt,
});
type ProposalRow = {
  approvalId: string; result: C.EnrichmentResultRecord; requestedAt: string; status: "pending" | "approved" | "rejected";
};

export function createDemoEnrichment(ctx: EnrichmentCtx) {
  const start = ctx.now(), requests = new Map<string, C.EnrichmentRequestRecord[]>();
  const profiles = new Map<string, C.ContactProfileRecord>([[VANDERMEER_ID, {
    ...emptyProfile(VANDERMEER_ID, S.isoAt(start, -21 * S.DAY_MS)), companyName: "Vandermeer Gallery", companyIndustry: "Art dealer",
  }]]);
  const proposals: ProposalRow[] = [];
  let serial = 0;
  LOOKUPS.forEach(([cid, domain, callId, hoursAgo, fields], idx) => {
    const fetchedAt = S.isoAt(start, -hoursAgo * S.HOUR_MS);
    const req: C.EnrichmentRequestRecord = {
      id: reqId(idx + 1), contactId: cid, op: "company.enrich", status: "succeeded", reason: null,
      domain, priceCents: 5, createdAt: S.isoAt(start, -hoursAgo * S.HOUR_MS - S.MIN_MS), updatedAt: fetchedAt,
    };
    requests.set(cid, [req]);
    for (const [field, value] of fields) {
      const pid = proposalId(++serial);
      proposals.push({
        approvalId: pid, requestedAt: S.isoAt(start, -hoursAgo * S.HOUR_MS + S.MIN_MS), status: "pending",
        result: { id: resId(serial), requestId: req.id, contactId: cid, field, value, provider: "treg", callId,
          fetchedAt, expiresAt: S.isoAt(Date.parse(fetchedAt), 30 * S.DAY_MS), approvalId: pid },
      });
    }
  });
  const live = (p: ProposalRow) => p.result.expiresAt > ctx.now().toISOString();
  const apply = (p: ProposalRow) => {
    const { contactId: id, field, value } = p.result, updatedAt = ctx.now().toISOString(), before = profiles.get(id);
    const profile = before ? { ...before, revision: before.revision + 1, updatedAt } : emptyProfile(id, updatedAt);
    profiles.set(id, { ...profile, [COLUMNS[field]]: NUMERIC.has(field) ? Number(value) : value });
  };
  return {
    async getContactEnrichment(cid: string) {
      await ctx.wait(); if (!ctx.hasContact(cid)) throw contactNotFound();
      return S.clone<C.ContactEnrichment>({
        profile: profiles.get(cid) ?? null, requests: requests.get(cid) ?? [],
        results: proposals.filter((p) => p.result.contactId === cid && live(p)).map((p) => p.result),
      });
    },
    async requestEnrichment(cid: string, opts: WriteOptions) {
      await S.ensureOwner(ctx);
      return ctx.idempotent("enrichment.request", { contactId: cid }, opts, () => {
        if (!ctx.hasContact(cid)) throw S.forbidden();
        const domain = ctx.contactDomain(cid);
        if (domain === null || FREE_MAIL.has(domain)) throw S.conflict("enrichment_no_company_domain");
        if (REFUSED_TLDS.has(domain.split(".").at(-1) ?? "")) throw S.conflict("enrichment_region_blocked");
        const stamp = ctx.now().toISOString();
        const record: C.EnrichmentRequestRecord = {
          id: ctx.newId(), contactId: cid, op: "company.enrich", status: "no_match", reason: null,
          domain, priceCents: 5, createdAt: stamp, updatedAt: stamp,
        };
        requests.set(cid, [record, ...(requests.get(cid) ?? [])]);
        return record;
      });
    },
    async listEnrichmentProposals() {
      await ctx.wait();
      const items: C.EnrichmentProposal[] = proposals
        .filter((p) => p.status === "pending" && live(p) && ctx.hasContact(p.result.contactId))
        .map((p) => {
          const cur = profiles.get(p.result.contactId)?.[COLUMNS[p.result.field]];
          return {
            approvalId: p.approvalId, status: "pending" as const, contactId: p.result.contactId,
            contactName: ctx.contactName(p.result.contactId), resultId: p.result.id, field: p.result.field,
            currentValue: cur == null ? null : String(cur), proposedValue: p.result.value,
            provider: p.result.provider, callId: p.result.callId, fetchedAt: p.result.fetchedAt,
            requestedAt: p.requestedAt, expiresAt: p.result.expiresAt,
          };
        })
        .sort((a, b) => a.requestedAt.localeCompare(b.requestedAt)
          || (a.contactName ?? "").localeCompare(b.contactName ?? "") || a.contactId.localeCompare(b.contactId)
          || a.field.localeCompare(b.field));
      return S.clone(items);
    },
    async decideEnrichmentProposal(approvalId: string, decision: EnrichmentDecision, opts: WriteOptions) {
      await S.ensureOwner(ctx);
      if (!C.uuidSchema.safeParse(approvalId).success) { await ctx.wait(); throw proposalNotFound(); }
      await ctx.idempotent(`enrichment.proposal.${decision}`, { approvalId }, opts, () => {
        const proposal = proposals.find((p) => p.approvalId === approvalId);
        if (!proposal) throw S.forbidden();
        if (proposal.status !== "pending") throw S.conflict("approval_not_pending");
        if (!live(proposal)) throw S.conflict("approval_expired");
        if (decision === "approve") apply(proposal);
        proposal.status = decision === "approve" ? "approved" : "rejected";
      });
    },
  };
}
