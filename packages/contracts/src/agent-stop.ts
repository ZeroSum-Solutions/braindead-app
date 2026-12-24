import { z } from "zod";
import { killFollowUpRequestSchema } from "./agents.js";
import { deliveryChannelSchema } from "./delivery.js";
import { actionOutSchema, idSchema, instantSchema, nonnegInt, obj, revInt, targetCmd, tenantCmd } from "./primitives.js";

/** The tenant stop and the sends it holds (agents.md G-28). */
export const TENANT_STOP_ACTION = "agent.tenant.stop", TENANT_RESUME_ACTION = "agent.tenant.resume";
export const SEND_RELEASE_ACTION = "agent.send.release", SEND_DISCARD_ACTION = "agent.send.discard";

export const stopAgentsRequestSchema = killFollowUpRequestSchema;
/** The stop the owner saw: an older decision never lifts a newer stop. */
export const resumeAgentsRequestSchema = obj({ expectedRevision: revInt(1) });
/** The hold the member saw (`heldAt` of the status): an older decision never frees or drops a newer hold of the same message. */
export const decideHeldSendRequestSchema = obj({ heldAt: instantSchema });
const stopFields = {
  stopped: z.boolean(), revision: nonnegInt, stoppedAt: instantSchema.nullable(), stoppedBy: idSchema.nullable(), note: z.string().nullable(),
};
/** `uncertain`: a provider call had started, so it can only be looked up, never sent again. */
export const heldSendSchema = obj({
  messageId: idSchema, contactId: idSchema, channel: deliveryChannelSchema, subject: z.string().nullable(),
  heldAt: instantSchema, uncertain: z.boolean(),
});
export type HeldSend = z.infer<typeof heldSendSchema>;
export const HELD_SENDS_SHOWN = 100;
export const agentStopStatusSchema = obj({ ...stopFields, heldCount: nonnegInt, held: z.array(heldSendSchema).max(HELD_SENDS_SHOWN) });
export type AgentStopStatus = z.infer<typeof agentStopStatusSchema>;
/** Counts right after the step: tasks this stop cancelled, sends now held, and how many of those may already be out. */
export const agentStopResultSchema = obj({ ...stopFields, cancelledTasks: nonnegInt, heldSends: nonnegInt, uncertainSends: nonnegInt });
export type AgentStopResult = z.infer<typeof agentStopResultSchema>;
export const heldSendDecisionSchema = obj({ messageId: idSchema, decision: z.enum(["released", "discarded"]), decidedAt: instantSchema });
export type HeldSendDecision = z.infer<typeof heldSendDecisionSchema>;

const stopCmd = tenantCmd("agent_settings"), sendCmd = targetCmd("agent_send", "messageId"), bySend = decideHeldSendRequestSchema.extend({ messageId: idSchema });
export const stopAgentsCommandSchema = stopCmd(TENANT_STOP_ACTION, stopAgentsRequestSchema);
export const resumeAgentsCommandSchema = stopCmd(TENANT_RESUME_ACTION, resumeAgentsRequestSchema);
export const releaseSendCommandSchema = sendCmd(SEND_RELEASE_ACTION, bySend);
export const discardSendCommandSchema = sendCmd(SEND_DISCARD_ACTION, bySend);
export const agentStopOutputSchema = actionOutSchema(agentStopResultSchema);
export const heldSendOutputSchema = actionOutSchema(heldSendDecisionSchema);
