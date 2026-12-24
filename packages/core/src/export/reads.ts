// data-export.md EX-1..EX-3, EX-6, EX-7: one page of one export file. Every column is named here and in EXPORT_COLUMNS.
import * as C from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { actionLogAfter, idPage, serviceActors } from "../actions/log.js";
import { approvalStanding } from "../approvals/index.js";
import { getBusinessProfile } from "../business/index.js";
import { qAll, qFirst } from "../common.js";
import { isVoiceGrant, usableEmail } from "../delivery/policy.js";
import { derivedId } from "../edge/ids.js";

/** Rows a page holds: small enough that the longest texts keep a response under 4.5 MB. */
export const EXPORT_PAGE_SIZES: Readonly<Record<Exclude<C.ExportFile, "company-facts">, number>> = Object.freeze({
  contacts: 500, deals: 500, bookings: 200, replies: 100, approvals: 100, actions: 500,
});
export interface ExportScope { readonly after: string | null; readonly until: Date }
interface Reader extends ExportScope { readonly tx: Transaction; readonly tenantId: string; readonly now: Date; readonly people: People }
type People = Awaited<ReturnType<typeof loadPeople>>;
type Cells<F extends C.ExportFile> = { [K in keyof C.ExportRow<F>]: C.ExportCell | Date };

/** EX-2: a member by email, an agent, seat or service by name, anyone else by ID. */
async function loadPeople(tx: Transaction, tenantId: string) {
  const services = await serviceActors(tx, tenantId);
  const members = await qAll<{ id: string; user_id: string | null; email: string }>(tx,
    "SELECT id,user_id,email FROM tenant_members WHERE tenant_id=$1", [tenantId]);
  const byUser = new Map(members.map((m) => [m.user_id, m.email])), byMember = new Map(members.map((m) => [m.id, m.email]));
  const label = (s: { kind: string; name: string }) => `${s.kind}:${s.name}`;
  // Services that GET /v1/actions has no name for (`inboundEmailActorId`, and connections.md C-34, which revokes approvals and
  // writes no action). A bare ID would read as a former member.
  const system = (part: string, name: string): [string, string] => [derivedId(tenantId, part, "actor"), label({ kind: "system", name })];
  const names = new Map([system("inbound-email", "inbound_email"), system("shopify-order-erasure", "shopify_order_erasure")]);
  for (const [id, s] of services) names.set(id, label({ kind: s.kind, name: s.kind === "agent" ? s.agent : s.kind === "seat" ? s.seat : s.name }));
  return {
    services, user: (id: string | null) => id === null ? null : byUser.get(id) ?? names.get(id) ?? id,
    member: (id: string | null) => id === null ? null : byMember.get(id) ?? id,
  };
}
/** EX-6, EX-7: keyset page in ID order over rows created at or before the start; `t` is the file's own table, `table`. */
const pageOf = <T extends object>(r: Reader, sql: string, limit: number, table: string, madeAt?: string) => qAll<T & { id: string }>(r.tx,
  `${sql} WHERE t.tenant_id=$1 AND t.id IN (${idPage(table, madeAt)}) ORDER BY t.id`, [r.tenantId, r.after, r.until, limit]);

const CONTACTS = `SELECT t.id,t.display_name,t.normalized_email,t.e164_phone,t.created_at,t.updated_at,
  e.status::text AS email_status,e.source AS email_source,e.recorded_at AS email_at,
  s.status::text AS sms_status,s.source AS sms_source,s.recorded_at AS sms_at,x.reason AS email_stop,y.reason AS sms_stop
  FROM crm_contacts t
  LEFT JOIN crm_contact_consent e ON e.tenant_id=t.tenant_id AND e.contact_id=t.id AND e.channel='email'
  LEFT JOIN crm_contact_consent s ON s.tenant_id=t.tenant_id AND s.contact_id=t.id AND s.channel='sms'
  LEFT JOIN suppressions x ON x.tenant_id=t.tenant_id AND x.channel='email' AND x.address=t.normalized_email
  LEFT JOIN suppressions y ON y.tenant_id=t.tenant_id AND y.channel='sms' AND y.address=t.e164_phone`;
interface ContactCols {
  display_name: string | null; normalized_email: string | null; e164_phone: string | null; created_at: Date; updated_at: Date;
  email_status: string | null; email_source: string | null; email_at: Date | null; email_stop: string | null;
  sms_status: string | null; sms_source: string | null; sms_at: Date | null; sms_stop: string | null;
}
/** A phone-call consent is stored as `twilio-voice:<call ID>`; the provider's ID stays out (EX-3). */
const consentSource = (source: string | null) => isVoiceGrant(source) ? "twilio-voice" : source;
async function contacts(r: Reader, limit: number): Promise<Cells<"contacts">[]> {
  return (await pageOf<ContactCols>(r, CONTACTS, limit, "crm_contacts")).map((c) => ({
    id: c.id, name: c.display_name, email: usableEmail(c.normalized_email), phone: c.e164_phone,
    emailConsent: c.email_status, emailConsentSource: consentSource(c.email_source), emailConsentAt: c.email_at,
    smsConsent: c.sms_status, smsConsentSource: consentSource(c.sms_source), smsConsentAt: c.sms_at,
    emailStopped: c.email_stop, smsStopped: c.sms_stop, createdAt: c.created_at, updatedAt: c.updated_at,
  }));
}
const DEALS = `SELECT t.id,t.contact_id,c.display_name AS contact_name,t.title,p.name AS pipeline,s.name AS stage,s.outcome,
  t.value_minor::text AS value_minor,t.currency,t.lead_source,t.won_at,t.created_at,t.updated_at FROM crm_deals t
  LEFT JOIN crm_contacts c ON c.tenant_id=t.tenant_id AND c.id=t.contact_id
  LEFT JOIN crm_pipelines p ON p.tenant_id=t.tenant_id AND p.id=t.pipeline_id
  LEFT JOIN crm_stages s ON s.tenant_id=t.tenant_id AND s.id=t.stage_id`;
interface DealCols {
  contact_id: string; contact_name: string | null; title: string; pipeline: string; stage: string; outcome: string;
  value_minor: string | null; currency: string | null; lead_source: string | null; won_at: Date | null; created_at: Date; updated_at: Date;
}
async function deals(r: Reader, limit: number): Promise<Cells<"deals">[]> {
  return (await pageOf<DealCols>(r, DEALS, limit, "crm_deals")).map((d) => ({
    id: d.id, contactId: d.contact_id, contactName: d.contact_name, title: d.title, pipeline: d.pipeline, stage: d.stage,
    stageOutcome: d.outcome, valueMinor: d.value_minor === null ? null : Number(d.value_minor), currency: d.currency,
    leadSource: d.lead_source, wonAt: d.won_at, createdAt: d.created_at, updatedAt: d.updated_at,
  }));
}
/** A website booking's customer comes from its request, an owner's booking from its link (booking-customer.md BC-6). */
const BOOKINGS = `SELECT t.id,b.name AS resource,b.time_zone,t.starts_at,t.ends_at,t.status,t.source,t.outcome,t.cancelled_at,
  t.cancel_reason,t.created_at,c.id AS contact_id,c.display_name,c.normalized_email,c.e164_phone,
  i.submitted_name,i.submitted_email,i.submitted_phone,i.notes FROM bookings t
  LEFT JOIN booking_resources b ON b.tenant_id=t.tenant_id AND b.id=t.resource_id
  LEFT JOIN intake_items i ON i.tenant_id=t.tenant_id AND i.id=t.intake_item_id
  LEFT JOIN booking_contacts l ON l.tenant_id=t.tenant_id AND l.booking_id=t.id
  LEFT JOIN crm_contacts c ON c.tenant_id=t.tenant_id AND c.id=CASE WHEN i.contact_id IS NULL THEN l.contact_id ELSE i.contact_id END`;
interface BookingCols {
  resource: string | null; time_zone: string; starts_at: Date; ends_at: Date; status: string; source: string; outcome: string | null;
  cancelled_at: Date | null; cancel_reason: string | null; created_at: Date; contact_id: string | null; display_name: string | null;
  normalized_email: string | null; e164_phone: string | null; submitted_name: string | null; submitted_email: string | null;
  submitted_phone: string | null; notes: string | null;
}
async function bookings(r: Reader, limit: number): Promise<Cells<"bookings">[]> {
  return (await pageOf<BookingCols>(r, BOOKINGS, limit, "bookings")).map((b) => ({
    id: b.id, resource: b.resource, timeZone: b.time_zone, startsAt: b.starts_at, endsAt: b.ends_at, status: b.status,
    source: b.source, outcome: b.outcome, customerContactId: b.contact_id, customerName: b.display_name ?? b.submitted_name,
    customerEmail: usableEmail(b.normalized_email) ?? usableEmail(b.submitted_email), customerPhone: b.e164_phone ?? b.submitted_phone,
    customerNotes: b.notes, cancelledAt: b.cancelled_at, cancelReason: b.cancel_reason, createdAt: b.created_at,
  }));
}
/** A delivery gives its final reason only: its body and request hold signed links (EX-3). */
const REPLIES = `SELECT t.id,t.contact_id,c.display_name AS contact_name,t.channel,t.subject,t.body,t.status,t.drafted_by,t.approved_by,
  t.created_at,t.approved_at,t.discarded_at,t.settled_at,CASE WHEN t.status='failed' THEN d.final_reason END AS failure FROM inbox_replies t
  LEFT JOIN crm_contacts c ON c.tenant_id=t.tenant_id AND c.id=t.contact_id
  LEFT JOIN message_deliveries d ON d.tenant_id=t.tenant_id AND d.message_id=t.id`;
interface ReplyCols {
  contact_id: string; contact_name: string | null; channel: string; subject: string; body: string; status: string;
  drafted_by: string; approved_by: string | null; created_at: Date; approved_at: Date | null; discarded_at: Date | null;
  settled_at: Date | null; failure: string | null;
}
async function replies(r: Reader, limit: number): Promise<Cells<"replies">[]> {
  return (await pageOf<ReplyCols>(r, REPLIES, limit, "inbox_replies")).map((m) => ({
    id: m.id, contactId: m.contact_id, contactName: m.contact_name, channel: m.channel, subject: m.subject, body: m.body, status: m.status,
    draftedBy: r.people.user(m.drafted_by), approvedBy: r.people.user(m.approved_by), createdAt: m.created_at,
    approvedAt: m.approved_at, discardedAt: m.discarded_at, settledAt: m.settled_at, failureReason: m.failure,
  }));
}
/** The payload is free JSON and can name a secret: only the address a reply was bound to leaves it (EX-3). */
const APPROVALS = `SELECT t.id,t.action_type,t.target_type,t.target_id,t.summary,t.status,t.requested_by,t.requested_at,t.expires_at,
  t.decided_by,t.decided_at,t.decision_note,t.revoked_by,t.revoked_at,t.revoke_note,x.id AS executed_action_id,
  CASE WHEN t.action_type='inbox.reply.send' AND r.id IS NOT NULL AND jsonb_typeof(t.payload->'destination')='string'
    THEN t.payload->>'destination' END AS send_to FROM approvals t
  LEFT JOIN actions x ON x.tenant_id=t.tenant_id AND x.approval_reference IS NOT NULL AND ((x.approval_reference->>'id')::uuid)=t.id
  LEFT JOIN inbox_replies r ON r.tenant_id=t.tenant_id AND r.id=t.target_id AND t.target_type='inbox_reply'`;
interface ApprovalCols {
  action_type: string; target_type: string; target_id: string; summary: string; status: C.ApprovalStatus; requested_by: string;
  requested_at: Date; expires_at: Date; decided_by: string | null; decided_at: Date | null; decision_note: string | null;
  revoked_by: string | null; revoked_at: Date | null; revoke_note: string | null; executed_action_id: string | null; send_to: string | null;
}
async function approvals(r: Reader, limit: number): Promise<Cells<"approvals">[]> {
  return (await pageOf<ApprovalCols>(r, APPROVALS, limit, "approvals", "requested_at")).map((a) => ({
    id: a.id, actionType: a.action_type, targetType: a.target_type, targetId: a.target_id, summary: a.summary,
    status: approvalStanding(a, r.now), requestedBy: r.people.user(a.requested_by), requestedAt: a.requested_at, expiresAt: a.expires_at,
    decidedBy: r.people.user(a.decided_by), decidedAt: a.decided_at, decisionNote: a.decision_note, revokedBy: r.people.user(a.revoked_by),
    revokedAt: a.revoked_at, revokeNote: a.revoke_note, sendTo: a.send_to, executedActionId: a.executed_action_id,
  }));
}
async function actions(r: Reader, limit: number): Promise<Cells<"actions">[]> {
  return (await actionLogAfter(r.tx, r.tenantId, { ...r, limit }, r.people.services, r.now)).map(({ actorId, entry }) => ({
    id: entry.id, createdAt: entry.createdAt, actionType: entry.actionType, actor: r.people.user(actorId),
    targetType: entry.target.type, targetId: entry.target.id, approvalId: entry.approval?.id ?? null,
    approvalStatus: entry.approval?.status ?? null, outcome: entry.outcome,
  }));
}
/** One row per fact that is set, per service, per weekday and per policy; unset facts have no row. */
function factRows(p: C.BusinessProfile, member: People["member"]): Cells<"company-facts">[] {
  const row = (fact: string, label: string | null, value: string | null | undefined, mark?: Pick<C.FactMark, "setBy" | "setAt">) =>
    value == null ? [] : [{ fact, label, value, setBy: member(mark?.setBy ?? null), setAt: mark?.setAt ?? null }];
  const m = p.factMarks;
  return [
    ...row("displayName", null, p.displayName, m.displayName), ...row("legalName", null, p.legalName),
    ...row("phone", null, p.phoneE164), ...row("timeZone", null, p.timeZone, m.timeZone), ...row("currency", null, p.currency),
    ...(["line1", "line2", "city", "region", "postalCode", "country"] as const).flatMap((k) => row("address", k, p.postalAddress?.[k])),
    ...row("description", null, p.description, m.description), ...row("tone", null, p.tone, m.tone),
    ...p.services.flatMap((s) => row("service", null, s, m.services)),
    ...C.WEEKDAYS.flatMap((d) => row("hours", d, p.hours && (p.hours[d] ? `${p.hours[d].open}-${p.hours[d].close}` : "closed"), m.hours)),
    ...p.policies.flatMap((x) => row("policy", x.title, x.text, x)),
  ];
}
const PAGED = { contacts, deals, bookings, replies, approvals, actions };
/** EX-2: exactly the listed columns, in order; a cell nobody listed cannot leave. */
const toRow = <F extends C.ExportFile>(file: F, cells: Cells<F>): C.ExportPage["items"][number] =>
  Object.fromEntries(C.EXPORT_COLUMNS[file].map((k) => {
    const v = (cells as Record<string, C.ExportCell | Date>)[k] ?? null;
    return [k, v instanceof Date ? v.toISOString() : v];
  }));
export async function readExportPage(
  tx: Transaction, tenantId: string, file: C.ExportFile, scope: ExportScope, now: Date,
): Promise<C.ExportPage> {
  const people = await loadPeople(tx, tenantId);
  if (file === "company-facts") {
    const rows = factRows(await getBusinessProfile(tx, tenantId), people.member);
    return { file, items: rows.map((r) => toRow(file, r)), nextAfter: null };
  }
  const size = EXPORT_PAGE_SIZES[file], reader = { ...scope, tx, tenantId, now, people };
  const rows = await PAGED[file](reader, size + 1), items = rows.slice(0, size).map((r) => toRow(file, r as Cells<typeof file>));
  return { file, items, nextAfter: rows.length > size ? items.at(-1)!.id as string : null };
}
/** EX-4: rows per file at the start; the export's own action is about to be the last of the log. */
export async function countExportRows(tx: Transaction, tenantId: string, until: Date): Promise<Record<C.ExportFile, number>> {
  const n = (table: string, madeAt = "created_at") => `(SELECT count(*) FROM ${table} WHERE tenant_id=$1 AND ${madeAt}<=$2)::int`;
  const c = (await qFirst<Record<"contacts" | "deals" | "bookings" | "replies" | "approvals" | "actions", number>>(tx,
    `SELECT ${n("crm_contacts")} AS contacts,${n("crm_deals")} AS deals,${n("bookings")} AS bookings,${n("inbox_replies")} AS replies,
      ${n("approvals", "requested_at")} AS approvals,${n("actions")} AS actions`, [tenantId, until]))!;
  const facts = factRows(await getBusinessProfile(tx, tenantId), () => null).length;
  return { ...c, "company-facts": facts, actions: c.actions + 1 };
}
