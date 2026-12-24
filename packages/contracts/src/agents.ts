import { z } from "zod";
import {
  actionOutSchema, emptyObjectSchema, idSchema, instantSchema, intRange, nonnegInt,
  obj, pageQuerySchema, pageSchema, postgresText, revInt, targetCmd, tenantCmd, ValidationFailed,
} from "./primitives.js";
import { bookingTimeZoneSchema } from "./booking.js";
import { companyFactsPromptSchema } from "./company-facts.js";
import { replyBodySchema, replySubjectSchema } from "./inbox.js";

/** M6 agents (agents.md G-1..G-22). */
export const followUpSkipReasonSchema = z.enum([
  "no_email", "suppressed", "consent_denied", "contact_cap", "answered", "superseded", "model_error", "model_invalid",
  "global_killed", "disabled", "tenant_killed", "quiet_hours", "daily_cap",
]);
export type FollowUpSkipReason = z.infer<typeof followUpSkipReasonSchema>;
export const followUpSwitchReasonSchema = z.enum(["global_killed", "disabled", "tenant_killed", "quiet_hours", "daily_cap"]);
export type FollowUpSwitchReason = z.infer<typeof followUpSwitchReasonSchema>;
export const followUpStopReasonSchema = z.enum([...followUpSwitchReasonSchema.options, "cost_cap", "stalled", "company_budget"]);
export type FollowUpStopReason = z.infer<typeof followUpStopReasonSchema>;
export const isStopReason = (reason: FollowUpSkipReason): reason is FollowUpSwitchReason =>
  (followUpSwitchReasonSchema.options as readonly string[]).includes(reason);

export const AGENT_KINDS = ["inquiry_followup", "appointment_reminder", "review_request", "document_intake", "voice_receptionist"] as const;
export const agentKindSchema = z.enum(AGENT_KINDS);
export type AgentKind = z.infer<typeof agentKindSchema>;
export const agentLaneSchema = z.enum(["personal_data", "no_personal_data"]);
export type AgentLane = z.infer<typeof agentLaneSchema>;
const httpsUrl500 = z.url().max(500).refine((v) => v.startsWith("https://"), "Must be an https URL");
export const agentKindConfigSchemas = {
  inquiry_followup: emptyObjectSchema,
  appointment_reminder: obj({ timingHours: intRange(1, 168).default(24), maxSendsPerDay: intRange(1, 500).default(200) }),
  review_request: obj({
    timingHours: intRange(1, 720).default(24), lookbackDays: intRange(1, 30).default(7),
    contactWindowDays: intRange(1, 730).default(180), maxSendsPerDay: intRange(1, 100).default(20),
    reviewUrl: httpsUrl500.optional(),
  }),
  document_intake: obj({ maxDocumentsPerDay: intRange(1, 500).default(50), maxPagesPerDocument: intRange(1, 50).default(20) }),
  voice_receptionist: emptyObjectSchema,
} as const satisfies Record<AgentKind, z.ZodType>;

export const maxCostMicrosPerDaySchema = intRange(0, 100_000_000);
export const DEFAULT_MAX_COST_MICROS_PER_DAY = 1_000_000;
const minuteOfDay = intRange(0, 1439);
const agentZoneSchema = bookingTimeZoneSchema.refine((z) => z.length <= 100, "Time zone is too long");
/** G-22: what all agents of the company spent on model calls in the last 24 hours, against its one budget. */
export const companyBudgetSchema = obj({ spentMicros: nonnegInt, capMicros: nonnegInt, warning: z.boolean() });
export type CompanyBudget = z.infer<typeof companyBudgetSchema>;
const costFields = { costSpentMicros: nonnegInt, costCapMicros: maxCostMicrosPerDaySchema, costWarning: z.boolean() };

export const followUpSettingsSchema = obj({
  enabled: z.boolean(), maxDraftsPerDay: intRange(1, 200), maxDraftsPerContact: intRange(1, 10),
  contactWindowHours: intRange(1, 2160), waitHours: intRange(1, 720), lookbackDays: intRange(1, 90),
  quietStartMinute: minuteOfDay, quietEndMinute: minuteOfDay, timeZone: agentZoneSchema,
});
export type FollowUpSettings = z.infer<typeof followUpSettingsSchema>;
export const DEFAULT_FOLLOW_UP_SETTINGS: FollowUpSettings = Object.freeze({
  enabled: false, maxDraftsPerDay: 10, maxDraftsPerContact: 1, contactWindowHours: 168, waitHours: 24,
  lookbackDays: 14, quietStartMinute: 21 * 60, quietEndMinute: 8 * 60, timeZone: "UTC",
});
export const updateFollowUpSettingsRequestSchema = followUpSettingsSchema.extend({
  expectedRevision: revInt(0), maxCostMicrosPerDay: maxCostMicrosPerDaySchema.optional(),
});
export const killFollowUpRequestSchema = obj({ note: postgresText(1, 500).optional() });
export const resumeFollowUpRequestSchema = emptyObjectSchema;
export const startFollowUpRunRequestSchema = emptyObjectSchema;

const statusBase = {
  revision: nonnegInt, updatedAt: instantSchema.nullable(),
  killed: obj({ at: instantSchema, by: idSchema, note: z.string().nullable() }).nullable(),
  globalKilled: z.boolean(), blockedBy: followUpStopReasonSchema.nullable(), ...costFields,
  companyBudget: companyBudgetSchema.optional(),
};
export const followUpStatusSchema = obj({ settings: followUpSettingsSchema, canDraft: z.boolean(), ...statusBase });
export type FollowUpStatus = z.infer<typeof followUpStatusSchema>;
export const followUpRunStatusSchema = z.enum(["running", "completed", "stopped"]);
export const followUpRunSchema = obj({
  id: idSchema, agent: agentKindSchema, requestedBy: idSchema.nullable(),
  startedAt: instantSchema, finishedAt: instantSchema.nullable(),
  status: followUpRunStatusSchema, stopReason: followUpStopReasonSchema.nullable(),
  considered: nonnegInt, drafted: nonnegInt, skipped: nonnegInt,
});
export type FollowUpRun = z.infer<typeof followUpRunSchema>;
export const followUpDecisionSchema = obj({
  id: idSchema, runId: idSchema, intakeItemId: idSchema, contactId: idSchema,
  outcome: z.enum(["drafted", "skipped"]), reason: followUpSkipReasonSchema.nullable(),
  replyId: idSchema.nullable(), approvalId: idSchema.nullable(), createdAt: instantSchema,
});
export const followUpRunDetailSchema = followUpRunSchema.extend({ decisions: z.array(followUpDecisionSchema) });
export type FollowUpRunDetail = z.infer<typeof followUpRunDetailSchema>;
export const listFollowUpRunsQuerySchema = pageQuerySchema;
export const followUpRunPageSchema = pageSchema(followUpRunSchema);
export type FollowUpRunPage = z.infer<typeof followUpRunPageSchema>;

const settingsCmd = tenantCmd("agent_settings");
const runCmd = targetCmd("agent_run", "runId"), followupCmd = targetCmd("agent_followup", "followupId");

export const updateFollowUpSettingsCommandSchema = settingsCmd("agent.settings.update", updateFollowUpSettingsRequestSchema);
export const killFollowUpCommandSchema = settingsCmd("agent.kill", killFollowUpRequestSchema);
export const resumeFollowUpCommandSchema = settingsCmd("agent.resume", resumeFollowUpRequestSchema);
export const followUpStatusOutputSchema = actionOutSchema(followUpStatusSchema);
export const startFollowUpRunInputSchema = obj({ runId: idSchema, requestedBy: idSchema.nullable(), maxDecisions: intRange(1, 1000) });
export const startFollowUpRunCommandSchema = runCmd("agent.run.start", startFollowUpRunInputSchema);
export const finishFollowUpRunInputSchema = obj({ runId: idSchema, stopReason: followUpStopReasonSchema.nullable() });
export const finishFollowUpRunCommandSchema = runCmd("agent.run.finish", finishFollowUpRunInputSchema);
export const followUpRunOutputSchema = actionOutSchema(followUpRunSchema);
const decisionRef = { followupId: idSchema, runId: idSchema, intakeItemId: idSchema, contactId: idSchema };
export const skipFollowUpInputSchema = obj({ ...decisionRef, reason: followUpSkipReasonSchema });
export const skipFollowUpCommandSchema = followupCmd("agent.followup.skip", skipFollowUpInputSchema);
export const draftFollowUpInputSchema = obj({
  ...decisionRef, replyId: idSchema, approvalId: idSchema, subject: replySubjectSchema, body: replyBodySchema,
});
export const draftFollowUpCommandSchema = followupCmd("agent.followup.draft", draftFollowUpInputSchema);
export const followUpDecisionOutputSchema = actionOutSchema(followUpDecisionSchema);

// G-14: per-kind settings, kill, resume, stall and cost warning.
export const agentKindSettingsSchema = obj({
  enabled: z.boolean(), quietStartMinute: minuteOfDay, quietEndMinute: minuteOfDay,
  timeZone: agentZoneSchema, maxCostMicrosPerDay: maxCostMicrosPerDaySchema, config: z.record(z.string(), z.json()),
});
export type AgentKindSettings = z.infer<typeof agentKindSettingsSchema>;
export const defaultAgentKindSettings = (kind: AgentKind): AgentKindSettings => ({
  enabled: false, quietStartMinute: DEFAULT_FOLLOW_UP_SETTINGS.quietStartMinute, quietEndMinute: DEFAULT_FOLLOW_UP_SETTINGS.quietEndMinute,
  timeZone: "UTC", maxCostMicrosPerDay: DEFAULT_MAX_COST_MICROS_PER_DAY,
  config: agentKindConfigSchemas[kind].parse({}) as AgentKindSettings["config"],
});
export function parseAgentKindConfig(kind: AgentKind, config: Record<string, unknown>): AgentKindSettings["config"] {
  const parsed = agentKindConfigSchemas[kind].safeParse(config);
  if (!parsed.success) throw new ValidationFailed("Invalid agent settings");
  return parsed.data as AgentKindSettings["config"];
}
export const updateAgentKindSettingsRequestSchema = agentKindSettingsSchema.extend({ expectedRevision: revInt(0) });
export const killAgentKindRequestSchema = killFollowUpRequestSchema;
export const resumeAgentKindRequestSchema = resumeFollowUpRequestSchema;
export const agentKindStatusSchema = obj({
  agentKind: agentKindSchema, settings: agentKindSettingsSchema, canRun: z.boolean(), ...statusBase,
});
export type AgentKindStatus = z.infer<typeof agentKindStatusSchema>;
const kindSettingsPayload = updateAgentKindSettingsRequestSchema.extend({ agentKind: agentKindSchema }).superRefine((v, ctx) => {
  const parsed = agentKindConfigSchemas[v.agentKind].safeParse(v.config);
  if (!parsed.success) for (const issue of parsed.error.issues)
    ctx.addIssue({ code: "custom", message: issue.message, path: ["config", ...issue.path] });
});
export const updateAgentKindSettingsCommandSchema = settingsCmd("agent.kind.settings.update", kindSettingsPayload);
export const killAgentKindCommandSchema = settingsCmd("agent.kind.kill", killFollowUpRequestSchema.extend({ agentKind: agentKindSchema }));
export const resumeAgentKindCommandSchema = settingsCmd("agent.kind.resume", obj({ agentKind: agentKindSchema }));
export const agentKindStatusOutputSchema = actionOutSchema(agentKindStatusSchema);
export const stallRunInputSchema = obj({ runId: idSchema, agentKind: agentKindSchema });
export const stallRunCommandSchema = runCmd("agent.run.stall", stallRunInputSchema);
export const costWarnInputSchema = obj({ agentKind: agentKindSchema, localDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) });
export const costWarnResultSchema = costWarnInputSchema.extend({ spentMicros: nonnegInt, capMicros: maxCostMicrosPerDaySchema });
export const costWarnCommandSchema = settingsCmd("agent.cost.warn", costWarnInputSchema);
export const costWarnOutputSchema = actionOutSchema(costWarnResultSchema);
export const followUpPromptSchema = obj({
  company: companyFactsPromptSchema, customerName: z.string(), requestedAt: instantSchema, notes: z.string().nullable(),
  booking: obj({ startsAt: instantSchema, endsAt: instantSchema, timeZone: z.string() }).nullable(),
});
export type FollowUpPrompt = z.infer<typeof followUpPromptSchema>;
export const followUpDraftSchema = z.object({ subject: replySubjectSchema, body: replyBodySchema });
export type FollowUpDecision = z.infer<typeof followUpDecisionSchema>;
export type KillFollowUpRequest = z.infer<typeof killFollowUpRequestSchema>;
export type ListFollowUpRunsQuery = z.infer<typeof listFollowUpRunsQuerySchema>;
export type UpdateAgentKindSettingsRequest = z.infer<typeof updateAgentKindSettingsRequestSchema>;
export type UpdateFollowUpSettingsRequest = z.infer<typeof updateFollowUpSettingsRequestSchema>;
