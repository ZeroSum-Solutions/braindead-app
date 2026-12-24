import { z } from "zod";
import { approvalRequesterSchema } from "./actors.js";
import {
  actionCommandSchema, actionOutSchema, actionResultSchema, idSchema, instantSchema,
  intRange, jsonValueSchema, nonnegInt, obj, pageQuerySchema, pageSchema, postgresText, targetCmd, targetSchema,
} from "./primitives.js";

/** M3b approval record (approvals.md A-1..A-17). */
export const approvalStatusSchema = z.enum(["pending", "approved", "rejected", "revoked"]);
export type ApprovalStatus = z.infer<typeof approvalStatusSchema>;
export const approvalStandingSchema = z.enum(["pending", "approved", "rejected", "revoked", "expired"]);
export type ApprovalStanding = z.infer<typeof approvalStandingSchema>;
export const APPROVAL_MAX_MINUTES = 43_200;
export const APPROVAL_DEFAULT_MINUTES = 10_080;
const expiresInMinutesSchema = intRange(1, APPROVAL_MAX_MINUTES);
const noteSchema = postgresText(1, 500);

export const proposedActionSchema = obj({
  actionType: actionCommandSchema.shape.actionType,
  target: obj({ type: targetSchema.shape.type, id: idSchema }),
  payload: jsonValueSchema,
});
export const requestApprovalInputSchema = obj({
  approvalId: idSchema, action: proposedActionSchema, summary: noteSchema, expiresInMinutes: expiresInMinutesSchema,
});
const approvalCmd = targetCmd("approval", "approvalId");
export const requestApprovalCommandSchema = approvalCmd("approval.request", requestApprovalInputSchema);
export const decideApprovalInputSchema = obj({ approvalId: idSchema, note: noteSchema.optional() });
export const approveApprovalCommandSchema = approvalCmd("approval.approve", decideApprovalInputSchema);
export const rejectApprovalCommandSchema = approvalCmd("approval.reject", decideApprovalInputSchema);
export const revokeApprovalCommandSchema = approvalCmd("approval.revoke", decideApprovalInputSchema);

/** A-16: resolved message send bound at proposal time. */
export const approvalSendSchema = obj({
  contactId: idSchema, channel: z.enum(["email", "sms"]),
  destination: z.string().nullable(), subject: z.string().nullable(), body: z.string(),
});
/** A-17: the customer an approval concerns: whom a send goes to, or the contact the action targets. */
export const approvalContactSchema = obj({ id: idSchema, displayName: z.string().nullable() });
export const approvalRecordSchema = obj({
  id: idSchema, tenantId: idSchema, actionType: z.string(), target: targetSchema, payload: jsonValueSchema,
  summary: z.string(), status: approvalStatusSchema, standing: approvalStandingSchema,
  requestedBy: idSchema, requestedAt: instantSchema, expiresAt: instantSchema,
  decidedBy: idSchema.nullable(), decidedAt: instantSchema.nullable(), decisionNote: z.string().nullable(),
  revokedBy: idSchema.nullable(), revokedAt: instantSchema.nullable(), revokeNote: z.string().nullable(),
  executedActionId: idSchema.nullable(), send: approvalSendSchema.nullable().default(null),
  // A-17: filled by the A-11 reads only. An action result is kept for good, so it carries null instead of names.
  contact: approvalContactSchema.nullable().default(null), requester: approvalRequesterSchema.nullable().default(null),
});
export type ApprovalRecord = z.infer<typeof approvalRecordSchema>;
export const approvalOutputSchema = actionOutSchema(approvalRecordSchema);
export const requestApprovalRequestSchema = obj({
  action: proposedActionSchema, summary: noteSchema, expiresInMinutes: expiresInMinutesSchema.default(APPROVAL_DEFAULT_MINUTES),
});
export const decideApprovalRequestSchema = obj({ note: noteSchema.optional() });
export const approveApprovalResponseSchema = obj({ approval: approvalOutputSchema, execution: actionResultSchema });
export type ApproveApprovalResponse = z.infer<typeof approveApprovalResponseSchema>;
/** A-11: `pending` lists only what can still be decided, so not an expired request; any other value is the stored status. */
export const listApprovalsQuerySchema = pageQuerySchema.extend({ status: approvalStatusSchema.optional() });
export type ListApprovalsQuery = z.infer<typeof listApprovalsQuerySchema>;
export const approvalPageSchema = pageSchema(approvalRecordSchema);
/** A-17: how many approvals the caller's `status=pending` list holds. */
export const approvalSummarySchema = obj({ pending: nonnegInt });
export type ApprovalSummary = z.infer<typeof approvalSummarySchema>;
export type ApprovalPage = z.infer<typeof approvalPageSchema>; export type ApprovalSend = z.infer<typeof approvalSendSchema>;
