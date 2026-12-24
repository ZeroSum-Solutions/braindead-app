import { z } from "zod";
import { actionOutSchema, emptyObjectSchema, idSchema, instantSchema, nonnegInt, obj, tenantCmdSchema } from "./primitives.js";

/** Owner data export (data-export.md EX-1..EX-11). */
export const EXPORT_START_ACTION = "tenant.export";
export const EXPORT_TARGET = "tenant";
export const EXPORT_DAILY_LIMIT = 5;
export const EXPORT_TTL_MINUTES = 60;

/** EX-2: the only fields an export holds. A new database column is not exported until it is named here. */
export const EXPORT_COLUMNS = Object.freeze({
  contacts: ["id", "name", "email", "phone", "emailConsent", "emailConsentSource", "emailConsentAt",
    "smsConsent", "smsConsentSource", "smsConsentAt", "emailStopped", "smsStopped", "createdAt", "updatedAt"],
  deals: ["id", "contactId", "contactName", "title", "pipeline", "stage", "stageOutcome", "valueMinor", "currency",
    "leadSource", "wonAt", "createdAt", "updatedAt"],
  bookings: ["id", "resource", "timeZone", "startsAt", "endsAt", "status", "source", "outcome", "customerContactId",
    "customerName", "customerEmail", "customerPhone", "customerNotes", "cancelledAt", "cancelReason", "createdAt"],
  replies: ["id", "contactId", "contactName", "channel", "subject", "body", "status", "draftedBy", "approvedBy",
    "createdAt", "approvedAt", "discardedAt", "settledAt", "failureReason"],
  "company-facts": ["fact", "label", "value", "setBy", "setAt"],
  approvals: ["id", "actionType", "targetType", "targetId", "summary", "status", "requestedBy", "requestedAt", "expiresAt",
    "decidedBy", "decidedAt", "decisionNote", "revokedBy", "revokedAt", "revokeNote", "sendTo", "executedActionId"],
  actions: ["id", "createdAt", "actionType", "actor", "targetType", "targetId", "approvalId", "approvalStatus", "outcome"],
} as const);
export const exportFileSchema = z.enum(
  ["contacts", "deals", "bookings", "replies", "company-facts", "approvals", "actions"] satisfies (keyof typeof EXPORT_COLUMNS)[]);
export type ExportFile = z.infer<typeof exportFileSchema>;
export const EXPORT_FILES: readonly ExportFile[] = exportFileSchema.options;
export type ExportCell = string | number | null;
export type ExportRow<F extends ExportFile = ExportFile> = Readonly<Record<(typeof EXPORT_COLUMNS)[F][number], ExportCell>>;

export const startExportCommandSchema = tenantCmdSchema(EXPORT_START_ACTION, EXPORT_TARGET, emptyObjectSchema);
/** EX-4: instants and counts only; the dispatcher copies this result into the outbox. */
export const exportStartSchema = obj({
  startedAt: instantSchema, expiresAt: instantSchema, rows: z.record(exportFileSchema, nonnegInt),
});
export type ExportStart = z.infer<typeof exportStartSchema>;
export const exportStartOutputSchema = actionOutSchema(exportStartSchema);
/** Tolerant rolling-deploy reader: a client keeps working when a file or a field is added. */
export const exportStartReadSchema = z.object({
  startedAt: instantSchema, expiresAt: instantSchema, rows: z.record(z.string(), nonnegInt),
});
export type ExportStartRead = z.infer<typeof exportStartReadSchema>;

export const exportPageQuerySchema = obj({ after: idSchema.optional() });
/** Non-strict reader: a client keeps working when a file gains a column. */
export const exportPageSchema = z.object({
  file: exportFileSchema, items: z.array(z.record(z.string(), z.union([z.string(), z.number(), z.null()]))), nextAfter: idSchema.nullable(),
});
export type ExportPage = z.infer<typeof exportPageSchema>;
