// Templated agent kinds' actions (agents.md G-14, G-19, G-20; approvals.md A-15, A-16).
import {
  Conflict, KIND_RUN_FINISH_ACTION, KIND_RUN_START_ACTION, KIND_SKIP_ACTION, MESSAGE_SEND_REQUESTED,
  REMINDER_QUEUE_ACTION, REVIEW_QUEUE_ACTION, TEMPLATE_VARIABLES, TenantDenied, ValidationFailed,
  agentKindConfigSchemas, finishKindRunCommandSchema, messageSendRequestedSchema, queueActionKind,
  reminderQueueCommandSchema, reviewQueueCommandSchema, skipKindCommandSchema, startKindRunCommandSchema,
  type FollowUpRun, type KindDecision, type Target, type TemplatedKind, type TemplatedSkipReason,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import type { ActionHandler } from "../actions/dispatch.js";
import { agentActorId, gate, loadControls, readGlobalKilled, type AgentControls } from "../agents/controls.js";
import { closeRunIfOpen, insertAgentRun } from "../agents/handlers.js";
import { loadRun } from "../agents/records.js";
import {
  DAY_MS, HOUR_MS, countSince, isUnique, qOne, qRows, recordSkip, requireOpenRun, resolveNewDecision, resolveRun,
} from "../agents/shared.js";
import { parseOrFail } from "../crm/rows.js";
import { consentBlock, usableEmail } from "../delivery/policy.js";
import { derivedId } from "../edge/ids.js";
import { renderedContent, requireStandingApproval } from "./store.js";

export interface TemplatedKindConfig { readonly bookingLink?: BookingLinkProvider }
export type BookingLinkProvider = (tx: Transaction, tenantId: string) => Promise<string | null>;
export const kindDecisionId = (tid: string, runId: string, bookingId: string) =>
  derivedId(tid, `agent:item:${runId}:${bookingId}`, "agent-decision");
export const queueMessageId = (tid: string, decisionId: string) => derivedId(tid, decisionId, "agent-message");

export interface BookingFact {
  readonly bookingId: string; readonly contactId: string;
  readonly startsAt: Date; readonly endsAt: Date; readonly timeZone: string;
}
interface FactRow { booking_id: string; contact_id: string; starts_at: Date; ends_at: Date; time_zone: string }
const fact = (r: FactRow): BookingFact =>
  ({ bookingId: r.booking_id, contactId: r.contact_id, startsAt: r.starts_at, endsAt: r.ends_at, timeZone: r.time_zone });
// B-43: review requests require explicit owner outcome = 'completed'.
const customerBookings = (kind: TemplatedKind) => `
  SELECT b.id AS booking_id, b.starts_at, b.ends_at, r.time_zone, coalesce(l.contact_id, i.contact_id) AS contact_id
    FROM bookings b JOIN booking_resources r ON r.tenant_id=b.tenant_id AND r.id=b.resource_id
    LEFT JOIN booking_contacts l ON l.tenant_id=b.tenant_id AND l.booking_id=b.id
    LEFT JOIN intake_items i ON i.tenant_id=b.tenant_id AND i.id=b.intake_item_id AND i.status IN ('new_contact','linked')
   WHERE b.tenant_id=$1 AND b.status='confirmed'${kind === "review_request" ? " AND b.outcome='completed'" : ""}`;

const lockBookingRow = (tx: Transaction, tid: string, bookingId: string) =>
  tx.query("SELECT 1 FROM bookings WHERE tenant_id=$1 AND id=$2 FOR SHARE", [tid, bookingId]);
export const loadBookingFact = async (tx: Transaction, tid: string, bookingId: string, kind: TemplatedKind) => {
  const r = await qOne<FactRow>(tx, `SELECT * FROM (${customerBookings(kind)} AND b.id=$2) f WHERE contact_id IS NOT NULL`,
    [tid, bookingId]);
  return r ? fact(r) : null;
};
export interface KindWindow { readonly timingHours: number; readonly lookbackDays?: number }
const windowBounds = (kind: TemplatedKind, now: Date, w: KindWindow): [Date, Date] =>
  kind === "appointment_reminder"
    ? [now, new Date(now.getTime() + w.timingHours * HOUR_MS)]
    : [new Date(now.getTime() - w.timingHours * HOUR_MS), new Date(now.getTime() - (w.lookbackDays ?? 7) * DAY_MS)];

export async function findKindCandidates(
  tx: Transaction, tid: string, kind: TemplatedKind, w: KindWindow, now: Date, limit: number, runId: string,
): Promise<BookingFact[]> {
  if (limit < 1) return [];
  const [a, b] = windowBounds(kind, now, w);
  const rem = kind === "appointment_reminder";
  return (await qRows<FactRow>(tx,
    `SELECT f.* FROM (${customerBookings(kind)}) f WHERE f.contact_id IS NOT NULL
        AND ${rem ? "f.starts_at > $2 AND f.starts_at <= $3" : "f.ends_at <= $2 AND f.ends_at >= $3"}
        AND NOT EXISTS (SELECT 1 FROM agent_decisions d WHERE d.tenant_id=$1 AND d.agent_kind='${kind}'
          AND d.subject_id=f.booking_id AND (d.outcome='queued' OR d.run_id=$4))
      ORDER BY (SELECT max(d.created_at) FROM agent_decisions d WHERE d.tenant_id=$1 AND d.agent_kind='${kind}'
        AND d.subject_id=f.booking_id) ASC NULLS FIRST, ${rem ? "f.starts_at" : "f.ends_at"}, f.booking_id LIMIT $5`,
    [tid, a, b, runId, limit])).map(fact);
}

export const firstName = (name: string | null) => [...((name ?? "").trim().split(/\s+/)[0] || "there")].slice(0, 60).join("");
const businessLabel = (name: string) => [...(name.replace(/\s+/g, " ").trim() || "our business")].slice(0, 120).join("");
export function localStart(startsAt: Date, timeZone: string): string {
  let zone = timeZone;
  try { new Intl.DateTimeFormat("en-US", { timeZone: zone }); } catch { zone = "UTC"; }
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone: zone, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", hour12: true,
  }).formatToParts(startsAt).map((part) => [part.type, part.value]));
  return `${p.weekday}, ${p.month} ${p.day} at ${p.hour}:${p.minute} ${p.dayPeriod}`.slice(0, 60);
}
export interface ValueInputs {
  readonly displayName: string | null; readonly businessName: string;
  readonly bookingLink: string | null; readonly reviewUrl: string | null;
}
export function kindValues(kind: TemplatedKind, b: BookingFact, i: ValueInputs): Record<string, string> {
  const all: Record<string, string> = {
    customer_first_name: firstName(i.displayName), business_name: businessLabel(i.businessName),
    booking_start_local: localStart(b.startsAt, b.timeZone),
    booking_link: i.bookingLink ?? "", review_link: i.reviewUrl ?? "",
  };
  return Object.fromEntries(TEMPLATE_VARIABLES[kind].map((n) => [n, all[n]!]));
}
export interface ContactFacts {
  display_name: string | null; email: string | null; phone: string | null;
  suppressed_email: boolean; suppressed_sms: boolean;
  consent_email: "granted" | "denied" | null; consent_sms: "granted" | "denied" | null;
  source_email: string | null; source_sms: string | null;
}
export async function computeKindValues(
  tx: Transaction, tid: string, kind: TemplatedKind, b: BookingFact, s: TemplatedSettings, bookingLink: string | null,
) {
  const contact = await qOne<ContactFacts>(tx,
    `SELECT c.display_name, c.normalized_email AS email, c.e164_phone AS phone,
       EXISTS (SELECT 1 FROM suppressions s WHERE s.tenant_id=c.tenant_id AND s.channel='email'
         AND s.address=c.normalized_email) AS suppressed_email,
       EXISTS (SELECT 1 FROM suppressions s WHERE s.tenant_id=c.tenant_id AND s.channel='sms'
         AND s.address=c.e164_phone) AS suppressed_sms,
       (SELECT k.status::text FROM crm_contact_consent k WHERE k.tenant_id=c.tenant_id
         AND k.contact_id=c.id AND k.channel='email') AS consent_email,
       (SELECT k.status::text FROM crm_contact_consent k WHERE k.tenant_id=c.tenant_id
         AND k.contact_id=c.id AND k.channel='sms') AS consent_sms,
       (SELECT k.source FROM crm_contact_consent k WHERE k.tenant_id=c.tenant_id
         AND k.contact_id=c.id AND k.channel='email') AS source_email,
       (SELECT k.source FROM crm_contact_consent k WHERE k.tenant_id=c.tenant_id
         AND k.contact_id=c.id AND k.channel='sms') AS source_sms
       FROM crm_contacts c WHERE c.tenant_id=$1 AND c.id=$2`, [tid, b.contactId]);
  if (!contact) return null;
  const businessName = (await qOne<{ name: string }>(tx, "SELECT name FROM tenants WHERE tenant_id=$1", [tid]))?.name ?? "";
  return { contact, values: kindValues(kind, b, { displayName: contact.display_name, businessName, bookingLink, reviewUrl: s.reviewUrl }) };
}
export interface TemplatedSettings {
  readonly maxSendsPerDay: number; readonly lookbackDays: number; readonly contactWindowDays: number;
  readonly reviewUrl: string | null; readonly timingHours: number;
}
export function templatedSettings(controls: AgentControls, kind: TemplatedKind): TemplatedSettings {
  const c = { ...agentKindConfigSchemas[kind].parse({}), ...(controls.config as object) } as
    Partial<Record<keyof TemplatedSettings, number | string>>;
  return {
    maxSendsPerDay: Number(c.maxSendsPerDay ?? 20), lookbackDays: Number(c.lookbackDays ?? 7),
    contactWindowDays: Number(c.contactWindowDays ?? 180),
    reviewUrl: typeof c.reviewUrl === "string" ? c.reviewUrl : null, timingHours: Number(c.timingHours ?? 24),
  };
}
export const queuedToday = (tx: Transaction, tid: string, kind: TemplatedKind, now: Date) =>
  countSince(tx, "SELECT count(*)::text AS n FROM agent_decisions WHERE tenant_id=$1 AND agent_kind=$2" +
    " AND outcome='queued' AND created_at > $3", [tid, kind, new Date(now.getTime() - DAY_MS)]);

interface DecisionRow {
  id: string; run_id: string; agent_kind: KindDecision["agentKind"]; subject_type: KindDecision["subjectType"];
  subject_id: string; contact_id: string | null; outcome: KindDecision["outcome"]; reason: string | null;
  message_id: string | null; approval_id: string | null; created_at: Date;
}
const DEC_COLS = "id, run_id, agent_kind, subject_type, subject_id, contact_id, outcome, reason, message_id, approval_id, created_at";
const mapDec = (r: DecisionRow): KindDecision => ({
  id: r.id, runId: r.run_id, agentKind: r.agent_kind, subjectType: r.subject_type, subjectId: r.subject_id,
  contactId: r.contact_id, outcome: r.outcome, reason: r.reason, messageId: r.message_id, approvalId: r.approval_id,
  createdAt: r.created_at.toISOString(),
});
export const loadKindDecision = async (tx: Transaction, tid: string, id: string) => {
  const r = await qOne<DecisionRow>(tx, `SELECT ${DEC_COLS} FROM agent_decisions WHERE tenant_id=$1 AND id=$2`, [tid, id]);
  return r ? mapDec(r) : null;
};
export async function loadKindRunDetail(tx: Transaction, tid: string, runId: string, kind: TemplatedKind) {
  const run = await loadRun(tx, tid, runId);
  if (!run || run.agent !== kind) return null;
  const decisions = (await qRows<DecisionRow>(tx,
    `SELECT ${DEC_COLS} FROM agent_decisions WHERE tenant_id=$1 AND run_id=$2 ORDER BY created_at, id`, [tid, runId])).map(mapDec);
  return { ...run, decisions };
}
export type KindRunDetail = NonNullable<Awaited<ReturnType<typeof loadKindRunDetail>>>;

export const STOP_REASONS: ReadonlySet<string> = new Set(["global_killed", "disabled", "tenant_killed", "quiet_hours", "daily_cap"]);
const resolveNewKindDecision = (tx: Transaction, t: Target) => resolveNewDecision(tx, t, "agent_decision", loadKindDecision);
const requireKindActor = (tid: string, actorId: string, kind: TemplatedKind) => {
  if (actorId !== agentActorId(tid, kind)) throw new TenantDenied();
};
const skipKind = (
  tx: Transaction, tid: string, reason: TemplatedSkipReason, now: Date,
  i: { decisionId: string; runId: string; agentKind: TemplatedKind; bookingId: string; contactId: string },
) => recordSkip(tx,
  `INSERT INTO agent_decisions (tenant_id, id, run_id, agent_kind, subject_type, subject_id, contact_id, outcome, reason, created_at)
   VALUES ($1,$2,$3,$4,'booking',$5,$6,'skipped',$7,$8)`,
  [tid, i.decisionId, i.runId, i.agentKind, i.bookingId, i.contactId, reason, now],
  (t) => loadKindDecision(t, tid, i.decisionId),
  "agent.kind.skipped", { runId: i.runId, decisionId: i.decisionId, agentKind: i.agentKind, reason });

const startKindRunHandler: ActionHandler = {
  resolveTarget: (tx, t) => resolveRun(tx, t, loadRun, "The run ID is already in use"),
  async handle({ tx, command, binding, now }) {
    const { payload: p } = parseOrFail(startKindRunCommandSchema, command);
    requireKindActor(binding.tenantId, binding.actorId, p.agentKind);
    const controls = await loadControls(tx, binding.tenantId, false, p.agentKind);
    let stop = gate(controls, await readGlobalKilled(tx, false), now);
    if (!stop && (await queuedToday(tx, binding.tenantId, p.agentKind, now)) >= templatedSettings(controls, p.agentKind).maxSendsPerDay)
      stop = "daily_cap";
    return insertAgentRun(tx, binding.tenantId, p.agentKind, p, stop, now);
  },
};
const finishKindRunHandler: ActionHandler = {
  resolveTarget: (tx, t) => resolveRun(tx, t, loadRun),
  async handle({ tx, command, binding, now }) {
    const { payload: p } = parseOrFail(finishKindRunCommandSchema, command);
    requireKindActor(binding.tenantId, binding.actorId, p.agentKind);
    return { result: (await closeRunIfOpen(tx, binding.tenantId, p.runId, p.agentKind, p.stopReason, now)).result as FollowUpRun };
  },
};
const skipKindHandler: ActionHandler = {
  resolveTarget: resolveNewKindDecision,
  async handle({ tx, command, binding, now }) {
    const { payload: p } = parseOrFail(skipKindCommandSchema, command);
    requireKindActor(binding.tenantId, binding.actorId, p.agentKind);
    await requireOpenRun(tx, binding.tenantId, p.runId, p.agentKind, "agent_decisions");
    await lockBookingRow(tx, binding.tenantId, p.bookingId);
    const b = await loadBookingFact(tx, binding.tenantId, p.bookingId, p.agentKind);
    if (!b || b.contactId !== p.contactId) throw new Conflict("Not a candidate", { reason: "not_a_candidate" });
    return skipKind(tx, binding.tenantId, p.reason, now, p);
  },
};

type QueuePayload = ReturnType<typeof reminderQueueCommandSchema.parse>["payload"];
/** G-19, G-20, A-15, A-16: lock global -> settings -> run -> booking_contacts -> booking -> approval -> template -> revision. */
function queueHandler(kind: TemplatedKind, parsePayload: (c: Parameters<ActionHandler["handle"]>[0]["command"]) => QueuePayload): ActionHandler {
  return {
    resolveTarget: resolveNewKindDecision,
    async handle({ tx, command, binding, clock, config }) {
      const p = parsePayload(command);
      const tid = binding.tenantId;
      requireKindActor(tid, binding.actorId, kind);
      if (p.messageId !== queueMessageId(tid, p.decisionId)) throw new ValidationFailed("The message ID does not match the decision");
      const globalKilled = await readGlobalKilled(tx, true);
      const controls = await loadControls(tx, tid, true, kind);
      await requireOpenRun(tx, tid, p.runId, kind, "agent_decisions");
      await tx.query("SELECT 1 FROM booking_contacts WHERE tenant_id=$1 AND booking_id=$2 FOR SHARE", [tid, p.bookingId]);
      await lockBookingRow(tx, tid, p.bookingId);
      const b = await loadBookingFact(tx, tid, p.bookingId, kind);
      if (!b || b.contactId !== p.contactId) throw new Conflict("Not a candidate", { reason: "not_a_candidate" });
      const ref = { decisionId: p.decisionId, runId: p.runId, agentKind: kind, bookingId: p.bookingId, contactId: p.contactId };
      const now = clock();
      const s = templatedSettings(controls, kind);
      const stop = gate(controls, globalKilled, now) ?? ((await queuedToday(tx, tid, kind, now)) >= s.maxSendsPerDay ? "daily_cap" : null);
      if (stop) return skipKind(tx, tid, stop, now, ref);

      const rev = await requireStandingApproval(tx, tid, kind, { approvalId: p.standingApprovalId, revisionId: p.templateRevisionId }, clock);
      const [lo, hi] = windowBounds(kind, now, { timingHours: rev.timing_hours, lookbackDays: s.lookbackDays });
      const inWin = kind === "appointment_reminder"
        ? b.startsAt.getTime() > lo.getTime() && b.startsAt.getTime() <= hi.getTime()
        : b.endsAt.getTime() <= lo.getTime() && b.endsAt.getTime() >= hi.getTime();
      if (!inWin) throw new Conflict("Not a candidate", { reason: "not_a_candidate" });
      if (await qOne(tx, "SELECT 1 FROM agent_decisions WHERE tenant_id=$1 AND agent_kind=$2 AND subject_id=$3 AND outcome='queued'",
        [tid, kind, p.bookingId])) throw new Conflict("A message is already queued for this booking", { reason: "already_queued" });

      const linkFn = (config as TemplatedKindConfig | undefined)?.bookingLink;
      const computed = await computeKindValues(tx, tid, kind, b, s, typeof linkFn === "function" ? await linkFn(tx, tid) : null);
      if (!computed) throw new TenantDenied();
      const { contact, values } = computed;
      if (Object.keys(p.values).length !== Object.keys(values).length || !Object.entries(values).every(([k, v]) => p.values[k] === v))
        throw new Conflict("The values changed", { reason: "values_changed" });
      const email = rev.channel === "email";
      const dest = email ? usableEmail(contact.email) : contact.phone;
      if ((p.destination ?? null) !== dest) throw new Conflict("The customer's address changed", { reason: "destination_changed" });
      if (!dest) return skipKind(tx, tid, "no_address", now, ref);
      const blk = consentBlock({
        channel: rev.channel, purpose: rev.purpose,
        consent: email ? contact.consent_email : contact.consent_sms,
        source: email ? contact.source_email : contact.source_sms,
        suppressed: email ? contact.suppressed_email : contact.suppressed_sms,
      });
      if (blk === "suppressed" || blk === "consent_denied" || blk === "consent_missing") return skipKind(tx, tid, blk, now, ref);
      if (kind === "review_request" && await qOne(tx,
        "SELECT 1 FROM agent_decisions WHERE tenant_id=$1 AND agent_kind=$2 AND contact_id=$3 AND outcome='queued' AND created_at > $4 LIMIT 1",
        [tid, kind, p.contactId, new Date(now.getTime() - s.contactWindowDays * DAY_MS)])) return skipKind(tx, tid, "contact_cap", now, ref);
      if (rev.variables.some((n) => (n === "booking_link" || n === "review_link") && values[n] === ""))
        return skipKind(tx, tid, "no_link", now, ref);

      const content = renderedContent(rev, values);
      const send = parseOrFail(messageSendRequestedSchema, { messageId: p.messageId, contactId: p.contactId,
        channel: rev.channel, purpose: rev.purpose, subject: content.subject, body: content.body, destination: dest });
      await tx.query(
        `INSERT INTO agent_decisions (tenant_id, id, run_id, agent_kind, subject_type, subject_id, contact_id,
           outcome, message_id, approval_id, created_at) VALUES ($1,$2,$3,$4,'booking',$5,$6,'queued',$7,$8,$9)`,
        [tid, p.decisionId, p.runId, kind, p.bookingId, p.contactId, p.messageId, p.standingApprovalId, now]);
      return { result: (await loadKindDecision(tx, tid, p.decisionId))!, event: { type: MESSAGE_SEND_REQUESTED, payload: { ...send } } };
    },
    mapError: (err) => isUnique(err, "agent_decisions_one_message")
      ? new Conflict("A message is already queued for this booking", { reason: "already_queued" })
      : isUnique(err, "agent_decisions_pkey") ? new Conflict("The decision ID is already in use", { reason: "id_in_use" }) : undefined,
  };
}

const reminderQueueHandler = queueHandler("appointment_reminder", (c) => parseOrFail(reminderQueueCommandSchema, c).payload);
const reviewQueueHandler = queueHandler("review_request", (c) => parseOrFail(reviewQueueCommandSchema, c).payload);
export const templatedKindHandlers: Readonly<Record<string, ActionHandler>> = Object.freeze({
  [KIND_RUN_START_ACTION]: startKindRunHandler, [KIND_RUN_FINISH_ACTION]: finishKindRunHandler,
  [KIND_SKIP_ACTION]: skipKindHandler, [REMINDER_QUEUE_ACTION]: reminderQueueHandler, [REVIEW_QUEUE_ACTION]: reviewQueueHandler,
});
export { queueActionKind };
