import { z } from "zod";
import {
  actionOutSchema, idCmdSchema, idSchema, obj, postgresText, safeRevInt, storedInstantSchema, supportedInstantSchema,
  type ActionCommand, type ActionError, type ActionResult,
} from "./primitives.js";

/** F2 frozen CRM boundary. Parse and normalize commands before approving their binding. */
export const crmInstantSchema = storedInstantSchema;
const textSchema = postgresText(1, 200, "Invalid Postgres text");
export const contactEmailInputSchema = z.string().trim().max(254)
  .regex(/^[\x00-\x7F]+$/, "Expected ASCII email before case folding").toLowerCase().pipe(z.email());
export const normalizedContactEmailSchema = z.email().max(254)
  .refine((email) => email === email.trim().toLowerCase(), "Expected normalized email");
export const contactPhoneSchema = z.string().regex(/^\+[1-9]\d{1,14}$/, "Expected E.164 phone");
export const consentEvidenceSchema = obj({ status: z.enum(["granted", "denied"]), source: textSchema, recordedAt: supportedInstantSchema });
export const contactConsentSchema = obj({ email: consentEvidenceSchema.nullable(), sms: consentEvidenceSchema.nullable() });
export type ContactConsent = z.infer<typeof contactConsentSchema>;
export const storedConsentEvidenceSchema = consentEvidenceSchema.extend({ recordedAt: crmInstantSchema });
export const storedContactConsentSchema = obj({
  email: storedConsentEvidenceSchema.nullable(), sms: storedConsentEvidenceSchema.nullable(),
});
const hasIdentity = (v: { email: string | null; phone: string | null }) => v.email !== null || v.phone !== null;

export const createOrFindContactInputSchema = obj({
  contactId: idSchema, displayName: textSchema.nullable(), email: contactEmailInputSchema.nullable(),
  phone: contactPhoneSchema.nullable(), mode: z.enum(["interactive", "import"]), consent: contactConsentSchema,
}).refine(hasIdentity, "At least one identity is required");
export const createOrFindContactCommandSchema = idCmdSchema(
  "crm.contact.create-or-find", "contact", createOrFindContactInputSchema, "contactId");
export type CreateOrFindContactCommand = z.infer<typeof createOrFindContactCommandSchema>;
export const contactRecordSchema = obj({
  id: idSchema, tenantId: idSchema, displayName: textSchema.nullable(), email: normalizedContactEmailSchema.nullable(),
  phone: contactPhoneSchema.nullable(), consent: storedContactConsentSchema, createdAt: crmInstantSchema, updatedAt: crmInstantSchema,
}).refine(hasIdentity, "At least one identity is required");
export type ContactRecord = z.infer<typeof contactRecordSchema>;
export const createOrFindContactResultSchema = obj({ contact: contactRecordSchema, created: z.boolean() });
export const createOrFindContactOutputSchema = actionOutSchema(createOrFindContactResultSchema);
export type CreateOrFindContactOutput = z.infer<typeof createOrFindContactOutputSchema>;

export const createDealInputSchema = obj({
  dealId: idSchema, contactId: idSchema, pipelineId: idSchema, stageId: idSchema, title: textSchema,
});
export const createDealCommandSchema = idCmdSchema("crm.deal.create", "deal", createDealInputSchema, "dealId");
export type CreateDealCommand = z.infer<typeof createDealCommandSchema>;
export const dealRecordSchema = obj({
  id: idSchema, tenantId: idSchema, contactId: idSchema, pipelineId: idSchema, stageId: idSchema,
  title: textSchema, revision: safeRevInt(), createdAt: crmInstantSchema, updatedAt: crmInstantSchema,
});
export type DealRecord = z.infer<typeof dealRecordSchema>;
export const createDealOutputSchema = actionOutSchema(dealRecordSchema);
export type CreateDealOutput = z.infer<typeof createDealOutputSchema>;
export const moveDealStageInputSchema = obj({
  dealId: idSchema, pipelineId: idSchema, stageId: idSchema, expectedRevision: safeRevInt(Number.MAX_SAFE_INTEGER - 1),
});
export const moveDealStageCommandSchema = idCmdSchema("crm.deal.move-stage", "deal", moveDealStageInputSchema, "dealId");
export type MoveDealStageCommand = z.infer<typeof moveDealStageCommandSchema>;
export const moveDealStageOutputSchema = actionOutSchema(dealRecordSchema);
export type MoveDealStageOutput = z.infer<typeof moveDealStageOutputSchema>;
export const crmWriteErrorCodeSchema = z.enum([
  "ValidationFailed", "TenantDenied", "BindingMismatch", "IdempotencyConflict", "Conflict", "NotImplemented",
]);
export type CrmWriteErrorCode = z.infer<typeof crmWriteErrorCodeSchema>;
export type CreateOrFindContactError = ActionError<CrmWriteErrorCode>;
export type CreateDealError = ActionError<CrmWriteErrorCode>;
export type MoveDealStageError = ActionError<CrmWriteErrorCode>;
export interface CrmWriteContext { readonly dispatch: (command: ActionCommand) => Promise<ActionResult> }
export type CreateOrFindContact = (command: CreateOrFindContactCommand, ctx: CrmWriteContext) => Promise<CreateOrFindContactOutput>;
export type CreateDeal = (command: CreateDealCommand, ctx: CrmWriteContext) => Promise<CreateDealOutput>;
export type MoveDealStage = (command: MoveDealStageCommand, ctx: CrmWriteContext) => Promise<MoveDealStageOutput>;
export type ConsentEvidence = z.infer<typeof consentEvidenceSchema>; export type CreateDealInput = z.infer<typeof createDealInputSchema>;
export type CreateOrFindContactInput = z.infer<typeof createOrFindContactInputSchema>;
export type CreateOrFindContactResult = z.infer<typeof createOrFindContactResultSchema>;
export type MoveDealStageInput = z.infer<typeof moveDealStageInputSchema>;
