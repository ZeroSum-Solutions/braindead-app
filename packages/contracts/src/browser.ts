import { z } from "zod";
import {
  actionOutSchema, cmdSchema, emptyObjectSchema, idSchema, instantSchema, int, intRange, listResponseSchema,
  obj, str, tenantCmd, unique,
} from "./primitives.js";

/** Browser tasks (browser-tasks.md BT-1..BT-13). */
export const BROWSER_TASK_KINDS = ["supplier_invoice_download"] as const;
export const browserTaskKindSchema = z.enum(BROWSER_TASK_KINDS);
export const BROWSER_RUN_STATUSES = ["queued", "running", "completed", "stopped"] as const;
export const browserRunStatusSchema = z.enum(BROWSER_RUN_STATUSES);
export const BROWSER_STOP_REASONS = [
  "origin_denied", "write_refused", "needs_vision", "needs_owner", "killed", "disabled", "step_cap", "deadline",
  "cost_cap", "stalled", "insufficient_funds", "model_error", "runner_error", "company_budget",
] as const;
export const browserStopReasonSchema = z.enum(BROWSER_STOP_REASONS);
export type BrowserStopReason = z.infer<typeof browserStopReasonSchema>;
export const BROWSER_ACTIONS = ["sign_in", "open", "click_link", "set_date_filter", "download", "stop"] as const;
export const browserActionSchema = z.enum(BROWSER_ACTIONS);
export type BrowserAction = z.infer<typeof browserActionSchema>;
export const BROWSER_LIMITS = Object.freeze({
  maxOrigins: 5, maxPaths: 10, maxStepsDefault: 25, maxStepsMax: 100, deadlineMsDefault: 600_000, deadlineMsMax: 3_600_000,
  maxRunsPerDayDefault: 5, maxCostMicrosPerDayDefault: 5_000_000, maxCostMicrosPerRunDefault: 500_000,
  maxPdfBytes: 20 * 1024 * 1024, maxPdfsPerRun: 50, maxScreenshotBytes: 5 * 1024 * 1024,
  maxUsageTokens: 10_000_000,
});

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const HOST_NAME = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;
/** BT-3: canonical exact origin (https DNS name, or http loopback); rejects paths, query, userinfo, wildcards. */
export function canonicalOrigin(raw: string): string | null {
  if (raw.length > 200 || !/^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s/?#@\\]+\/?$/.test(raw)) return null;
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) return null;
  if (url.protocol === "http:") return LOOPBACK_HOSTS.has(url.hostname) ? url.origin : null;
  return url.protocol === "https:" && HOST_NAME.test(url.hostname) ? url.origin : null;
}
export const browserOriginSchema = z.string().max(200).transform((raw, ctx) => {
  const origin = canonicalOrigin(raw);
  if (origin === null) {
    ctx.addIssue({ code: "custom", message: "Must be an exact origin such as https://portal.example, with no path or wildcard" });
    return z.NEVER;
  }
  return origin;
});
export const browserPathSchema = str(1, 200).regex(/^\/[A-Za-z0-9._~\-/]*$/, "Must be a path prefix starting with /")
  .refine((v) => !v.split("/").some((p) => p === "." || p === ".."), "No dot segments");
export const browserAttestationSchema = obj({ termsAllowAutomatedAccess: z.literal(true), notInsurerOrPayerPortal: z.literal(true) });
const secretRefSchema = str(1, 300).regex(/^[A-Za-z0-9_./-]+$/, "Not a secret reference");

export const saveBrowserTargetRequestSchema = obj({
  targetId: idSchema.optional(), expectedRevision: intRange(0, 1_000_000), name: z.string().trim().min(1).max(120),
  taskKind: browserTaskKindSchema, allowedOrigins: z.array(browserOriginSchema).min(1).max(BROWSER_LIMITS.maxOrigins),
  allowedPaths: z.array(browserPathSchema).min(1).max(BROWSER_LIMITS.maxPaths),
  assetPaths: z.array(browserPathSchema).max(BROWSER_LIMITS.maxPaths).default([]),
  signInPath: browserPathSchema, enabled: z.boolean(),
  secretRef: secretRefSchema.nullable().optional(), attestation: browserAttestationSchema.optional(),
}).refine((v) => !v.enabled || v.attestation !== undefined, "Enabling a target needs the attestation")
  .refine((v) => unique(v.allowedOrigins), "Origins must be distinct");
export const updateBrowserSettingsRequestSchema = obj({
  expectedRevision: intRange(0, 1_000_000), enabled: z.boolean(),
  maxRunsPerDay: intRange(1, 100), maxCostMicrosPerDay: intRange(0, 100_000_000),
});
export const killBrowserRequestSchema = obj({ note: z.string().trim().min(1).max(500).optional() });
export const resumeBrowserRequestSchema = emptyObjectSchema;
export const monthSchema = z.string().regex(/^20[0-9]{2}-(0[1-9]|1[0-2])$/, "Month as YYYY-MM");
export const requestBrowserRunRequestSchema = obj({
  targetId: idSchema, month: monthSchema,
  maxSteps: intRange(1, BROWSER_LIMITS.maxStepsMax).default(BROWSER_LIMITS.maxStepsDefault),
  deadlineMs: intRange(1000, BROWSER_LIMITS.deadlineMsMax).default(BROWSER_LIMITS.deadlineMsDefault),
  maxCostMicros: intRange(0, 100_000_000).default(BROWSER_LIMITS.maxCostMicrosPerRunDefault),
});

export const browserTargetSchema = obj({
  id: idSchema, name: z.string(), taskKind: browserTaskKindSchema,
  allowedOrigins: z.array(z.string()), allowedPaths: z.array(z.string()), assetPaths: z.array(z.string()),
  signInPath: z.string().nullable(), enabled: z.boolean(), attestedBy: idSchema.nullable(),
  attestedAt: instantSchema.nullable(), revision: int, updatedAt: instantSchema, hasCredentials: z.boolean(),
});
export type BrowserTarget = z.infer<typeof browserTargetSchema>;
export const browserRunSchema = obj({
  id: idSchema, targetId: idSchema, taskKind: browserTaskKindSchema, status: browserRunStatusSchema,
  stopReason: browserStopReasonSchema.nullable(), requestedBy: idSchema,
  requestedAt: instantSchema, startedAt: instantSchema.nullable(), finishedAt: instantSchema.nullable(),
  month: monthSchema, maxSteps: int, deadlineMs: int, maxCostMicros: int,
  steps: int, costMicros: int, attempt: int, artifactCount: int,
});
export type BrowserRun = z.infer<typeof browserRunSchema>;
export const browserRunEventSchema = obj({
  seq: int, origin: z.string().nullable(), path: z.string().nullable(), action: browserActionSchema,
  screenshotRef: idSchema.nullable(), model: z.string().nullable(), inputTokens: int, outputTokens: int,
  costMicros: int, createdAt: instantSchema,
});
export const browserArtifactSchema = obj({
  id: idSchema, kind: z.enum(["invoice_pdf", "screenshot"]), name: z.string(), bytes: int, sha256: z.string(), createdAt: instantSchema,
});
export const browserRunDetailSchema = obj({
  run: browserRunSchema, events: z.array(browserRunEventSchema), artifacts: z.array(browserArtifactSchema),
});
export type BrowserRunDetail = z.infer<typeof browserRunDetailSchema>;
export const browserRunListSchema = listResponseSchema(browserRunSchema);
export const browserStatusSchema = obj({
  settings: obj({ enabled: z.boolean(), maxRunsPerDay: int, maxCostMicrosPerDay: int }), revision: int,
  updatedAt: instantSchema.nullable(), killed: obj({ at: instantSchema, by: idSchema, note: z.string().nullable() }).nullable(),
  globalKilled: z.boolean(), blockedBy: z.enum(["global_killed", "disabled", "tenant_killed", "daily_cap", "cost_cap", "company_budget"]).nullable(),
  runsToday: int, costTodayMicros: int, targets: z.array(browserTargetSchema),
});
export type BrowserStatus = z.infer<typeof browserStatusSchema>;

const settingsCmd = tenantCmd("browser_settings");
export const saveBrowserTargetCommandSchema = cmdSchema("browser.target.save", "browser_target", saveBrowserTargetRequestSchema);
export const updateBrowserSettingsCommandSchema = settingsCmd("browser.settings.update", updateBrowserSettingsRequestSchema);
export const killBrowserCommandSchema = settingsCmd("browser.kill", killBrowserRequestSchema);
export const resumeBrowserCommandSchema = settingsCmd("browser.resume", resumeBrowserRequestSchema);
export const requestBrowserRunCommandSchema = cmdSchema("browser.run.request", "browser_run", requestBrowserRunRequestSchema);
export const browserStatusOutputSchema = actionOutSchema(browserStatusSchema);
export const browserTargetOutputSchema = actionOutSchema(browserTargetSchema);
export const browserRunOutputSchema = actionOutSchema(browserRunSchema);

export const browserClaimSchema = obj({
  runId: idSchema, tenantId: idSchema, targetId: idSchema, taskKind: browserTaskKindSchema,
  month: monthSchema, attempt: int, leaseToken: str(16, 200), leaseUntil: instantSchema,
  maxSteps: int, stepsDone: int, deadlineAt: instantSchema,
  target: obj({
    allowedOrigins: z.array(z.string()), allowedPaths: z.array(z.string()), assetPaths: z.array(z.string()), signInPath: z.string(),
  }),
  credentials: obj({ username: z.string(), password: z.string() }).nullable(),
});
export type BrowserClaim = z.infer<typeof browserClaimSchema>;
export const browserClaimResponseSchema = obj({ claim: browserClaimSchema.nullable() });
/** BT-9: a step may run only with the limits its admission reserved for, and its report names it, so all come in one answer. */
export const browserAdmissionSchema = z.union([
  obj({ stop: browserStopReasonSchema }),
  obj({ stop: z.null(), step: int, stepLimits: obj({ maxRequestBytes: int, maxOutputTokens: int }) }),
]);
export type BrowserAdmission = z.infer<typeof browserAdmissionSchema>;
export const browserEventInputSchema = obj({
  step: int, action: browserActionSchema, url: z.string().max(2000).optional(), screenshotRef: idSchema.optional(),
  usage: obj({
    lane: z.enum(["personal_data", "no_personal_data"]), model: str(1, 200),
    inputTokens: intRange(0, BROWSER_LIMITS.maxUsageTokens), outputTokens: intRange(0, BROWSER_LIMITS.maxUsageTokens),
  }).optional(),
});
export const browserFinishInputSchema = z.discriminatedUnion("outcome", [
  obj({ outcome: z.literal("read_done") }), obj({ outcome: z.literal("stopped"), reason: browserStopReasonSchema }),
]);
export type BrowserArtifact = z.infer<typeof browserArtifactSchema>;
export type BrowserEventInput = z.infer<typeof browserEventInputSchema>;
export type BrowserFinishInput = z.infer<typeof browserFinishInputSchema>;
export type BrowserRunEvent = z.infer<typeof browserRunEventSchema>;
export type RequestBrowserRunRequest = z.infer<typeof requestBrowserRunRequestSchema>;
export type SaveBrowserTargetRequest = z.infer<typeof saveBrowserTargetRequestSchema>;
export type UpdateBrowserSettingsRequest = z.infer<typeof updateBrowserSettingsRequestSchema>;
