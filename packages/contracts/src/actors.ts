import { z } from "zod";
import { seatSchema } from "./agent-tasks.js";
import { agentKindSchema } from "./agents.js";
import { memberRoleSchema } from "./members.js";
import { idSchema, obj } from "./primitives.js";

/** Who did or asked for something: a team member, an agent kind, a seat or a named service principal. */
export const SYSTEM_ACTORS = [
  "public_intake", "unsubscribe", "inbound_sms", "sms_status", "email_feedback", "voice",
  "enrichment", "outreach", "transcription", "document_intake", "images", "automation",
] as const;
export const systemActorSchema = z.enum(SYSTEM_ACTORS);
export type SystemActor = z.infer<typeof systemActorSchema>;
const person = obj({ kind: z.literal("person"), memberId: idSchema.nullable(), role: memberRoleSchema.nullable() });
const agent = obj({ kind: z.literal("agent"), agent: agentKindSchema });
const seat = obj({ kind: z.literal("seat"), seat: seatSchema });
const system = obj({ kind: z.literal("system"), name: systemActorSchema });
export const actionActorSchema = z.discriminatedUnion("kind", [person, agent, seat, system]);
export type ActionActor = z.infer<typeof actionActorSchema>;
/** approvals.md A-17: as above, with the member's email, their only name; all null once they left the team. */
export const approvalRequesterSchema = z.discriminatedUnion("kind", [person.extend({ email: z.string().nullable() }), agent, seat, system]);
export type ApprovalRequester = z.infer<typeof approvalRequesterSchema>;
