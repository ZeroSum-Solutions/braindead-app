// OS-22: tenant-scoped outreach reads (never returns tokens, cursors or leases).
import {
  OUTREACH_PROSPECT_STATUSES, type ListOutreachProspectsQuery, type OutreachCampaignDetail,
  type OutreachCampaignRecord, type OutreachMailboxRecord, type OutreachProspectPage,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { decodeCursor, encodeCursor } from "../reads/cursor.js";
import {
  CAMPAIGN_COLUMNS, campaignMailboxIds, campaignRecord, loadCampaign, loadCampaignSteps,
  MAILBOX_COLUMNS, PROSPECT_COLUMNS, prospectRecord, q1, qRows,
  type CampaignRow, type MailboxRow, type ProspectRow,
} from "./records.js";
import { localMoment } from "./schedule.js";

export const COUNTED_SEND_STATUSES = Object.freeze(["sending", "sent", "uncertain", "lost"] as const);
export const PROSPECT_FILTER_STATUSES = OUTREACH_PROSPECT_STATUSES;
export async function tenantToday(tx: Transaction, tenantId: string, now: Date): Promise<string> {
  const row = await q1<{ time_zone: string | null }>(tx, "SELECT time_zone FROM business_profiles WHERE tenant_id=$1", [tenantId]);
  return localMoment(row?.time_zone ?? "UTC", now.getTime()).date;
}
async function sendsToday(tx: Transaction, tid: string, today: string, mbIds: readonly string[]) {
  const counts = new Map<string, number>(mbIds.map((id) => [id, 0]));
  if (mbIds.length === 0) return counts;
  const rows = await qRows<{ mailbox_id: string; n: number }>(tx,
    `SELECT mailbox_id, count(*)::int AS n FROM outreach_sends
      WHERE tenant_id=$1 AND mailbox_id = ANY($2::uuid[]) AND local_send_date=$3::date AND status = ANY($4::text[])
      GROUP BY mailbox_id`, [tid, mbIds, today, COUNTED_SEND_STATUSES]);
  for (const r of rows) counts.set(r.mailbox_id, r.n);
  return counts;
}
export async function listOutreachCampaigns(tx: Transaction, tid: string): Promise<OutreachCampaignRecord[]> {
  const rows = await qRows<CampaignRow>(tx,
    `SELECT ${CAMPAIGN_COLUMNS} FROM outreach_campaigns WHERE tenant_id=$1 ORDER BY created_at DESC, id LIMIT 200`, [tid]);
  const links = new Map<string, string[]>();
  if (rows.length > 0) {
    for (const l of await qRows<{ campaign_id: string; mailbox_id: string }>(tx,
      `SELECT campaign_id, mailbox_id FROM outreach_campaign_mailboxes
        WHERE tenant_id=$1 AND campaign_id = ANY($2::uuid[]) ORDER BY mailbox_id`, [tid, rows.map((r) => r.id)]))
      links.set(l.campaign_id, [...(links.get(l.campaign_id) ?? []), l.mailbox_id]);
  }
  return rows.map((r) => campaignRecord(r, links.get(r.id) ?? []));
}
export async function getOutreachCampaign(
  tx: Transaction, tid: string, id: string, now: Date,
): Promise<OutreachCampaignDetail | null> {
  const row = await loadCampaign(tx, tid, id);
  if (!row) return null;
  const [mailboxIds, steps] = [await campaignMailboxIds(tx, tid, id), await loadCampaignSteps(tx, tid, id)];
  const countRows = await qRows<{ status: string; n: number }>(tx,
    "SELECT status, count(*)::int AS n FROM outreach_prospects WHERE tenant_id=$1 AND campaign_id=$2 GROUP BY status", [tid, id]);
  const perMb = await sendsToday(tx, tid, await tenantToday(tx, tid, now), mailboxIds);
  return {
    campaign: campaignRecord(row, mailboxIds),
    steps: steps.map((s) => ({ stepNumber: s.step_number, delayBusinessDays: s.delay_business_days,
      subject: s.subject, body: s.body })),
    prospectCounts: Object.fromEntries(countRows.map((c) => [c.status, c.n])),
    sendsToday: mailboxIds.map((mailboxId) => ({ mailboxId, count: perMb.get(mailboxId) ?? 0 })),
  };
}
export async function listOutreachProspects(
  tx: Transaction, tid: string, cid: string, query: ListOutreachProspectsQuery,
): Promise<OutreachProspectPage | null> {
  if (!(await q1(tx, "SELECT 1 FROM outreach_campaigns WHERE tenant_id=$1 AND id=$2", [tid, cid]))) return null;
  const cursor = decodeCursor("outreach.prospects", { cursor: query.cursor, offset: 0 });
  const rows = await qRows<ProspectRow>(tx,
    `SELECT ${PROSPECT_COLUMNS} FROM outreach_prospects WHERE tenant_id=$1 AND campaign_id=$2
       AND ($3::text IS NULL OR status=$3) ${cursor ? "AND (email > $5::text OR (email = $5::text AND id > $6::uuid))" : ""}
      ORDER BY email, id LIMIT $4`, [tid, cid, query.status ?? null, query.limit + 1, ...(cursor ?? [])]);
  const items = rows.slice(0, query.limit);
  const last = items.at(-1);
  return { items: items.map(prospectRecord), limit: query.limit, offset: 0, nextOffset: null,
    nextCursor: rows.length > query.limit && last ? encodeCursor("outreach.prospects", [last.email, last.id]) : null };
}
export async function listOutreachMailboxes(tx: Transaction, tid: string, now: Date): Promise<OutreachMailboxRecord[]> {
  const rows = await qRows<MailboxRow>(tx, `SELECT ${MAILBOX_COLUMNS} FROM outreach_mailboxes WHERE tenant_id=$1 ORDER BY email`, [tid]);
  const counts = await sendsToday(tx, tid, await tenantToday(tx, tid, now), rows.map((r) => r.id));
  return rows.map((r) => ({ id: r.id, email: r.email, displayName: r.display_name, status: r.status,
    pausedUntil: r.paused_until?.toISOString() ?? null, dailyLimit: r.daily_limit, sendsToday: counts.get(r.id) ?? 0 }));
}
