// OS-22: row shapes, mappers and shared query/mutation helpers (never selects tokens, cursors or leases).
import type { OutreachCampaignRecord, OutreachMailboxRecord, OutreachProspectRecord } from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { addressProblem, type PostalAddress } from "./templates.js";

export const CAMPAIGN_COLUMNS = "id,name,status,paused_reason,window_start_min,window_end_min,"
  + "daily_cap_per_mailbox,content_digest,activation_approval_id,activated_at,created_at,updated_at";
export const PROSPECT_COLUMNS = "id,campaign_id,mailbox_id,email,first_name,last_name,company,industry,opener,"
  + "website,status,next_step,to_char(next_due_on,'YYYY-MM-DD') AS next_due_on,stopped_at,created_at,updated_at";
export const MAILBOX_COLUMNS = "id,email,display_name,status,paused_until,daily_limit";

export interface CampaignRow {
  id: string; name: string; status: OutreachCampaignRecord["status"]; paused_reason: string | null;
  window_start_min: number; window_end_min: number; daily_cap_per_mailbox: number; content_digest: string;
  activation_approval_id: string | null; activated_at: Date | null; created_at: Date; updated_at: Date;
}
export interface ProspectRow {
  id: string; campaign_id: string; mailbox_id: string; email: string; first_name: string; last_name: string | null;
  company: string; industry: string | null; opener: string | null; website: string | null;
  status: OutreachProspectRecord["status"]; next_step: number | null; next_due_on: string | null;
  stopped_at: Date | null; created_at: Date; updated_at: Date;
}
export interface MailboxRow {
  id: string; email: string; display_name: string; status: OutreachMailboxRecord["status"];
  paused_until: Date | null; daily_limit: number;
}
export interface StepRow { step_number: number; delay_business_days: number; subject: string | null; body: string; }
export interface OutreachProfileRow {
  display_name: string; legal_name: string | null; time_zone: string | null; postal_address: PostalAddress | null;
}

export const codeText = (code: string, max = 100) => code.replace(/[^A-Za-z0-9_:.-]/g, "_").slice(0, max) || "unknown";
export const qRows = async <T = Record<string, unknown>>(tx: Transaction, sql: string, p: readonly unknown[] = []): Promise<T[]> =>
  (await tx.query(sql, p as unknown[])).rows as T[];
export const q1 = async <T = Record<string, unknown>>(tx: Transaction, sql: string, p: readonly unknown[] = []): Promise<T | null> =>
  ((await tx.query(sql, p as unknown[])).rows[0] as T | undefined) ?? null;

const clock = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
const loadRow = <T>(tx: Transaction, tbl: string, cols: string, tid: string, id: string, lock: boolean) =>
  q1<T>(tx, `SELECT ${cols} FROM ${tbl} WHERE tenant_id=$1 AND id=$2${lock ? " FOR UPDATE" : ""}`, [tid, id]);

export const loadCampaign = (tx: Transaction, tid: string, id: string, lock = false) =>
  loadRow<CampaignRow>(tx, "outreach_campaigns", CAMPAIGN_COLUMNS, tid, id, lock);
export const loadProspect = (tx: Transaction, tid: string, id: string, lock = false) =>
  loadRow<ProspectRow>(tx, "outreach_prospects", PROSPECT_COLUMNS, tid, id, lock);
export const loadCampaignSteps = (tx: Transaction, tid: string, cid: string) =>
  qRows<StepRow>(tx, `SELECT step_number, delay_business_days, subject, body FROM outreach_campaign_steps
    WHERE tenant_id=$1 AND campaign_id=$2 ORDER BY step_number`, [tid, cid]);
export const loadOutreachProfile = (tx: Transaction, tid: string, lock = false) =>
  q1<OutreachProfileRow>(tx, `SELECT display_name, legal_name, time_zone, postal_address FROM business_profiles
    WHERE tenant_id=$1${lock ? " FOR SHARE" : ""}`, [tid]);
export const campaignMailboxIds = async (tx: Transaction, tid: string, cid: string) =>
  (await qRows<{ mailbox_id: string }>(tx,
    "SELECT mailbox_id FROM outreach_campaign_mailboxes WHERE tenant_id=$1 AND campaign_id=$2 ORDER BY mailbox_id",
    [tid, cid])).map((r) => r.mailbox_id);
export const profileAddrProblem = (p: OutreachProfileRow) =>
  addressProblem({ displayName: p.display_name, legalName: p.legal_name, postalAddress: p.postal_address });

export const stopProspect = async (tx: Transaction, tid: string, pid: string, status: string, at: Date | string) =>
  (await tx.query(
    `UPDATE outreach_prospects SET status=$3, next_step=NULL, next_due_on=NULL, stopped_at=$4, updated_at=$4
      WHERE tenant_id=$1 AND id=$2 AND status IN ('pending','active')`, [tid, pid, status, at])).rowCount === 1;
export const pauseCampaign = async (tx: Transaction, tid: string, cid: string, reason: string, at: Date | string) =>
  (await tx.query(
    "UPDATE outreach_campaigns SET status='paused', paused_reason=$3, updated_at=$4 WHERE tenant_id=$1 AND id=$2 AND status='active'",
    [tid, cid, codeText(reason), at])).rowCount === 1;

export const campaignRecord = (r: CampaignRow, mailboxIds: readonly string[]): OutreachCampaignRecord => ({
  id: r.id, name: r.name, status: r.status, pausedReason: r.paused_reason,
  window: { start: clock(r.window_start_min), end: clock(r.window_end_min) },
  dailyCapPerMailbox: r.daily_cap_per_mailbox, contentDigest: r.content_digest, mailboxIds: [...mailboxIds],
  activationApprovalId: r.activation_approval_id, activatedAt: r.activated_at?.toISOString() ?? null,
  createdAt: r.created_at.toISOString(), updatedAt: r.updated_at.toISOString(),
});
export const prospectRecord = (r: ProspectRow): OutreachProspectRecord => ({
  id: r.id, campaignId: r.campaign_id, mailboxId: r.mailbox_id, email: r.email, firstName: r.first_name,
  lastName: r.last_name, company: r.company, industry: r.industry, opener: r.opener, website: r.website,
  status: r.status, nextStep: r.next_step, nextDueOn: r.next_due_on, stoppedAt: r.stopped_at?.toISOString() ?? null,
  createdAt: r.created_at.toISOString(), updatedAt: r.updated_at.toISOString(),
});
