import { z } from "zod";
import {
  actionOutSchema, cmdSchema, idCmdSchema, idSchema, instantSchema, intRange, nonnegInt,
  obj, oneLinePgText, posInt, postgresText, revInt, sha256Schema, ValidationFailed,
} from "./primitives.js";
import { approvalStandingSchema } from "./approvals.js";
import { agentKindSchema, followUpRunSchema, followUpStopReasonSchema, type AgentKind } from "./agents.js";
import {
  deliveryChannelSchema, deliveryPurposeSchema, EMAIL_BODY_MAX, messageSendRequestedSchema,
  sendDestinationSchema, SMS_BODY_MAX, type DeliveryChannel, type DeliveryPurpose,
} from "./delivery.js";

/** Message templates and templated agents (agents.md G-19, G-20; approvals.md A-15). */
export const TEMPLATED_KINDS = ["appointment_reminder", "review_request"] as const;
export const templatedKindSchema = z.enum(TEMPLATED_KINDS);
export type TemplatedKind = z.infer<typeof templatedKindSchema>;
export const isTemplatedKind = (kind: AgentKind | string): kind is TemplatedKind => (TEMPLATED_KINDS as readonly string[]).includes(kind);

export const [
  REMINDER_QUEUE_ACTION, REVIEW_QUEUE_ACTION, TEMPLATE_REVISION_CREATE_ACTION, TEMPLATE_STANDING_GRANT_ACTION,
  KIND_RUN_START_ACTION, KIND_RUN_FINISH_ACTION, KIND_SKIP_ACTION,
] = [
  "agent.reminder.queue", "agent.review.queue", "template.revision.create", "template.standing.grant",
  "agent.kind.run.start", "agent.kind.run.finish", "agent.kind.skip",
] as const;
export const QUEUE_ACTIONS: Readonly<Record<TemplatedKind, string>> = Object.freeze({
  appointment_reminder: REMINDER_QUEUE_ACTION, review_request: REVIEW_QUEUE_ACTION,
});
export const queueActionKind = (actionType: string): TemplatedKind | null =>
  actionType === REMINDER_QUEUE_ACTION ? "appointment_reminder" : actionType === REVIEW_QUEUE_ACTION ? "review_request" : null;
export const TEMPLATE_VARIABLES: Readonly<Record<TemplatedKind, readonly string[]>> = Object.freeze({
  appointment_reminder: Object.freeze(["booking_link", "booking_start_local", "business_name", "customer_first_name"]),
  review_request: Object.freeze(["booking_start_local", "business_name", "customer_first_name", "review_link"]),
});
export const TEMPLATE_PURPOSES: Readonly<Record<TemplatedKind, DeliveryPurpose>> = Object.freeze({
  appointment_reminder: "transactional", review_request: "marketing",
});
type TimingBounds = { readonly min: number; readonly max: number; readonly fallback: number };
export const TEMPLATE_TIMING_HOURS: Readonly<Record<TemplatedKind, TimingBounds>> = Object.freeze({
  appointment_reminder: Object.freeze({ min: 1, max: 168, fallback: 24 }),
  review_request: Object.freeze({ min: 1, max: 720, fallback: 24 }),
});
export const TEMPLATE_VALUE_LIMITS: Readonly<Record<string, number>> = Object.freeze({
  customer_first_name: 60, business_name: 120, booking_start_local: 60, booking_link: 500, review_link: 500,
});
export const TEMPLATE_SUBJECT_MAX = 200;
export const TEMPLATE_REVISIONS_SHOWN = 20;

const PLACEHOLDER = /\{([^{}]*)\}/g;
export const templatePlaceholders = (text: string): string[] => [...new Set([...text.matchAll(PLACEHOLDER)].map((m) => m[1]!))];
/** Single-pass replacement so variable values containing braces are never re-expanded. */
export const renderTemplate = (text: string, values: Readonly<Record<string, string>>): string =>
  text.replace(PLACEHOLDER, (whole, name: string) => (Object.hasOwn(values, name) ? values[name]! : whole));
const worstCaseValues = (kind: TemplatedKind): Record<string, string> =>
  Object.fromEntries(TEMPLATE_VARIABLES[kind].map((n) => [n, "W".repeat(TEMPLATE_VALUE_LIMITS[n]!)]));

export interface TemplateDraft {
  readonly channel: DeliveryChannel; readonly subject: string | null; readonly body: string; readonly timingHours: number;
}
export interface CheckedTemplate extends TemplateDraft {
  readonly agentKind: TemplatedKind; readonly purpose: DeliveryPurpose; readonly variables: readonly string[];
}
const subjectSchema = oneLinePgText(1, TEMPLATE_SUBJECT_MAX, "Subject must be one line");
const bodySchema = postgresText(1, EMAIL_BODY_MAX);
const zeroId = "00000000-0000-4000-8000-000000000000";

/** G-19: validate variables, subject/channel parity, and worst-case rendered message.send_requested bounds. */
export function parseTemplateDraft(kind: AgentKind, input: unknown): CheckedTemplate {
  if (!isTemplatedKind(kind)) throw new ValidationFailed(`${kind} has no message template`);
  const range = TEMPLATE_TIMING_HOURS[kind];
  const parsed = obj({
    channel: deliveryChannelSchema, subject: subjectSchema.nullable(), body: bodySchema, timingHours: intRange(range.min, range.max),
  }).safeParse(input);
  if (!parsed.success) throw new ValidationFailed(`Invalid template: ${parsed.error.issues[0]?.message ?? "invalid"}`);
  const draft = parsed.data;
  if (draft.channel === "email" ? draft.subject === null : draft.subject !== null)
    throw new ValidationFailed(draft.channel === "email" ? "An email template needs a subject" : "A text message template has no subject");
  if (draft.channel === "sms" && draft.body.length > SMS_BODY_MAX) throw new ValidationFailed("The text message is too long");
  const allowed = new Set(TEMPLATE_VARIABLES[kind]);
  const used = new Set<string>();
  for (const name of [...templatePlaceholders(draft.body), ...templatePlaceholders(draft.subject ?? "")]) {
    if (!allowed.has(name)) throw new ValidationFailed(`{${name}} is not a variable of ${kind}`);
    used.add(name);
  }
  const values = worstCaseValues(kind);
  const probe = messageSendRequestedSchema.safeParse({
    messageId: zeroId, contactId: zeroId, channel: draft.channel, purpose: TEMPLATE_PURPOSES[kind],
    subject: draft.subject === null ? null : renderTemplate(draft.subject, values), body: renderTemplate(draft.body, values),
  });
  if (!probe.success) throw new ValidationFailed("The template is too long once its variables are filled in");
  return { ...draft, agentKind: kind, purpose: TEMPLATE_PURPOSES[kind], variables: [...used].sort() };
}

export const createTemplateRevisionRequestSchema = obj({
  expectedRevision: revInt(0), channel: deliveryChannelSchema, subject: subjectSchema.nullable(),
  body: bodySchema, timingHours: intRange(1, 720),
});
export const approveTemplateRequestSchema = obj({
  revision: revInt(1), contentDigest: sha256Schema, expiresInMinutes: intRange(1, 43_200).optional(),
});
export const templateRevisionSchema = obj({
  id: idSchema, revision: posInt, channel: deliveryChannelSchema, purpose: deliveryPurposeSchema,
  subject: z.string().nullable(), body: z.string(), variables: z.array(z.string()), timingHours: posInt,
  contentDigest: sha256Schema, createdBy: idSchema, createdAt: instantSchema, current: z.boolean(),
  standing: obj({ approvalId: idSchema, standing: approvalStandingSchema, expiresAt: instantSchema, sends: nonnegInt }).nullable(),
  pendingApprovalId: idSchema.nullable(), approved: z.boolean(),
});
export const templateStateSchema = obj({
  agentKind: templatedKindSchema, templateId: idSchema, purpose: deliveryPurposeSchema,
  variables: z.array(z.string()), currentRevision: nonnegInt, revisions: z.array(templateRevisionSchema),
});
export type TemplateState = z.infer<typeof templateStateSchema>;
export const suggestTemplateRequestSchema = obj({ channel: deliveryChannelSchema });
export const templateSuggestionSchema = obj({
  agentKind: templatedKindSchema, channel: deliveryChannelSchema, subject: z.string().nullable(),
  body: z.string(), variables: z.array(z.string()), costSpentMicros: nonnegInt, costCapMicros: nonnegInt, costWarning: z.boolean(),
});
export type TemplateSuggestion = z.infer<typeof templateSuggestionSchema>;

export const templateRevisionCreateInputSchema = obj({
  templateId: idSchema, revisionId: idSchema, agentKind: templatedKindSchema, ...createTemplateRevisionRequestSchema.shape,
});
export const templateRevisionCreateCommandSchema = idCmdSchema(
  TEMPLATE_REVISION_CREATE_ACTION, "message_template", templateRevisionCreateInputSchema,
  "templateId");
export const templateStateOutputSchema = actionOutSchema(templateStateSchema);
export const templateStandingGrantInputSchema = obj({ templateId: idSchema, revision: revInt(1), contentDigest: sha256Schema });
export const templateStandingGrantCommandSchema = cmdSchema(
  TEMPLATE_STANDING_GRANT_ACTION, "message_template_revision", templateStandingGrantInputSchema,
);
export const queueMessageInputSchema = obj({
  decisionId: idSchema, runId: idSchema, bookingId: idSchema, contactId: idSchema, messageId: idSchema,
  templateRevisionId: idSchema, standingApprovalId: idSchema, values: z.record(z.string(), z.string().max(500)),
  destination: z.lazy(() => sendDestinationSchema).optional(),
});
const queueCmd = <A extends string>(a: A) => idCmdSchema(a, "agent_decision", queueMessageInputSchema, "decisionId");
export const reminderQueueCommandSchema = queueCmd(REMINDER_QUEUE_ACTION);
export const reviewQueueCommandSchema = queueCmd(REVIEW_QUEUE_ACTION);
export const kindDecisionSchema = obj({
  id: idSchema, runId: idSchema, agentKind: agentKindSchema,
  subjectType: z.enum(["booking", "intake_item", "document", "call"]), subjectId: idSchema,
  contactId: idSchema.nullable(), outcome: z.enum(["queued", "proposed", "skipped"]),
  reason: z.string().nullable(), messageId: idSchema.nullable(), approvalId: idSchema.nullable(), createdAt: instantSchema,
});
export const kindDecisionOutputSchema = actionOutSchema(kindDecisionSchema);
export const startKindRunInputSchema = obj({
  runId: idSchema, agentKind: templatedKindSchema, requestedBy: idSchema.nullable(), maxDecisions: intRange(1, 1000),
});
export const startKindRunCommandSchema = idCmdSchema(KIND_RUN_START_ACTION, "agent_run", startKindRunInputSchema, "runId");
export const finishKindRunInputSchema = obj({
  runId: idSchema, agentKind: templatedKindSchema, stopReason: followUpStopReasonSchema.nullable(),
});
export const finishKindRunCommandSchema = idCmdSchema(KIND_RUN_FINISH_ACTION, "agent_run", finishKindRunInputSchema, "runId");
export const kindRunOutputSchema = actionOutSchema(followUpRunSchema);
export const templatedSkipReasonSchema = z.enum([
  "no_address", "suppressed", "consent_denied", "consent_missing", "template_not_approved", "contact_cap", "no_link",
  "global_killed", "disabled", "tenant_killed", "quiet_hours", "daily_cap", "cost_cap",
]);
export const skipKindInputSchema = obj({
  decisionId: idSchema, runId: idSchema, agentKind: templatedKindSchema, bookingId: idSchema, contactId: idSchema,
  reason: templatedSkipReasonSchema,
});
export const skipKindCommandSchema = idCmdSchema(KIND_SKIP_ACTION, "agent_decision", skipKindInputSchema, "decisionId");
export type ApproveTemplateRequest = z.infer<typeof approveTemplateRequestSchema>;
export type CreateTemplateRevisionRequest = z.infer<typeof createTemplateRevisionRequestSchema>;
export type KindDecision = z.infer<typeof kindDecisionSchema>;
export type SuggestTemplateRequest = z.infer<typeof suggestTemplateRequestSchema>;
export type TemplateRevision = z.infer<typeof templateRevisionSchema>;
export type TemplatedSkipReason = z.infer<typeof templatedSkipReasonSchema>;
