// OS-12..OS-16, OS-19, OS-20: outreach worker (service role; bounce suppression uses directDispatch).
import { KeyObject } from "node:crypto";
import { OUTREACH_CAMPAIGN_ACTIVATE_ACTION, OUTREACH_CAMPAIGN_TARGET, SUPPRESSION_RECORD_ACTION, uuidSchema } from "@zs/contracts";
import type { ScopedDatabase, Transaction } from "@zs/db";
import { z } from "zod";
import { isReadOnly, STANDING_COLUMNS, type PlanStandingRow } from "../billing/plan-gate.js";
import { openRefreshToken } from "../calendar/seal.js";
import { asObj, pgErrCode, safeReport } from "../common.js";
import { recordSuppression, suppressionTargetId } from "../delivery/suppression.js";
import { signUnsubscribeToken } from "../delivery/unsubscribe.js";
import { only } from "../edge/dispatch-util.js";
import { derivedId } from "../edge/ids.js";
import { directDispatch } from "../edge/session.js";
import { addressesIn, classifyInbound, type Classification, type ClassifyContext, type InboundMessage } from "./classify.js";
import { INBOUND_HEADER_NAMES, isAuthError, isRateLimitError, type GmailPort } from "./gmail-port.js";
import { hardSuppressionHit } from "./hard-suppression.js";
import { buildRawMessage, MimeError } from "./mime.js";
import { COUNTED_SEND_STATUSES } from "./reads.js";
import {
  codeText, loadCampaignSteps, loadOutreachProfile, pauseCampaign, profileAddrProblem, q1, qRows, stopProspect,
} from "./records.js";
import {
  addBusinessDays, DEFAULT_WARMUP, localMoment, mayStartSend, nextLocalMidnight, nextSendDay, warmupCap,
} from "./schedule.js";
import { appendFooter, buildFooter, renderStep, RENDER_MAX_BODY, RENDER_MAX_SUBJECT } from "./templates.js";

const [SEC, MIN, DAY] = [1000, 60_000, 86_400_000];
const intDef = (min: number, max: number, def: number) => z.number().int().min(min).max(max).default(def);
const intReq = (min: number, max: number) => z.number().int().min(min).max(max);
export const outreachWorkerConfigSchema = z.strictObject({
  privateKey: z.custom<KeyObject>(
    (v) => v instanceof KeyObject && v.type === "private" && v.asymmetricKeyType === "x25519",
    "privateKey must be an X25519 private key"),
  tenants: z.array(uuidSchema).max(100).transform((ids) => ids.map((id) => id.toLowerCase())),
  sendEnabled: z.boolean().default(false), mailboxDailyLimit: intDef(1, 50, 20),
  warmup: z.strictObject({ start: intReq(1, 50), step: intReq(0, 50), periodDays: intReq(1, 60) }).default({ ...DEFAULT_WARMUP }),
  sendsPerTick: intDef(1, 5, 1), minGapMs: intDef(0, DAY, 4 * MIN), probeDelayMs: intDef(0, DAY, 2 * MIN),
  runBudgetMs: intDef(1, 20 * SEC, 20 * SEC), // OS-13: Vercel stops at 30 s
  leaseMs: intDef(1000, 10 * MIN, 60 * SEC), requestTimeoutMs: intDef(1, 20 * SEC, 8 * SEC),
  mailboxesPerRun: intDef(1, 50, 10), maxHistoryPages: intDef(1, 100, 20), maxInboundMessages: intDef(1, 1000, 200),
  messageIdWaitMs: intDef(0, 30 * DAY, DAY), bounceMinSent: z.number().int().min(1).default(40),
  bouncePercent: z.number().min(0.1).max(100).default(5), unsubscribeBaseUrl: z.url(), unsubscribeSecret: z.string().min(16),
});
export type OutreachWorkerConfig = z.input<typeof outreachWorkerConfigSchema>;
export type ParsedOutreachConfig = z.infer<typeof outreachWorkerConfigSchema>;
export type OutreachReport =
  | { readonly kind: "outreach_mailbox_reauthorize"; readonly tenantId: string; readonly mailboxId: string; readonly code: string }
  | { readonly kind: "outreach_history_reset"; readonly tenantId: string; readonly mailboxId: string;
      readonly reason: "no_cursor" | "expired"; readonly paused?: boolean }
  | { readonly kind: "outreach_gmail_daily_limit" | "outreach_lost_lease" | "outreach_deadline_reached";
      readonly tenantId: string; readonly mailboxId: string }
  | { readonly kind: "outreach_send_outcome_unknown"; readonly tenantId: string; readonly mailboxId: string; readonly sendId: string }
  | { readonly kind: "outreach_bounce_rate"; readonly tenantId: string; readonly campaignId: string;
      readonly sent: number; readonly bounced: number }
  | { readonly kind: "outreach_campaign_paused"; readonly tenantId: string; readonly campaignId: string; readonly reason: string }
  | { readonly kind: "outreach_prospect_stopped"; readonly tenantId: string; readonly prospectId: string; readonly status: string }
  | { readonly kind: "outreach_step_failed"; readonly step: string; readonly tenantId?: string;
      readonly mailboxId?: string; readonly error: string };
export interface OutreachWorkerDeps {
  readonly service: <T>(work: (tx: Transaction) => Promise<T>) => Promise<T>;
  readonly db: ScopedDatabase; readonly gmail: GmailPort;
  readonly oauth: {
    refreshAccessToken(rt: string, opts?: { readonly signal?: AbortSignal }): Promise<{ accessToken: string; expiresInSeconds: number }>;
    revoke(token: string, opts?: { readonly signal?: AbortSignal }): Promise<void>;
  };
  readonly clock: { now(): Date }; readonly generateId: () => string; readonly config: OutreachWorkerConfig;
  readonly report?: (event: OutreachReport) => void;
}
const COUNT_KEYS = [
  "mailboxes", "lostLeases", "deadlineStops", "reauthorized", "probed", "settledSent", "lost", "inboundRead", "replies",
  "ownerReplies", "bounces", "autoReplies", "historyResets", "sends", "accepted", "notSent", "rejected", "uncertain",
  "stopped", "campaignsPaused", "campaignsCompleted", "stepsFailed", "stepsSucceeded",
] as const;
export type OutreachRunCounts = Record<(typeof COUNT_KEYS)[number], number>;
const emptyCounts = () => Object.fromEntries(COUNT_KEYS.map((k) => [k, 0])) as OutreachRunCounts;
export interface OutreachWorker { runOnce(): Promise<OutreachRunCounts>; }

class LostLease extends Error { constructor() { super("Lease lost"); this.name = "LostLease"; } }
class OutOfTime extends Error { constructor() { super("Run budget reached"); this.name = "OutOfTime"; } }
const errProp = (e: unknown, k: string) => asObj(e)?.[k];
const errorCode = (e: unknown) => { const v = errProp(e, "code"); return typeof v === "string" ? codeText(v) : "unexpected_error"; };
const errorStatus = (e: unknown) => { const v = errProp(e, "status"); return typeof v === "number" ? v : null; };
const errorReason = (e: unknown) => { const v = errProp(e, "reason"); return typeof v === "string" ? v.toLowerCase() : null; };
const needsReauth = (e: unknown) => isAuthError(errorStatus(e), errorReason(e), errorCode(e));
const reportText = (v: unknown) => (v instanceof Error ? v.name : String(v)).slice(0, 200);
/** Far-future sentinel (avoid Postgres `infinity`, which node-postgres reads as NaN). */
const PAUSED_UNTIL_OPERATOR = new Date("9999-12-31T00:00:00.000Z");

interface Box {
  readonly tenantId: string; readonly id: string; readonly email: string; readonly displayName: string;
  readonly leaseToken: string; readonly dailyLimit: number; accessToken: string;
}
interface Run {
  readonly cfg: ParsedOutreachConfig; readonly deps: OutreachWorkerDeps; readonly gmail: GmailPort;
  readonly counts: OutreachRunCounts; readonly box: Box; readonly tid: string;
  now(): Date; timeLeft(): number; report(e: OutreachReport): void;
  leased<T>(work: (tx: Transaction) => Promise<T>): Promise<T>;
  svcRows<T extends object = Record<string, unknown>>(sql: string, p?: readonly unknown[]): Promise<T[]>;
  svc1<T extends object = Record<string, unknown>>(sql: string, p?: readonly unknown[]): Promise<T | null>;
  call<T>(work: (signal: AbortSignal) => Promise<T>, timeoutMs?: number): Promise<T>;
}
interface LeasedRow {
  tenant_id: string; id: string; email: string; display_name: string; sealed_refresh_token: string | null; daily_limit: number;
}
interface SendRow { id: string; campaign_id: string; prospect_id: string; step_number: number; local_send_date: string; }
interface ProspectRef { id: string; email: string; campaign_id: string; status: string; thread_id: string | null; }
interface ProspectFacts extends ProspectRef {
  first_name: string; last_name: string | null; company: string; industry: string | null;
  opener: string | null; website: string | null; next_step: number | null; due: string | null;
}
interface Earlier {
  references: readonly string[]; inReplyTo: string | null;
  previous: { gmail_message_id: string; first_failed_at: Date | null } | null;
}
type Gate =
  | { kind: "ready"; prospect: ProspectFacts; earlier: Earlier; send: { row: SendRow; raw: string } | null }
  | { kind: "skip" | "stop_mailbox" | "changed" };

const STOP_STATUS = { reply: "replied", owner_reply: "owner_replied", bounce: "bounced" } as const;
const COUNT_KEY = { reply: "replies", owner_reply: "ownerReplies", bounce: "bounces", auto_reply: "autoReplies" } as const;
const suppressedStatus = (r: string) =>
  r === "unsubscribe" || r === "marketing_unsubscribe" ? "unsubscribed" : r === "bounce" ? "bounced" : "suppressed";
const closeSend = (tx: Transaction, tid: string, id: string, to: string, code: string | null, at: Date) =>
  tx.query(`UPDATE outreach_sends SET status=$3, error_code=$4, settled_at=$5, updated_at=$6
    WHERE tenant_id=$1 AND id=$2 AND status IN ('sending','uncertain')`, [tid, id, to, code, to === "uncertain" ? null : at, at]);
const mbSet = (tx: Transaction, r: Run, set: string, p: readonly unknown[], extra = "") =>
  tx.query(`UPDATE outreach_mailboxes SET ${set} WHERE tenant_id=$1 AND id=$2${extra}`, [r.tid, r.box.id, ...p]);
const pauseMb = (tx: Transaction, r: Run, until: Date, reason: string, at: Date) =>
  mbSet(tx, r, "paused_until=$3, pause_reason=$4, updated_at=$5", [until, reason, at]);
const reauthTx = (tx: Transaction, r: Run, at: Date) =>
  mbSet(tx, r, "status='reauthorize', updated_at=$3", [at], " AND status='active'");
const setCursor = (tx: Transaction, r: Run, histId: string, at: Date) =>
  mbSet(tx, r, "history_id=$3, history_checked_at=$4, history_resume_token=NULL, updated_at=$4", [histId, at]);
const bump = (r: Run, key: keyof OutreachRunCounts, event: OutreachReport) => { r.counts[key] += 1; r.report(event); };
const fail = (r: Run, step: string, error: string) =>
  bump(r, "stepsFailed", { kind: "outreach_step_failed", step, tenantId: r.tid, mailboxId: r.box.id, error });
const deadlineHit = (r: Run) =>
  bump(r, "deadlineStops", { kind: "outreach_deadline_reached", tenantId: r.tid, mailboxId: r.box.id });
const stoppedEv = (r: Run, prospectId: string, status: string) =>
  bump(r, "stopped", { kind: "outreach_prospect_stopped", tenantId: r.tid, prospectId, status });
const pauseAndReport = async (r: Run, tx: Transaction, cid: string, reason: string, at: Date, ev?: OutreachReport) => {
  if (await pauseCampaign(tx, r.tid, cid, reason, at))
    bump(r, "campaignsPaused", ev ?? { kind: "outreach_campaign_paused", tenantId: r.tid, campaignId: cid, reason });
};
const readHdrs = (r: Run, id: string, names: readonly string[]) =>
  r.call((s) => r.gmail.getMessageHeaders(r.box.accessToken, id, names, { signal: s }));
const readHist = (r: Run, startHistoryId: string, pageToken?: string) =>
  r.call((s) => r.gmail.listHistory(r.box.accessToken, { startHistoryId, ...(pageToken ? { pageToken } : {}) }, { signal: s }));
const activeCampaigns = (tx: Transaction, r: Run) => qRows<{ campaign_id: string }>(tx,
  "SELECT DISTINCT p.campaign_id FROM outreach_prospects p JOIN outreach_campaigns c ON c.tenant_id=p.tenant_id AND c.id=p.campaign_id "
  + "WHERE p.tenant_id=$1 AND p.mailbox_id=$2 AND c.status='active'", [r.tid, r.box.id]);
const markPrevSend = (
  r: Run, pid: string, step: number, col: "rfc_message_id" | "message_id_first_failed_at", val: string | Date, at: Date,
) =>
  r.leased((tx) => tx.query(`UPDATE outreach_sends SET ${col}=$4, updated_at=$5
    WHERE tenant_id=$1 AND prospect_id=$2 AND step_number=$3 AND status='sent' AND ${col} IS NULL`, [r.tid, pid, step, val, at]));

async function markSent(
  tx: Transaction, r: Run, send: SendRow, res: { messageId: string; threadId: string; rfcMessageId: string | null },
): Promise<boolean> {
  const at = r.now();
  const upd = await tx.query(`UPDATE outreach_sends SET status='sent', gmail_message_id=$3, gmail_thread_id=$4, rfc_message_id=$5,
    settled_at=$6, error_code=NULL, updated_at=$6 WHERE tenant_id=$1 AND id=$2 AND status IN ('sending','uncertain')`,
  [r.tid, send.id, res.messageId, res.threadId, res.rfcMessageId, at]);
  if (upd.rowCount !== 1) return false;
  const next = await q1<{ step_number: number; delay_business_days: number }>(tx,
    `SELECT step_number, delay_business_days FROM outreach_campaign_steps
      WHERE tenant_id=$1 AND campaign_id=$2 AND step_number=$3`, [r.tid, send.campaign_id, send.step_number + 1]);
  if (send.step_number === 1) await tx.query(
    "UPDATE outreach_prospects SET thread_id=$3, updated_at=$4 WHERE tenant_id=$1 AND id=$2 AND thread_id IS NULL",
    [r.tid, send.prospect_id, res.threadId, at]);
  if (next) await tx.query(`UPDATE outreach_prospects SET next_step=$3, next_due_on=$4::date, updated_at=$5
      WHERE tenant_id=$1 AND id=$2 AND status='active' AND next_step=$6`,
  [r.tid, send.prospect_id, next.step_number,
    nextSendDay(addBusinessDays(send.local_send_date, next.delay_business_days)), at, send.step_number]);
  else await tx.query(`UPDATE outreach_prospects SET status='completed', next_step=NULL, next_due_on=NULL, updated_at=$3
      WHERE tenant_id=$1 AND id=$2 AND status='active' AND next_step=$4`, [r.tid, send.prospect_id, at, send.step_number]);
  await mbSet(tx, r, "last_send_at=$3, updated_at=$3", [at]);
  return true;
}

async function markLost(tx: Transaction, r: Run, send: SendRow): Promise<void> {
  const at = r.now();
  if ((await closeSend(tx, r.tid, send.id, "lost", null, at)).rowCount !== 1) return;
  await stopProspect(tx, r.tid, send.prospect_id, "send_outcome_unknown", at);
  bump(r, "lost", { kind: "outreach_send_outcome_unknown", tenantId: r.tid, mailboxId: r.box.id, sendId: send.id });
}

async function settleOpenAttempts(r: Run): Promise<boolean> {
  await r.leased((tx) => tx.query(
    "UPDATE outreach_sends SET status='uncertain', updated_at=$3 WHERE tenant_id=$1 AND mailbox_id=$2 AND status='sending'",
    [r.tid, r.box.id, r.now()]));
  const due = await r.svcRows<SendRow & { history_id_before: string | null }>(
    `SELECT id, campaign_id, prospect_id, step_number, to_char(local_send_date,'YYYY-MM-DD') AS local_send_date, history_id_before
       FROM outreach_sends WHERE tenant_id=$1 AND mailbox_id=$2 AND status='uncertain' AND attempt_started_at <= $3
      ORDER BY attempt_started_at, id`, [r.tid, r.box.id, new Date(r.now().getTime() - r.cfg.probeDelayMs)]);
  if (due.length === 0) return true;
  r.counts.probed += due.length;
  const readable = due.filter((s) => s.history_id_before !== null);
  for (const s of due) if (s.history_id_before === null) await r.leased((tx) => markLost(tx, r, s));
  if (readable.length === 0) return true;
  const start = readable.map((s) => BigInt(s.history_id_before!)).reduce((a, b) => (a < b ? a : b)).toString();
  const sentIds: string[] = [];
  let complete = true;
  try {
    for (let pageToken: string | undefined, pages = 1; ; pages += 1) {
      const page = await readHist(r, start, pageToken);
      for (const m of page.messages) if (m.labelIds.includes("SENT")) sentIds.push(m.id);
      if (page.nextPageToken === null) break;
      if (pages >= r.cfg.maxHistoryPages) { complete = false; break; }
      pageToken = page.nextPageToken;
    }
  } catch (err) {
    if (errorCode(err) !== "history_expired") throw err;
    for (const s of readable) await r.leased((tx) => markLost(tx, r, s));
    return true;
  }
  const wanted = new Set(readable.map((s) => s.id));
  const found = new Map<string, { messageId: string; threadId: string; rfcMessageId: string | null }>();
  for (const id of new Set(sentIds)) {
    if (found.size === wanted.size) break;
    const meta = await readHdrs(r, id, ["X-Zs-Ref", "Message-ID"]);
    const ref = meta?.headers["x-zs-ref"];
    if (meta && ref !== undefined && wanted.has(ref) && !found.has(ref))
      found.set(ref, { messageId: meta.id, threadId: meta.threadId, rfcMessageId: meta.headers["message-id"] ?? null });
  }
  for (const s of readable) {
    const match = found.get(s.id);
    await r.leased(async (tx) => {
      if (match) { if (await markSent(tx, r, s, match)) r.counts.settledSent += 1; }
      else if (complete) await markLost(tx, r, s);
    });
  }
  return complete;
}

async function loadInbound(r: Run) {
  const prospects = await r.svcRows<ProspectRef>(
    "SELECT id, email, campaign_id, status, thread_id FROM outreach_prospects WHERE tenant_id=$1 AND mailbox_id=$2",
    [r.tid, r.box.id]);
  const sends = await r.svcRows<{ id: string; gmail_message_id: string | null }>(
    "SELECT id, gmail_message_id FROM outreach_sends WHERE tenant_id=$1 AND mailbox_id=$2", [r.tid, r.box.id]);
  const own = new Set(sends.flatMap((s) => (s.gmail_message_id === null ? [] : [s.gmail_message_id])));
  const [byThread, byAddress] = [new Map<string, string>(), new Map<string, string>()];
  for (const p of prospects) { if (p.thread_id) byThread.set(p.thread_id, p.id); byAddress.set(p.email, p.id); }
  return { byId: new Map(prospects.map((p) => [p.id, p])), own, context: { mailboxAddress: r.box.email, ownMessageIds: own,
    prospectByThread: byThread, prospectByAddress: byAddress, ownRefs: new Set(sends.map((s) => s.id)) } };
}
/** Own only when X-Zs-Ref matches one of our sends AND mail was sent by us (blocks quoted/spoofed header bypass). */
const classifyMsg = (msg: InboundMessage, ctx: ClassifyContext & { ownRefs: ReadonlySet<string> }): Classification => {
  const ref = msg.headers["x-zs-ref"];
  if (ref !== undefined && ctx.ownRefs.has(ref)
    && (msg.labelIds.includes("SENT") || addressesIn(msg.headers.from)[0] === ctx.mailboxAddress)) return { kind: "own" };
  return classifyInbound(msg, ctx);
};

async function checkBounceRate(r: Run, cid: string): Promise<void> {
  const row = (await r.svc1<{ sent: number; bounced: number }>(
    `SELECT (SELECT count(*)::int FROM outreach_sends WHERE tenant_id=$1 AND campaign_id=$2 AND status='sent') AS sent,
            (SELECT count(DISTINCT e.prospect_id)::int FROM outreach_inbound_events e
               JOIN outreach_prospects p ON p.tenant_id=e.tenant_id AND p.id=e.prospect_id
              WHERE e.tenant_id=$1 AND p.campaign_id=$2 AND e.kind='bounce') AS bounced`, [r.tid, cid]))!;
  if (row.sent < r.cfg.bounceMinSent || row.bounced * 100 < row.sent * r.cfg.bouncePercent) return;
  await r.leased((tx) => pauseAndReport(r, tx, cid, "bounce_rate", r.now(),
    { kind: "outreach_bounce_rate", tenantId: r.tid, campaignId: cid, sent: row.sent, bounced: row.bounced }));
}

async function applyInbound(
  r: Run, msg: InboundMessage, cls: Exclude<Classification, { kind: "own" | "unmatched" }>, prospect: ProspectRef,
): Promise<void> {
  if (cls.kind === "bounce") {
    await r.leased(async () => undefined); // confirm lease before runtime-role dispatch
    const key = `outreach:bounce:${r.box.id}:${msg.id}`;
    const dispatch = directDispatch({ db: r.deps.db, clock: r.deps.clock, generateId: r.deps.generateId },
      r.tid, derivedId(r.tid, "outreach", "actor"), only(SUPPRESSION_RECORD_ACTION));
    await recordSuppression({
      actionType: SUPPRESSION_RECORD_ACTION,
      target: { tenantId: r.tid, type: "suppression", id: suppressionTargetId(r.tid, "email", prospect.email) },
      approvalReference: { tenantId: r.tid, id: derivedId(r.tid, key, "approval") }, idempotencyKey: key,
      payload: { channel: "email", address: prospect.email, reason: "bounce", source: `outreach-bounce:${msg.id}` },
    }, { dispatch });
  }
  const at = r.now();
  const recorded = await r.leased(async (tx) => {
    const ins = await tx.query(`INSERT INTO outreach_inbound_events
        (tenant_id,id,mailbox_id,gmail_message_id,gmail_thread_id,prospect_id,kind,received_at,recorded_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8) ON CONFLICT (tenant_id, mailbox_id, gmail_message_id) DO NOTHING`,
    [r.tid, r.deps.generateId(), r.box.id, msg.id, msg.threadId, prospect.id, cls.kind, at]);
    if (ins.rowCount !== 1) return false;
    if (cls.kind !== "auto_reply") await stopProspect(tx, r.tid, prospect.id, STOP_STATUS[cls.kind], at);
    return true;
  });
  if (!recorded) return;
  r.counts[COUNT_KEY[cls.kind]] += 1;
  if (cls.kind === "bounce") await checkBounceRate(r, prospect.campaign_id);
}

async function resetCursor(r: Run, reason: "no_cursor" | "expired"): Promise<boolean> {
  const profile = await r.call((s) => r.gmail.getProfile(r.box.accessToken, { signal: s }));
  const paused = !!(await r.svc1(
    "SELECT 1 FROM outreach_prospects WHERE tenant_id=$1 AND mailbox_id=$2 AND status='active' AND thread_id IS NOT NULL LIMIT 1",
    [r.tid, r.box.id]));
  const at = r.now();
  await r.leased(async (tx) => {
    await setCursor(tx, r, profile.historyId, at);
    if (paused) await pauseMb(tx, r, PAUSED_UNTIL_OPERATOR, "history_gap", at);
  });
  bump(r, "historyResets", { kind: "outreach_history_reset", tenantId: r.tid, mailboxId: r.box.id, reason, ...(paused ? { paused } : {}) });
  return !paused;
}

async function pollInbound(r: Run): Promise<boolean> {
  const state = await r.svc1<{ history_id: string | null; history_resume_token: string | null }>(
    "SELECT history_id, history_resume_token FROM outreach_mailboxes WHERE tenant_id=$1 AND id=$2", [r.tid, r.box.id]);
  if (!state?.history_id) return resetCursor(r, "no_cursor");
  const inbound = await loadInbound(r);
  const seen = new Set<string>();
  for (let pageToken = state.history_resume_token ?? undefined, pages = 0, reads = 0; ; ) {
    if (pages >= r.cfg.maxHistoryPages || reads >= r.cfg.maxInboundMessages) return false;
    let page;
    try { page = await readHist(r, state.history_id, pageToken); } catch (err) {
      if (errorCode(err) === "history_expired") return resetCursor(r, "expired");
      if (pageToken !== undefined && errorStatus(err) === 400) {
        await r.leased((tx) => mbSet(tx, r, "history_resume_token=NULL", []));
        return false;
      }
      throw err;
    }
    pages += 1;
    for (const entry of page.messages) {
      if (seen.has(entry.id) || inbound.own.has(entry.id)) continue;
      seen.add(entry.id);
      if (entry.labelIds.includes("SENT") && !inbound.context.prospectByThread.has(entry.threadId)) continue;
      reads += 1; r.counts.inboundRead += 1;
      const meta = await readHdrs(r, entry.id, INBOUND_HEADER_NAMES);
      if (!meta) continue;
      const msg: InboundMessage = { id: meta.id, threadId: meta.threadId,
        labelIds: meta.labelIds.length > 0 ? meta.labelIds : entry.labelIds, headers: meta.headers };
      const cls = classifyMsg(msg, inbound.context);
      const prospect = cls.kind !== "own" && cls.kind !== "unmatched" ? inbound.byId.get(cls.prospectId) : undefined;
      if (prospect && cls.kind !== "own" && cls.kind !== "unmatched") await applyInbound(r, msg, cls, prospect);
    }
    if (page.nextPageToken === null) { await r.leased((tx) => setCursor(tx, r, page.historyId, r.now())); return true; }
    pageToken = page.nextPageToken;
    await r.leased((tx) => mbSet(tx, r, "history_resume_token=$3, updated_at=$4", [pageToken, r.now()]));
  }
}

async function suppressionReason(tx: Transaction, tid: string, p: ProspectFacts): Promise<string | null> {
  const sup = await q1<{ reason: string }>(tx,
    "SELECT reason FROM suppressions WHERE tenant_id=$1 AND channel='email' AND address=$2", [tid, p.email]);
  if (sup) return suppressedStatus(sup.reason);
  const name = [p.first_name, p.last_name ?? ""].join(" ").trim();
  if (hardSuppressionHit({ email: p.email, website: p.website, company: p.company, name })) return "hard_suppressed";
  return (await q1(tx, `SELECT 1 FROM crm_contacts c JOIN crm_contact_consent k ON k.tenant_id=c.tenant_id AND k.contact_id=c.id
    WHERE c.tenant_id=$1 AND c.normalized_email=$2 AND k.channel='email' AND k.status='denied' LIMIT 1`, [tid, p.email]))
    ? "consent_denied" : null;
}

/** OS-14 gate tx. Lock order: profile, campaign, sorted advisory keys, crm_contacts, prospect, approval. */
async function gate(r: Run, tx: Transaction, cand: { id: string; next_step: number }, insert: { sendId: string } | null): Promise<Gate> {
  const [tid, at] = [r.tid, r.now()];
  if (!r.cfg.sendEnabled || !r.cfg.tenants.includes(tid)) return { kind: "stop_mailbox" };
  const mb = await q1<{ status: string; paused_until: Date | null; daily_limit: number; history_id: string | null }>(tx,
    "SELECT status, paused_until, daily_limit, history_id FROM outreach_mailboxes WHERE tenant_id=$1 AND id=$2", [tid, r.box.id]);
  if (!mb || mb.status !== "active" || (mb.paused_until && mb.paused_until.getTime() > at.getTime())) return { kind: "stop_mailbox" };
  if (isReadOnly(await q1<PlanStandingRow>(tx, `SELECT ${STANDING_COLUMNS} FROM tenant_plans WHERE tenant_id=$1 FOR SHARE`, [tid]), at))
    return { kind: "stop_mailbox" };
  const profile = await loadOutreachProfile(tx, tid, true);
  const peek = await q1<{ campaign_id: string; email: string }>(tx,
    "SELECT campaign_id, email FROM outreach_prospects WHERE tenant_id=$1 AND id=$2 AND mailbox_id=$3", [tid, cand.id, r.box.id]);
  if (!peek) return { kind: "skip" };
  const camp = await q1<{ status: string; window_start_min: number; window_end_min: number;
    daily_cap_per_mailbox: number; activation_approval_id: string | null }>(tx,
    `SELECT status, window_start_min, window_end_min, daily_cap_per_mailbox, activation_approval_id
       FROM outreach_campaigns WHERE tenant_id=$1 AND id=$2 FOR UPDATE`, [tid, peek.campaign_id]);
  if (!camp || camp.status !== "active") return { kind: "skip" };
  for (const key of [`suppression:${tid}:email:${peek.email}`, `crm:contact:email:${tid}:${peek.email}`].sort())
    await tx.query("SELECT pg_catalog.pg_advisory_xact_lock_shared(pg_catalog.hashtextextended($1, 0))", [key]);
  await tx.query("SELECT 1 FROM crm_contacts WHERE tenant_id=$1 AND normalized_email=$2 FOR SHARE", [tid, peek.email]);
  const prospect = await q1<ProspectFacts>(tx,
    `SELECT id, campaign_id, email, first_name, last_name, company, industry, opener, website, status, next_step,
            thread_id, to_char(next_due_on,'YYYY-MM-DD') AS due
       FROM outreach_prospects WHERE tenant_id=$1 AND id=$2 AND mailbox_id=$3 FOR UPDATE`, [tid, cand.id, r.box.id]);
  if (!prospect || prospect.status !== "active" || prospect.next_step !== cand.next_step || !prospect.due) return { kind: "skip" };
  const pause = async (reason: string): Promise<Gate> => {
    await pauseAndReport(r, tx, prospect.campaign_id, reason, at);
    return { kind: "changed" };
  };
  // OS-8, OS-24: approval must stay approved and bound to this exact campaign activation.
  const appr = camp.activation_approval_id ? await q1<{ status: string; action_type: string; target_type: string; target_id: string }>(tx,
    "SELECT status, action_type, target_type, target_id::text AS target_id FROM approvals WHERE tenant_id=$1 AND id=$2 FOR SHARE",
    [tid, camp.activation_approval_id]) : null;
  if (!appr || appr.status !== "approved" || appr.action_type !== OUTREACH_CAMPAIGN_ACTIVATE_ACTION
    || appr.target_type !== OUTREACH_CAMPAIGN_TARGET || appr.target_id !== prospect.campaign_id)
    return pause(appr?.status === "revoked" ? "approval_revoked" : "approval_invalid");
  if (!profile?.time_zone) return pause("time_zone_missing");
  const today = localMoment(profile.time_zone, at.getTime()).date;
  if (prospect.due > today || !mayStartSend({
    timeZone: profile.time_zone, nowMs: at.getTime(), windowStartMin: camp.window_start_min, windowEndMin: camp.window_end_min,
  })) return { kind: "skip" };
  const f = (await q1<{ first_day: string | null; today_total: number; today_campaign: number; last_attempt: Date | null }>(tx,
    `SELECT to_char(min(local_send_date) FILTER (WHERE status = ANY($3::text[])),'YYYY-MM-DD') AS first_day,
            (count(*) FILTER (WHERE status = ANY($3::text[]) AND local_send_date=$4::date))::int AS today_total,
            (count(*) FILTER (WHERE status = ANY($3::text[]) AND local_send_date=$4::date AND campaign_id=$5))::int AS today_campaign,
            max(attempt_started_at) FILTER (WHERE status = ANY($3::text[])) AS last_attempt
       FROM outreach_sends WHERE tenant_id=$1 AND mailbox_id=$2`,
    [tid, r.box.id, [...COUNTED_SEND_STATUSES], today, prospect.campaign_id]))!;
  const cap = warmupCap(!f.first_day || f.first_day > today ? today : f.first_day, today,
    Math.min(mb.daily_limit, r.cfg.mailboxDailyLimit), r.cfg.warmup);
  if (f.today_total >= cap || (f.last_attempt && at.getTime() - f.last_attempt.getTime() < r.cfg.minGapMs))
    return { kind: "stop_mailbox" };
  if (f.today_campaign >= Math.min(camp.daily_cap_per_mailbox, cap)) return { kind: "skip" };
  const addrErr = profileAddrProblem(profile);
  if (addrErr) return pause(addrErr);
  const stop = async (status: string): Promise<Gate> => {
    await stopProspect(tx, tid, prospect.id, status, at);
    stoppedEv(r, prospect.id, status);
    return { kind: "changed" };
  };
  const supStatus = await suppressionReason(tx, tid, prospect);
  if (supStatus) return stop(supStatus);
  const k = cand.next_step;
  const rendered = renderStep(await loadCampaignSteps(tx, tid, prospect.campaign_id), k, {
    firstName: prospect.first_name, company: prospect.company, industry: prospect.industry, opener: prospect.opener,
  });
  if (!rendered.ok || rendered.subject.length > RENDER_MAX_SUBJECT || rendered.body.length > RENDER_MAX_BODY) return stop("stopped");
  const prevRows = k === 1 ? [] : await qRows<{
    step_number: number; rfc_message_id: string | null; gmail_message_id: string; message_id_first_failed_at: Date | null;
  }>(tx, `SELECT step_number, rfc_message_id, gmail_message_id, message_id_first_failed_at FROM outreach_sends
    WHERE tenant_id=$1 AND prospect_id=$2 AND status='sent' AND step_number < $3 ORDER BY step_number`, [tid, prospect.id, k]);
  const prev = prevRows.find((s) => s.step_number === k - 1) ?? null;
  const earlier: Earlier = { references: prevRows.flatMap((s) => (s.rfc_message_id ? [s.rfc_message_id] : [])),
    inReplyTo: prev?.rfc_message_id ?? null,
    previous: prev ? { gmail_message_id: prev.gmail_message_id, first_failed_at: prev.message_id_first_failed_at } : null };
  if (!insert) return { kind: "ready", prospect, earlier, send: null };
  if (k > 1 && (earlier.inReplyTo === null || prospect.thread_id === null)) return { kind: "skip" };
  const unsubUrl = `${r.cfg.unsubscribeBaseUrl.replace(/\/+$/, "")}/`
    + signUnsubscribeToken(r.cfg.unsubscribeSecret, { tenantId: tid, deliveryId: insert.sendId });
  const body = appendFooter(rendered.body, buildFooter(
    { displayName: profile.display_name, legalName: profile.legal_name, postalAddress: profile.postal_address }, unsubUrl));
  if (body.length > 20_000) return stop("stopped");
  let raw: string;
  try {
    raw = buildRawMessage({ fromName: r.box.displayName, fromAddress: r.box.email, to: prospect.email, subject: rendered.subject, body,
      date: at, sendId: insert.sendId, unsubscribeUrl: unsubUrl,
      ...(k > 1 ? { inReplyTo: earlier.inReplyTo!, references: earlier.references } : {}) });
  } catch (err) { if (err instanceof MimeError) return stop("stopped"); throw err; }
  await tx.query(`INSERT INTO outreach_sends (tenant_id,id,campaign_id,prospect_id,mailbox_id,step_number,status,recipient_address,
      subject,body,local_send_date,attempt_started_at,history_id_before,created_at,updated_at)
    VALUES ($1,$2,$3,$4,$5,$6,'sending',$7,$8,$9,$10::date,$11,$12,$11,$11)`,
  [tid, insert.sendId, prospect.campaign_id, prospect.id, r.box.id, k, prospect.email, rendered.subject, body, today, at, mb.history_id]);
  return { kind: "ready", prospect, earlier, send: { raw,
    row: { id: insert.sendId, campaign_id: prospect.campaign_id, prospect_id: prospect.id, step_number: k, local_send_date: today } } };
}

async function stopUnavailable(r: Run, pid: string): Promise<void> {
  await r.leased((tx) => stopProspect(tx, r.tid, pid, "thread_unavailable", r.now()));
  stoppedEv(r, pid, "thread_unavailable");
}
async function checkFollowUp(r: Run, prospect: ProspectFacts, earlier: Earlier): Promise<boolean> {
  const thId = prospect.thread_id;
  const msgs = thId ? await r.call((s) => r.gmail.getThreadHeaders(r.box.accessToken, thId, INBOUND_HEADER_NAMES, { signal: s })) : null;
  if (!msgs) { await stopUnavailable(r, prospect.id); return false; }
  const inbound = await loadInbound(r);
  const ref = inbound.byId.get(prospect.id);
  if (ref) for (const m of msgs) {
    const msg = { id: m.id, threadId: m.threadId, labelIds: m.labelIds, headers: m.headers };
    const cls = classifyMsg(msg, inbound.context);
    if ((cls.kind === "reply" || cls.kind === "owner_reply" || cls.kind === "bounce") && cls.prospectId === prospect.id) {
      const stopStatus = STOP_STATUS[cls.kind];
      await applyInbound(r, msg, cls, ref);
      await r.leased((tx) => stopProspect(tx, r.tid, prospect.id, stopStatus, r.now()));
      return false;
    }
  }
  if (earlier.inReplyTo !== null) return true;
  if (!earlier.previous) return false;
  try {
    const id = (await readHdrs(r, earlier.previous.gmail_message_id, ["Message-ID"]))?.headers["message-id"];
    if (id) { await markPrevSend(r, prospect.id, prospect.next_step! - 1, "rfc_message_id", id, r.now()); return true; }
  } catch (err) {
    if (err instanceof LostLease || needsReauth(err)) throw err;
    if (err instanceof OutOfTime) return false;
  }
  const at = r.now();
  if (!earlier.previous.first_failed_at)
    await markPrevSend(r, prospect.id, prospect.next_step! - 1, "message_id_first_failed_at", at, at);
  if (at.getTime() - (earlier.previous.first_failed_at ?? at).getTime() >= r.cfg.messageIdWaitMs) await stopUnavailable(r, prospect.id);
  return false;
}

async function settleFailure(r: Run, row: SendRow, pid: string, err: unknown): Promise<boolean> {
  const [status, reason, code, at] = [errorStatus(err), errorReason(err), errorCode(err), r.now()];
  const daily = status === 403 && reason === "dailylimitexceeded";
  const limited = isRateLimitError(status, reason) || daily;
  const reauth = !limited && needsReauth(err);
  const sendTo = status === 400 ? "rejected" : limited || reauth ? "not_sent" : "uncertain";
  const zone = daily ? (await r.deps.service((tx) => loadOutreachProfile(tx, r.tid)))?.time_zone ?? null : null;
  const until = new Date(daily ? (zone ? nextLocalMidnight(zone, at.getTime()) : at.getTime() + DAY) : at.getTime() + 900_000);
  await r.leased(async (tx) => {
    await closeSend(tx, r.tid, row.id, sendTo, code, at);
    if (status === 400) await stopProspect(tx, r.tid, pid, "invalid_address", at);
    else if (limited) await pauseMb(tx, r, until, daily ? "gmail_daily_limit" : "gmail_rate_limit", at);
    else if (reauth) await reauthTx(tx, r, at);
  });
  r.counts[sendTo === "rejected" ? "rejected" : sendTo === "not_sent" ? "notSent" : "uncertain"] += 1;
  if (daily) r.report({ kind: "outreach_gmail_daily_limit", tenantId: r.tid, mailboxId: r.box.id });
  else if (reauth) bump(r, "reauthorized", { kind: "outreach_mailbox_reauthorize", tenantId: r.tid, mailboxId: r.box.id, code });
  return status !== 400;
}

const commitSend = async (r: Run, cand: { id: string; next_step: number }): Promise<Gate> => {
  try { return await r.leased((tx) => gate(r, tx, cand, { sendId: r.deps.generateId() })); }
  catch (err) { if (pgErrCode(err) === "23505") return { kind: "skip" }; throw err; }
};
async function sendFromMailbox(r: Run): Promise<void> {
  if (!r.cfg.sendEnabled || !r.cfg.tenants.includes(r.tid)) return;
  const zone = (await r.deps.service((tx) => loadOutreachProfile(tx, r.tid)))?.time_zone;
  if (!zone) {
    await r.leased(async (tx) => {
      for (const { campaign_id } of await activeCampaigns(tx, r)) await pauseAndReport(r, tx, campaign_id, "time_zone_missing", r.now());
    });
    return;
  }
  const cands = await r.svcRows<{ id: string; next_step: number }>(
    `SELECT id, next_step FROM (SELECT p.id, p.next_step, p.next_due_on,
        row_number() OVER (PARTITION BY p.campaign_id ORDER BY (p.next_step > 1) DESC, p.next_due_on, p.id) AS rank
        FROM outreach_prospects p JOIN outreach_campaigns c ON c.tenant_id=p.tenant_id AND c.id=p.campaign_id
       WHERE p.tenant_id=$1 AND p.mailbox_id=$2 AND p.status='active' AND c.status='active' AND p.next_due_on <= $3::date
         AND NOT EXISTS (SELECT 1 FROM outreach_sends s WHERE s.tenant_id=p.tenant_id AND s.prospect_id=p.id
           AND s.step_number=p.next_step AND s.status IN ('sending','sent','uncertain','lost'))) q
      WHERE rank <= 25 ORDER BY rank, (next_step > 1) DESC, next_due_on, id LIMIT 60`,
    [r.tid, r.box.id, localMoment(zone, r.now().getTime()).date]);
  for (let attempts = 0, i = 0; i < cands.length; i += 1) {
    if (attempts >= r.cfg.sendsPerTick || r.timeLeft() < r.cfg.requestTimeoutMs) return;
    const cand = cands[i]!;
    if (cand.next_step > 1) {
      const first = await r.leased((tx) => gate(r, tx, cand, null));
      if (first.kind !== "ready") { if (first.kind === "stop_mailbox") return; continue; }
      if (!(await checkFollowUp(r, first.prospect, first.earlier))) continue;
      if (r.timeLeft() < r.cfg.requestTimeoutMs) return;
    }
    const chosen = await commitSend(r, cand);
    if (chosen.kind !== "ready" || !chosen.send) { if (chosen.kind === "stop_mailbox") return; continue; }
    const { row, raw } = chosen.send;
    const threadId = chosen.prospect.thread_id;
    let result;
    try {
      result = await r.call((s) => r.gmail.send(r.box.accessToken,
        { raw, ...(cand.next_step > 1 && threadId ? { threadId } : {}) }, { signal: s }), r.cfg.requestTimeoutMs);
    } catch (err) {
      if (err instanceof LostLease) throw err;
      if (err instanceof OutOfTime) {
        await r.leased((tx) => closeSend(tx, r.tid, row.id, "not_sent", "out_of_time", r.now()));
        r.counts.notSent += 1; return;
      }
      r.counts.sends += 1; attempts += 1;
      if (await settleFailure(r, row, chosen.prospect.id, err)) return;
      continue;
    }
    r.counts.sends += 1; attempts += 1;
    await r.leased((tx) => markSent(tx, r, row, { messageId: result.id, threadId: result.threadId, rfcMessageId: null }));
    r.counts.accepted += 1;
    await checkBounceRate(r, row.campaign_id);
    try {
      const id = (await readHdrs(r, result.id, ["Message-ID"]))?.headers["message-id"];
      if (id) await r.leased((tx) => tx.query(
        "UPDATE outreach_sends SET rfc_message_id=$3, updated_at=$4 WHERE tenant_id=$1 AND id=$2 AND rfc_message_id IS NULL",
        [r.tid, row.id, id, r.now()]));
    } catch (err) { if (err instanceof LostLease) throw err; }
  }
}

async function runStep(r: Run, name: string, work: () => Promise<boolean | void>): Promise<boolean> {
  try { const ok = (await work()) !== false; if (ok) r.counts.stepsSucceeded += 1; return ok; }
  catch (err) {
    if (err instanceof LostLease || err instanceof OutOfTime || needsReauth(err)) throw err;
    fail(r, name, reportText(errorCode(err)));
    return false;
  }
}

export function createOutreachWorker(deps: OutreachWorkerDeps): OutreachWorker {
  const cfg = outreachWorkerConfigSchema.parse(deps.config);
  return {
    async runOnce() {
      const counts = emptyCounts();
      const deadline = deps.clock.now().getTime() + cfg.runBudgetMs;
      const [report, now] = [(e: OutreachReport) => safeReport(deps.report, e), () => deps.clock.now()];
      const timeLeft = () => deadline - now().getTime();
      if (cfg.tenants.length === 0) return counts;
      const leaseToken = deps.generateId();
      const leased = await deps.service((tx) => qRows<LeasedRow>(tx,
        `UPDATE outreach_mailboxes SET lease_token=$1, lease_expires_at=$2, last_attempt_at=$3, updated_at=$3
          WHERE (tenant_id, id) IN (SELECT tenant_id, id FROM outreach_mailboxes
             WHERE status='active' AND tenant_id = ANY($4::uuid[]) AND (lease_expires_at IS NULL OR lease_expires_at <= $3)
             ORDER BY last_attempt_at NULLS FIRST, tenant_id, id LIMIT $5 FOR UPDATE SKIP LOCKED)
          RETURNING tenant_id, id, email, display_name, sealed_refresh_token, daily_limit`,
        [leaseToken, new Date(now().getTime() + cfg.leaseMs), now(), cfg.tenants, cfg.mailboxesPerRun]));
      for (const row of leased) {
        const box: Box = { tenantId: row.tenant_id, id: row.id, email: row.email, displayName: row.display_name,
          leaseToken, dailyLimit: row.daily_limit, accessToken: "" };
        const r: Run = {
          cfg, deps, gmail: deps.gmail, counts, box, tid: box.tenantId, now, timeLeft, report,
          svcRows: (sql, p = []) => deps.service((tx) => qRows(tx, sql, p)),
          svc1: (sql, p = []) => deps.service((tx) => q1(tx, sql, p)),
          leased: (work) => deps.service(async (tx) => {
            if (!(await q1(tx, `SELECT 1 FROM outreach_mailboxes WHERE tenant_id=$1 AND id=$2 AND lease_token=$3
              AND lease_expires_at > $4 AND status='active' FOR UPDATE`, [box.tenantId, box.id, leaseToken, now()])))
              throw new LostLease();
            return work(tx);
          }),
          async call(work, timeoutMs = cfg.requestTimeoutMs) {
            const left = timeLeft();
            if (left <= 0) throw new OutOfTime();
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), Math.max(1, Math.min(timeoutMs, left)));
            try { return await work(controller.signal); } finally { clearTimeout(timer); }
          },
        };
        counts.mailboxes += 1;
        try {
          if (timeLeft() <= 0) { deadlineHit(r); continue; }
          const rt = row.sealed_refresh_token
            ? openRefreshToken(cfg.privateKey, { tenantId: r.tid, connectionId: box.id }, row.sealed_refresh_token) : null;
          if (!rt) { fail(r, "open_token", row.sealed_refresh_token === null ? "no_sealed_token" : "token_not_opened"); continue; }
          box.accessToken = (await r.call((s) => deps.oauth.refreshAccessToken(rt, { signal: s }))).accessToken;
          const settled = await runStep(r, "settle", () => settleOpenAttempts(r));
          const caughtUp = await runStep(r, "inbound", () => pollInbound(r));
          if (cfg.sendEnabled && settled && caughtUp) await runStep(r, "send", () => sendFromMailbox(r));
          await runStep(r, "bounce_rate", async () => {
            for (const { campaign_id } of await deps.service((tx) => activeCampaigns(tx, r))) await checkBounceRate(r, campaign_id);
          });
        } catch (err) {
          if (err instanceof LostLease) bump(r, "lostLeases", { kind: "outreach_lost_lease", tenantId: r.tid, mailboxId: box.id });
          else if (err instanceof OutOfTime) deadlineHit(r);
          else if (needsReauth(err)) {
            try {
              await r.leased((tx) => reauthTx(tx, r, now()));
              bump(r, "reauthorized", { kind: "outreach_mailbox_reauthorize", tenantId: r.tid, mailboxId: box.id, code: errorCode(err) });
            } catch (e2) { if (!(e2 instanceof LostLease)) throw e2; counts.lostLeases += 1; }
          } else fail(r, "mailbox", reportText(errorCode(err)));
        } finally {
          await deps.service((tx) => mbSet(tx, r, "lease_token=NULL, lease_expires_at=NULL", [leaseToken], " AND lease_token=$3"))
            .catch(() => undefined);
        }
      }
      const done = await deps.service((tx) => tx.query(
        `UPDATE outreach_campaigns c SET status='completed', updated_at=$2
          WHERE c.tenant_id = ANY($1::uuid[]) AND c.status='active'
            AND NOT EXISTS (SELECT 1 FROM outreach_prospects p WHERE p.tenant_id=c.tenant_id AND p.campaign_id=c.id
              AND p.status IN ('pending','active'))`, [cfg.tenants, now()]));
      counts.campaignsCompleted += done.rowCount ?? 0;
      return counts;
    },
  };
}
