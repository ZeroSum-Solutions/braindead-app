// OS-12..OS-16, OS-19, OS-20: shared outreach worker config, types and error helpers (leaf module).
import { KeyObject } from "node:crypto";
import { uuidSchema } from "@zs/contracts";
import type { ScopedDatabase, Transaction } from "@zs/db";
import { z } from "zod";
import { isAuthError, type GmailPort } from "./gmail-port.js";
import { codeText } from "./records.js";
import { DEFAULT_WARMUP } from "./schedule.js";

const [SEC, MIN, DAY] = [1000, 60_000, 86_400_000];
const intDef = (min: number, max: number, def: number) => z.number().int().min(min).max(max).default(def);
const intReq = (min: number, max: number) => z.number().int().min(min).max(max);

export const outreachWorkerConfigSchema = z.strictObject({
  privateKey: z.custom<KeyObject>(
    (v) => v instanceof KeyObject && v.type === "private" && v.asymmetricKeyType === "x25519",
    "privateKey must be an X25519 private key"),
  tenants: z.array(uuidSchema).max(100).transform((ids) => ids.map((id) => id.toLowerCase())),
  sendEnabled: z.boolean().default(false),
  mailboxDailyLimit: intDef(1, 50, 20),
  warmup: z.strictObject({ start: intReq(1, 50), step: intReq(0, 50), periodDays: intReq(1, 60) }).default({ ...DEFAULT_WARMUP }),
  sendsPerTick: intDef(1, 5, 1),
  minGapMs: intDef(0, DAY, 4 * MIN),
  probeDelayMs: intDef(0, DAY, 2 * MIN),
  runBudgetMs: intDef(1, 20 * SEC, 20 * SEC), // OS-13: Vercel stops at 30 s
  leaseMs: intDef(1000, 10 * MIN, 60 * SEC),
  requestTimeoutMs: intDef(1, 20 * SEC, 8 * SEC),
  mailboxesPerRun: intDef(1, 50, 10),
  maxHistoryPages: intDef(1, 100, 20),
  maxInboundMessages: intDef(1, 1000, 200),
  messageIdWaitMs: intDef(0, 30 * DAY, DAY),
  bounceMinSent: z.number().int().min(1).default(40),
  bouncePercent: z.number().min(0.1).max(100).default(5),
  unsubscribeBaseUrl: z.url(),
  unsubscribeSecret: z.string().min(16),
});
export type OutreachWorkerConfig = z.input<typeof outreachWorkerConfigSchema>;
export type ParsedOutreachConfig = z.infer<typeof outreachWorkerConfigSchema>;

export type OutreachReport =
  | { readonly kind: "outreach_mailbox_reauthorize"; readonly tenantId: string; readonly mailboxId: string; readonly code: string }
  | { readonly kind: "outreach_history_reset"; readonly tenantId: string; readonly mailboxId: string;
      readonly reason: "no_cursor" | "expired"; readonly paused?: boolean }
  | { readonly kind: "outreach_gmail_daily_limit"; readonly tenantId: string; readonly mailboxId: string }
  | { readonly kind: "outreach_send_outcome_unknown"; readonly tenantId: string; readonly mailboxId: string; readonly sendId: string }
  | { readonly kind: "outreach_bounce_rate"; readonly tenantId: string; readonly campaignId: string;
      readonly sent: number; readonly bounced: number }
  | { readonly kind: "outreach_campaign_paused"; readonly tenantId: string; readonly campaignId: string; readonly reason: string }
  | { readonly kind: "outreach_prospect_stopped"; readonly tenantId: string; readonly prospectId: string; readonly status: string }
  | { readonly kind: "outreach_lost_lease"; readonly tenantId: string; readonly mailboxId: string }
  | { readonly kind: "outreach_deadline_reached"; readonly tenantId: string; readonly mailboxId: string }
  | { readonly kind: "outreach_step_failed"; readonly step: string; readonly tenantId?: string;
      readonly mailboxId?: string; readonly error: string };

export interface OutreachWorkerDeps {
  readonly service: <T>(work: (tx: Transaction) => Promise<T>) => Promise<T>;
  readonly db: ScopedDatabase;
  readonly gmail: GmailPort;
  readonly oauth: {
    refreshAccessToken(refreshToken: string, opts?: { readonly signal?: AbortSignal })
      : Promise<{ accessToken: string; expiresInSeconds: number }>;
    revoke(token: string, opts?: { readonly signal?: AbortSignal }): Promise<void>;
  };
  readonly clock: { now(): Date };
  readonly generateId: () => string;
  readonly config: OutreachWorkerConfig;
  readonly report?: (event: OutreachReport) => void;
}

export interface OutreachRunCounts {
  mailboxes: number; lostLeases: number; deadlineStops: number; reauthorized: number;
  probed: number; settledSent: number; lost: number;
  inboundRead: number; replies: number; ownerReplies: number; bounces: number; autoReplies: number; historyResets: number;
  sends: number; accepted: number; notSent: number; rejected: number; uncertain: number; stopped: number;
  campaignsPaused: number; campaignsCompleted: number; stepsFailed: number; stepsSucceeded: number;
}
export const emptyCounts = (): OutreachRunCounts => ({
  mailboxes: 0, lostLeases: 0, deadlineStops: 0, reauthorized: 0, probed: 0, settledSent: 0, lost: 0,
  inboundRead: 0, replies: 0, ownerReplies: 0, bounces: 0, autoReplies: 0, historyResets: 0,
  sends: 0, accepted: 0, notSent: 0, rejected: 0, uncertain: 0, stopped: 0,
  campaignsPaused: 0, campaignsCompleted: 0, stepsFailed: 0, stepsSucceeded: 0,
});

export class LostLease extends Error { constructor() { super("Lease lost"); this.name = "LostLease"; } }
export class OutOfTime extends Error { constructor() { super("Run budget reached"); this.name = "OutOfTime"; } }

const errProp = (err: unknown, key: string) =>
  typeof err === "object" && err !== null && key in err ? (err as Record<string, unknown>)[key] : undefined;
export const errorCode = (e: unknown) => { const v = errProp(e, "code"); return typeof v === "string" ? codeText(v) : "unexpected_error"; };
export const errorStatus = (e: unknown) => { const v = errProp(e, "status"); return typeof v === "number" ? v : null; };
export const errorReason = (e: unknown) => { const v = errProp(e, "reason"); return typeof v === "string" ? v.toLowerCase() : null; };
export const needsReauthorization = (e: unknown) => isAuthError(errorStatus(e), errorReason(e), errorCode(e));
export const reportText = (v: unknown) => (v instanceof Error ? v.name : String(v)).slice(0, 200);
/** Far-future sentinel (avoid Postgres `infinity`, which node-postgres reads as NaN). */
export const PAUSED_UNTIL_OPERATOR = new Date("9999-12-31T00:00:00.000Z");
