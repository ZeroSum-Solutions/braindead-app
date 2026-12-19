import { z } from "zod";
import {
  actionCommandSchema, actionOutSchema, actionResultSchema, idCmdSchema, idSchema, instantSchema,
  intRange, jsonValueSchema, obj, pageQuerySchema, pageSchema, postgresText, targetSchema,
} from "./primitives.js";

/** M3b approval record (approvals.md A-1..A-16). */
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
export const requestApprovalCommandSchema = idCmdSchema("approval.request", "approval", requestApprovalInputSchema, "approvalId");
export const decideApprovalInputSchema = obj({ approvalId: idSchema, note: noteSchema.optional() });
const decisionCmd = <T extends string>(actionType: T) => idCmdSchema(actionType, "approval", decideApprovalInputSchema, "approvalId");
export const approveApprovalCommandSchema = decisionCmd("approval.approve");
export const rejectApprovalCommandSchema = decisionCmd("approval.reject");
export const revokeApprovalCommandSchema = decisionCmd("approval.revoke");

/** A-16: resolved message send bound at proposal time. */
export const approvalSendSchema = obj({
  contactId: idSchema, channel: z.enum(["email", "sms"]),
  destination: z.string().nullable(), subject: z.string().nullable(), body: z.string(),
});
export const approvalRecordSchema = obj({
  id: idSchema, tenantId: idSchema, actionType: z.string(), target: targetSchema, payload: jsonValueSchema,
  summary: z.string(), status: approvalStatusSchema, standing: approvalStandingSchema,
  requestedBy: idSchema, requestedAt: instantSchema, expiresAt: instantSchema,
  decidedBy: idSchema.nullable(), decidedAt: instantSchema.nullable(), decisionNote: z.string().nullable(),
  revokedBy: idSchema.nullable(), revokedAt: instantSchema.nullable(), revokeNote: z.string().nullable(),
  executedActionId: idSchema.nullable(), send: approvalSendSchema.nullable().default(null),
});
export type ApprovalRecord = z.infer<typeof approvalRecordSchema>;
export const approvalOutputSchema = actionOutSchema(approvalRecordSchema);
export const requestApprovalRequestSchema = obj({
  action: proposedActionSchema, summary: noteSchema, expiresInMinutes: expiresInMinutesSchema.default(APPROVAL_DEFAULT_MINUTES),
});
export const decideApprovalRequestSchema = obj({ note: noteSchema.optional() });
export const approveApprovalResponseSchema = obj({ approval: approvalOutputSchema, execution: actionResultSchema });
export type ApproveApprovalResponse = z.infer<typeof approveApprovalResponseSchema>;
export const listApprovalsQuerySchema = pageQuerySchema.extend({ status: approvalStatusSchema.optional() });
export type ListApprovalsQuery = z.infer<typeof listApprovalsQuerySchema>;
export const approvalPageSchema = pageSchema(approvalRecordSchema);
export type ApprovalPage = z.infer<typeof approvalPageSchema>; export type ApprovalSend = z.infer<typeof approvalSendSchema>;
