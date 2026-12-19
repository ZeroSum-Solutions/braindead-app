import { z } from "zod";
import {
  actionOutSchema, idCmdSchema, idSchema, instantSchema, int, listResponseSchema, obj, posInt, trimmedPgText,
} from "./primitives.js";

/** Company enrichment with Treg (enrichment.md E-1..E-18). */
export const enrichmentOpSchema = z.literal("company.enrich");
export const ENRICHMENT_ERROR_CODES = Object.freeze([
  "enrichment_unavailable", "enrichment_no_company_domain", "enrichment_blocked", "enrichment_region_blocked",
  "enrichment_region_unknown", "insufficient_funds", "enrichment_daily_cap", "enrichment_result_expired",
] as const);
export type EnrichmentErrorCode = (typeof ENRICHMENT_ERROR_CODES)[number];
export const ENRICHMENT_FIELDS = Object.freeze([
  "name", "domain", "industry", "description", "employees", "founded", "location", "linkedin_url",
] as const);
export const enrichmentFieldSchema = z.enum(ENRICHMENT_FIELDS);
export type EnrichmentField = z.infer<typeof enrichmentFieldSchema>;
export const ENRICHMENT_STATUSES = Object.freeze([
  "pending", "leased", "uncertain", "succeeded", "no_match", "rejected", "failed", "blocked",
  "insufficient_funds", "daily_cap", "answer_lost", "region_blocked_after_call", "dead",
] as const);
export const enrichmentStatusSchema = z.enum(ENRICHMENT_STATUSES);
export type EnrichmentStatus = z.infer<typeof enrichmentStatusSchema>;
export const ENRICHMENT_REQUEST_TARGET = "enrichment_request";
export const ENRICHMENT_PROPOSALS_LIMIT = 200;

export const enrichmentRequestRecordSchema = obj({
  id: idSchema, contactId: idSchema, op: enrichmentOpSchema, status: enrichmentStatusSchema,
  reason: z.string().nullable(), domain: z.string(), priceCents: posInt, createdAt: instantSchema, updatedAt: instantSchema,
});
export type EnrichmentRequestRecord = z.infer<typeof enrichmentRequestRecordSchema>;
export const enrichmentResultRecordSchema = obj({
  id: idSchema, requestId: idSchema, contactId: idSchema, field: enrichmentFieldSchema, value: z.string(),
  provider: z.string(), callId: z.string(), fetchedAt: instantSchema, expiresAt: instantSchema, approvalId: idSchema.nullable(),
});
export type EnrichmentResultRecord = z.infer<typeof enrichmentResultRecordSchema>;
export const contactProfileRecordSchema = obj({
  contactId: idSchema, companyName: z.string().nullable(), companyDomain: z.string().nullable(),
  companyIndustry: z.string().nullable(), companyDescription: z.string().nullable(),
  companyEmployees: int.nullable(), companyFounded: int.nullable(), companyLocation: z.string().nullable(),
  companyLinkedinUrl: z.string().nullable(), country: z.string().nullable(),
  doNotEnrichAt: instantSchema.nullable(), doNotEnrichReason: z.string().nullable(),
  outsideEuUkAttestedAt: instantSchema.nullable(), revision: posInt, updatedAt: instantSchema,
});
export type ContactProfileRecord = z.infer<typeof contactProfileRecordSchema>;
export const contactEnrichmentSchema = obj({
  profile: contactProfileRecordSchema.nullable(),
  requests: z.array(enrichmentRequestRecordSchema), results: z.array(enrichmentResultRecordSchema),
});
export type ContactEnrichment = z.infer<typeof contactEnrichmentSchema>;
export const enrichmentProposalSchema = obj({
  approvalId: idSchema, status: z.enum(["pending", "approved"]), contactId: idSchema, contactName: z.string().nullable(),
  resultId: idSchema, field: enrichmentFieldSchema, currentValue: z.string().nullable(), proposedValue: z.string(),
  provider: z.string(), callId: z.string(), fetchedAt: instantSchema, requestedAt: instantSchema, expiresAt: instantSchema,
});
export type EnrichmentProposal = z.infer<typeof enrichmentProposalSchema>;
export const enrichmentProposalListSchema = listResponseSchema(enrichmentProposalSchema);
export type EnrichmentProposalList = z.infer<typeof enrichmentProposalListSchema>;
export const createEnrichmentRequestSchema = obj({ op: enrichmentOpSchema, contactId: idSchema });
export const enrichmentReasonSchema = trimmedPgText(1, 200);
export const enrichmentRequestInputSchema = obj({ requestId: idSchema, op: enrichmentOpSchema, contactId: idSchema });
export const enrichmentRequestCommandSchema = idCmdSchema(
  "enrichment.request", ENRICHMENT_REQUEST_TARGET, enrichmentRequestInputSchema, "requestId");
export const enrichmentRequestOutputSchema = actionOutSchema(enrichmentRequestRecordSchema);
const contactCmd = <A extends string, P extends z.ZodType & z.ZodObject<{ contactId: z.ZodType }>>(a: A, p: P) =>
  idCmdSchema(a, "contact", p, "contactId");
export const blockEnrichmentCommandSchema = contactCmd(
  "contact.enrichment.block", obj({ contactId: idSchema, reason: enrichmentReasonSchema }),
);
export const unblockEnrichmentCommandSchema = contactCmd("contact.enrichment.unblock", obj({ contactId: idSchema }));
export const attestRegionCommandSchema = contactCmd("contact.region.attest", obj({ contactId: idSchema }));
export const applyProfileCommandSchema = contactCmd("contact.profile.apply", obj({ contactId: idSchema, resultId: idSchema }));
export const profileOutputSchema = actionOutSchema(contactProfileRecordSchema);
export const blockEnrichmentRequestSchema = obj({ reason: enrichmentReasonSchema });
export type EnrichmentOp = z.infer<typeof enrichmentOpSchema>;
export type EnrichmentRequestOutput = z.infer<typeof enrichmentRequestOutputSchema>;
