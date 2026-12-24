import { z } from "zod";
import { seatSchema } from "./agent-tasks.js";
import { agentKindSchema } from "./agents.js";
import { approvalStandingSchema } from "./approvals.js";
import { memberRoleSchema } from "./members.js";
import { idSchema, instantSchema, obj, pageQuerySchema, pageSchema, str } from "./primitives.js";

/** Redacted action receipt (direction.md rule 6): never carries payload or result bodies. */
export const SYSTEM_ACTORS = [
  "public_intake", "unsubscribe", "inbound_sms", "sms_status", "email_feedback", "voice",
  "enrichment", "outreach", "transcription", "document_intake", "images", "automation",
] as const;
export const systemActorSchema = z.enum(SYSTEM_ACTORS);
export const actionActorSchema = z.discriminatedUnion("kind", [
  obj({ kind: z.literal("person"), memberId: idSchema.nullable(), role: memberRoleSchema.nullable() }),
  obj({ kind: z.literal("agent"), agent: agentKindSchema }),
  obj({ kind: z.literal("seat"), seat: seatSchema }),
  obj({ kind: z.literal("system"), name: systemActorSchema }),
]);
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
export type ActionActor = z.infer<typeof actionActorSchema>; export type ListActionsQuery = z.infer<typeof listActionsQuerySchema>;
export type SystemActor = z.infer<typeof systemActorSchema>;
