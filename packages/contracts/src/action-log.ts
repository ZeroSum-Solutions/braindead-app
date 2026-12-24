import { z } from "zod";
import { actionActorSchema } from "./actors.js";
import { approvalStandingSchema } from "./approvals.js";
import { idSchema, instantSchema, obj, pageQuerySchema, pageSchema, str } from "./primitives.js";

/** Redacted action receipt (direction.md rule 6): never carries payload or result bodies. */
export const ACTION_OUTCOME_PATTERN = /^[a-z][a-z_]{0,39}$/;
export const actionOutcomeSchema = z.string().regex(ACTION_OUTCOME_PATTERN);
export const actionLogEntrySchema = obj({
  id: idSchema, actionType: str(1, 200), actor: actionActorSchema, target: obj({ type: str(1, 100), id: idSchema }),
  approval: obj({ id: idSchema, status: approvalStandingSchema }).nullable(), outcome: actionOutcomeSchema, createdAt: instantSchema,
});
export type ActionLogEntry = z.infer<typeof actionLogEntrySchema>;
export const listActionsQuerySchema = pageQuerySchema;
export const actionLogPageSchema = pageSchema(actionLogEntrySchema);
export type ActionLogPage = z.infer<typeof actionLogPageSchema>;
export type ListActionsQuery = z.infer<typeof listActionsQuerySchema>;
