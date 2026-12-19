import { z } from "zod";
import {
  actionOutSchema, idCmdSchema, idSchema, instantSchema, int, intRange, listResponseSchema,
  nonnegInt, obj, oneLinePgText, pageCursorSchema, pageSchema, postgresText, uniqueLower,
} from "./primitives.js";

/** Cold-email outreach sequencer (outreach-sequencer.md OS-1..OS-25). */
export const OUTREACH_VARIABLES = Object.freeze(["first_name", "company", "industry", "opener"] as const);
export const OUTREACH_OPENER_MAX = 300;
export type OutreachVariable = (typeof OUTREACH_VARIABLES)[number];
export const OUTREACH_ROW_REASONS = Object.freeze([
  "invalid_email", "role_address", "missing_field", "hard_suppressed", "suppressed", "consent_denied",
  "duplicate", "mailbox_not_in_campaign", "render_too_long",
] as const);
export type OutreachRowReason = (typeof OUTREACH_ROW_REASONS)[number];
export const OUTREACH_ERROR_CODES = Object.freeze([
  ...OUTREACH_ROW_REASONS, "campaign_not_activatable", "campaign_changed", "no_prospects", "mailbox_unavailable",
  "time_zone_missing", "postal_address_missing", "postal_address_placeholder", "template_placeholder",
  "campaign_active", "unknown_variable",
] as const);
export type OutreachErrorCode = (typeof OUTREACH_ERROR_CODES)[number];

export const [
  OUTREACH_CAMPAIGN_CREATE_ACTION, OUTREACH_PROSPECTS_IMPORT_ACTION, OUTREACH_CAMPAIGN_ACTIVATE_ACTION,
  OUTREACH_CAMPAIGN_PAUSE_ACTION, OUTREACH_PROSPECT_STOP_ACTION, OUTREACH_MAILBOX_CONNECT_ACTION,
  OUTREACH_MAILBOX_DISCONNECT_ACTION,
] = [
  "outreach.campaign.create", "outreach.prospects.import", "outreach.campaign.activate",
  "outreach.campaign.pause", "outreach.prospect.stop", "outreach.mailbox.connect", "outreach.mailbox.disconnect",
] as const;
export const [OUTREACH_CAMPAIGN_TARGET, OUTREACH_PROSPECT_TARGET, OUTREACH_MAILBOX_TARGET] =
  ["outreach_campaign", "outreach_prospect", "outreach_mailbox"] as const;
export const [
  OUTREACH_MAX_STEPS, OUTREACH_MAX_PROSPECTS_PER_CALL, OUTREACH_MAX_PROSPECTS_PER_CAMPAIGN,
  OUTREACH_MAX_MAILBOXES, OUTREACH_DEFAULT_DAILY_CAP,
] = [5, 500, 5000, 5, 20] as const;

export const OUTREACH_CAMPAIGN_STATUSES = Object.freeze(["draft", "active", "paused", "completed"] as const);
export const outreachCampaignStatusSchema = z.enum(OUTREACH_CAMPAIGN_STATUSES);
export const OUTREACH_MAILBOX_STATUSES = Object.freeze(["active", "reauthorize", "disconnected"] as const);
export const outreachMailboxStatusSchema = z.enum(OUTREACH_MAILBOX_STATUSES);
export const OUTREACH_PROSPECT_STATUSES = Object.freeze([
  "pending", "excluded", "active", "completed", "replied", "owner_replied", "bounced", "unsubscribed",
  "suppressed", "hard_suppressed", "consent_denied", "invalid_address", "send_outcome_unknown",
  "thread_unavailable", "stopped",
] as const);
export const outreachProspectStatusSchema = z.enum(OUTREACH_PROSPECT_STATUSES);
export type OutreachProspectStatus = z.infer<typeof outreachProspectStatusSchema>;
export const OUTREACH_OPEN_PROSPECT_STATUSES: readonly OutreachProspectStatus[] = Object.freeze(["pending", "active"] as const);

export const outreachClockSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Expected HH:MM");
export const outreachWindowSchema = obj({ start: outreachClockSchema, end: outreachClockSchema }).superRefine((w, ctx) => {
  const mins = (v: string) => Number(v.slice(0, 2)) * 60 + Number(v.slice(3));
  if (mins(w.end) - mins(w.start) < 30)
    ctx.addIssue({ code: "custom", message: "The window must end at least 30 minutes after it starts", path: ["end"] });
});
export const outreachStepInputSchema = obj({
  subject: oneLinePgText(1, 150, "No line breaks").optional(), body: postgresText(1, 5000), delayBusinessDays: intRange(0, 30),
});
export const outreachStepsSchema = z.array(outreachStepInputSchema).min(1).max(OUTREACH_MAX_STEPS).superRefine((steps, ctx) => {
  steps.forEach((step, i) => {
    if (i === 0) {
      if (step.subject === undefined) ctx.addIssue({ code: "custom", message: "Step 1 needs a subject", path: [0, "subject"] });
      if (step.delayBusinessDays !== 0) ctx.addIssue({ code: "custom", message: "Step 1 has no delay", path: [0, "delayBusinessDays"] });
    } else {
      if (step.subject !== undefined) ctx.addIssue({ code: "custom", message: "Only step 1 has a subject", path: [i, "subject"] });
      if (step.delayBusinessDays < 1)
        ctx.addIssue({ code: "custom", message: "A follow-up waits at least 1 business day", path: [i, "delayBusinessDays"] });
    }
  });
});

const dailyCapSchema = intRange(1, 50);
const mailboxIdsSchema = z.array(idSchema).min(1).max(OUTREACH_MAX_MAILBOXES).refine(uniqueLower, "Mailboxes must be distinct");
const campaignFields = {
  name: postgresText(1, 120).refine((v) => v.trim() === v && v !== "", "No blank name"),
  steps: outreachStepsSchema, window: outreachWindowSchema, dailyCapPerMailbox: dailyCapSchema.optional(), mailboxIds: mailboxIdsSchema,
};
const digestSchema = z.string().regex(/^[0-9a-f]{64}$/, "Expected a SHA-256 digest");
const campaignCmd = <A extends string, P extends z.ZodType & z.ZodObject<{ campaignId: z.ZodType }>>(a: A, p: P) =>
  idCmdSchema(a, OUTREACH_CAMPAIGN_TARGET, p, "campaignId");
const mailboxCmd = <A extends string, P extends z.ZodType & z.ZodObject<{ mailboxId: z.ZodType }>>(a: A, p: P) =>
  idCmdSchema(a, OUTREACH_MAILBOX_TARGET, p, "mailboxId");

export const createOutreachCampaignRequestSchema = obj(campaignFields);
export const createOutreachCampaignInputSchema = obj({ campaignId: idSchema, ...campaignFields });
export const createOutreachCampaignCommandSchema = campaignCmd(OUTREACH_CAMPAIGN_CREATE_ACTION, createOutreachCampaignInputSchema);

/** Lenient per row (OS-7): bad rows are rejected with a reason rather than failing the batch. */
export const outreachProspectRowSchema = obj({
  email: postgresText(0, 320), firstName: postgresText(0, 100), lastName: postgresText(1, 100).optional(),
  company: postgresText(0, 200), industry: postgresText(0, 100).optional(), opener: postgresText(0, OUTREACH_OPENER_MAX * 4).optional(),
  website: postgresText(1, 300).optional(), mailboxId: idSchema.optional(), excluded: z.boolean().optional(),
}).superRefine((row, ctx) => {
  if (row.excluded === true || row.opener === undefined) return;
  if (/[\r\n]/.test(row.opener)) ctx.addIssue({ code: "custom", message: "An opener is one line", path: ["opener"] });
  else if (row.opener.trim().length > OUTREACH_OPENER_MAX)
    ctx.addIssue({ code: "custom", message: `An opener is at most ${OUTREACH_OPENER_MAX} characters`, path: ["opener"] });
});
export const importOutreachProspectsRequestSchema = obj({
  prospects: z.array(outreachProspectRowSchema).min(1).max(OUTREACH_MAX_PROSPECTS_PER_CALL),
});
export const importOutreachProspectsInputSchema = obj({
  campaignId: idSchema, prospects: importOutreachProspectsRequestSchema.shape.prospects,
});
export const importOutreachProspectsCommandSchema = campaignCmd(OUTREACH_PROSPECTS_IMPORT_ACTION, importOutreachProspectsInputSchema);
export const importOutreachProspectsResultSchema = obj({
  imported: nonnegInt, excluded: nonnegInt, rejected: z.array(obj({ index: nonnegInt, reason: z.enum(OUTREACH_ROW_REASONS) })),
});
export const importOutreachProspectsOutputSchema = actionOutSchema(importOutreachProspectsResultSchema);

export const activateOutreachCampaignInputSchema = obj({
  campaignId: idSchema, contentDigest: digestSchema, prospectsDigest: digestSchema,
  prospectCount: intRange(0, OUTREACH_MAX_PROSPECTS_PER_CAMPAIGN),
});
export const activateOutreachCampaignCommandSchema = campaignCmd(OUTREACH_CAMPAIGN_ACTIVATE_ACTION, activateOutreachCampaignInputSchema);
export const activationRequestResultSchema = obj({ approvalId: idSchema });
export const pauseOutreachCampaignInputSchema = obj({ campaignId: idSchema });
export const pauseOutreachCampaignCommandSchema = campaignCmd(OUTREACH_CAMPAIGN_PAUSE_ACTION, pauseOutreachCampaignInputSchema);
export const stopOutreachProspectInputSchema = obj({ prospectId: idSchema });
export const stopOutreachProspectCommandSchema = idCmdSchema(
  OUTREACH_PROSPECT_STOP_ACTION, OUTREACH_PROSPECT_TARGET, stopOutreachProspectInputSchema, "prospectId");

export const connectOutreachMailboxInputSchema = obj({
  mailboxId: idSchema, displayName: postgresText(1, 100), dailyLimit: dailyCapSchema,
  email: postgresText(3, 254).refine((v) => v === v.toLowerCase() && v.includes("@"), "Expected a lower-case address"),
  sealedRefreshToken: z.string().regex(/^zsg1\.[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22,2800}$/, "Expected a sealed token"),
  grantedScopes: z.array(postgresText(1, 200)).min(1).max(10),
});
export const connectOutreachMailboxCommandSchema = mailboxCmd(OUTREACH_MAILBOX_CONNECT_ACTION, connectOutreachMailboxInputSchema);
export const disconnectOutreachMailboxInputSchema = obj({ mailboxId: idSchema });
export const disconnectOutreachMailboxCommandSchema = mailboxCmd(OUTREACH_MAILBOX_DISCONNECT_ACTION, disconnectOutreachMailboxInputSchema);

export const outreachMailboxRecordSchema = obj({
  id: idSchema, email: z.string(), displayName: z.string(), status: outreachMailboxStatusSchema,
  pausedUntil: instantSchema.nullable(), dailyLimit: int, sendsToday: nonnegInt,
});
export type OutreachMailboxRecord = z.infer<typeof outreachMailboxRecordSchema>;
export const outreachMailboxListSchema = listResponseSchema(outreachMailboxRecordSchema);
export const connectOutreachMailboxResultSchema = obj({ id: idSchema, email: z.string(), status: outreachMailboxStatusSchema });
export const outreachStepRecordSchema = obj({
  stepNumber: intRange(1, OUTREACH_MAX_STEPS), delayBusinessDays: int, subject: z.string().nullable(), body: z.string(),
});
export const outreachCampaignRecordSchema = obj({
  id: idSchema, name: z.string(), status: outreachCampaignStatusSchema, pausedReason: z.string().nullable(),
  window: outreachWindowSchema, dailyCapPerMailbox: int, contentDigest: digestSchema,
  mailboxIds: z.array(idSchema), activationApprovalId: idSchema.nullable(), activatedAt: instantSchema.nullable(),
  createdAt: instantSchema, updatedAt: instantSchema,
});
export type OutreachCampaignRecord = z.infer<typeof outreachCampaignRecordSchema>;
export const outreachCampaignOutputSchema = actionOutSchema(outreachCampaignRecordSchema);
export const outreachCampaignListSchema = listResponseSchema(outreachCampaignRecordSchema);
export const outreachCampaignDetailSchema = obj({
  campaign: outreachCampaignRecordSchema, steps: z.array(outreachStepRecordSchema),
  prospectCounts: z.record(z.string(), nonnegInt), sendsToday: z.array(obj({ mailboxId: idSchema, count: nonnegInt })),
});
export type OutreachCampaignDetail = z.infer<typeof outreachCampaignDetailSchema>;
export const outreachProspectRecordSchema = obj({
  id: idSchema, campaignId: idSchema, mailboxId: idSchema, email: z.string(), firstName: z.string(),
  lastName: z.string().nullable(), company: z.string(), industry: z.string().nullable(),
  opener: z.string().nullable().default(null), website: z.string().nullable(), status: outreachProspectStatusSchema,
  nextStep: int.nullable(), nextDueOn: z.string().nullable(), stoppedAt: instantSchema.nullable(),
  createdAt: instantSchema, updatedAt: instantSchema,
});
export type OutreachProspectRecord = z.infer<typeof outreachProspectRecordSchema>;
export const outreachProspectOutputSchema = actionOutSchema(outreachProspectRecordSchema);

export const OUTREACH_PROSPECTS_PAGE_MAX = 200;
export const listOutreachProspectsQuerySchema = obj({
  limit: z.coerce.number().int().min(1).max(OUTREACH_PROSPECTS_PAGE_MAX).default(50),
  cursor: pageCursorSchema.optional(), status: outreachProspectStatusSchema.optional(),
});
export const outreachProspectPageSchema = pageSchema(outreachProspectRecordSchema);
export type OutreachProspectPage = z.infer<typeof outreachProspectPageSchema>;
export type ListOutreachProspectsQuery = z.infer<typeof listOutreachProspectsQuerySchema>;
