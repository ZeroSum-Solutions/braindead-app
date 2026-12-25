// Sends one alert per waiting approval and phone (approvals.md A-19).
import { ROLE_PERMISSIONS, roleCan, type AlertMessage, type MemberRole } from "@zs/contracts";
import type { ScopedDatabase, Transaction } from "@zs/db";
import { qAll, safeReport } from "../common.js";
import type { PushAnswer, PushSender } from "./web-push.js";

export const ALERT_GAP_MS = 5 * 60_000, ALERT_ATTEMPTS = 3;
const DAY_SECONDS = 86_400, TENANTS_PER_RUN = 100;
const APPROVERS = (Object.keys(ROLE_PERMISSIONS) as MemberRole[]).filter((role) => roleCan(role, "approve"));

/** $1 now, $2 the roles that approve. */
const READY = `m.tenant_id=d.tenant_id AND m.id=d.member_id AND m.role::text=ANY($2) AND (d.last_message_at IS NULL OR d.last_message_at<=$1::timestamptz-interval '${ALERT_GAP_MS} milliseconds')`;
const WAITING = `a.tenant_id=d.tenant_id AND a.status='pending' AND a.expires_at>$1 AND a.requested_at>=d.enabled_at AND a.requested_by<>m.user_id
  AND NOT EXISTS (SELECT 1 FROM approval_alerts x WHERE x.tenant_id=a.tenant_id AND x.approval_id=a.id AND x.device_id=d.id
    AND (x.state<>'refused' OR x.attempts>=${ALERT_ATTEMPTS}))`;

/** Service role: the tenants with something to send, the longest waiting first. */
export const dueAlertTenants = async (tx: Transaction, now: Date): Promise<string[]> => (await qAll<{ tenant_id: string }>(tx,
  `SELECT d.tenant_id FROM alert_devices d JOIN tenant_members m ON ${READY}
    WHERE EXISTS (SELECT 1 FROM approvals a WHERE ${WAITING})
    GROUP BY d.tenant_id ORDER BY min(coalesce(d.last_message_at,d.enabled_at)),d.tenant_id LIMIT ${TENANTS_PER_RUN}`, [now, APPROVERS])).map((r) => r.tenant_id);

interface Device { readonly id: string; readonly endpoint: string; readonly p256dh: string; readonly auth: string }
interface Claim { readonly approval_id: string; readonly device_id: string; readonly expires_at: Date }
/**
 * Committed before any call. The device lock and its `last_message_at` keep two workers apart. The approval's lock reads it as it
 * is now, and leaves one that is being decided to a later run.
 */
async function claim(tx: Transaction, tId: string, now: Date) {
  const devices = await qAll<Device>(tx, `SELECT d.id,d.endpoint,d.p256dh,d.auth FROM alert_devices d JOIN tenant_members m ON ${READY}
    WHERE d.tenant_id=$3 ORDER BY d.id FOR UPDATE OF d SKIP LOCKED`, [now, APPROVERS, tId]);
  if (devices.length === 0) return [];
  const claims = await qAll<Claim>(tx, `WITH c AS (INSERT INTO approval_alerts AS x (tenant_id,approval_id,device_id,claimed_at)
      SELECT d.tenant_id,a.id,d.id,$1 FROM alert_devices d JOIN tenant_members m ON ${READY} JOIN approvals a ON ${WAITING}
       WHERE d.tenant_id=$3 AND d.id=ANY($4) FOR SHARE OF a SKIP LOCKED
      ON CONFLICT (tenant_id,approval_id,device_id) DO UPDATE SET state='sending',attempts=x.attempts+1,claimed_at=EXCLUDED.claimed_at
        WHERE x.state='refused' AND x.attempts<${ALERT_ATTEMPTS} RETURNING approval_id,device_id)
    SELECT c.approval_id,c.device_id,a.expires_at FROM c JOIN approvals a ON a.tenant_id=$3 AND a.id=c.approval_id`,
  [now, APPROVERS, tId, devices.map((d) => d.id)]);
  await tx.query("UPDATE alert_devices SET last_message_at=$2 WHERE tenant_id=$1 AND id=ANY($3)", [tId, now, [...new Set(claims.map((c) => c.device_id))]]);
  return devices.flatMap((device) => {
    const own = claims.filter((c) => c.device_id === device.id);
    return own.length === 0 ? [] : [{ device, approvals: own.map((c) => c.approval_id), expiresAt: Math.max(...own.map((c) => c.expires_at.getTime())) }];
  });
}
type Message = Awaited<ReturnType<typeof claim>>[number];
async function settle(tx: Transaction, tId: string, claimedAt: Date, done: readonly (Message & { answer: PushAnswer })[]) {
  for (const { device, approvals, answer } of done) {
    // Only the row that was claimed: a phone turned off and on again meanwhile has a new one.
    if (answer.outcome === "gone") await tx.query("DELETE FROM alert_devices WHERE tenant_id=$1 AND id=$2 AND last_message_at=$3", [tId, device.id, claimedAt]);
    else if (answer.outcome !== "unknown") await tx.query(`UPDATE approval_alerts SET state=$4
      WHERE tenant_id=$1 AND device_id=$2 AND approval_id=ANY($3) AND state='sending'`, [tId, device.id, approvals, answer.outcome]);
  }
}

export interface AlertRunSummary {
  readonly tenants: number; readonly sent: number; readonly gone: number; readonly refused: number; readonly unknown: number;
  readonly errors: number; readonly budgetSpent: boolean;
}
/** IDs, outcomes and the push service's status only: never an address or a key. */
export type AlertReport = { readonly tenantId: string } & ({ readonly deviceId: string; readonly answer: PushAnswer } | { readonly error: unknown });
export function createAlertWorker(cfg: {
  readonly service: <T>(work: (tx: Transaction) => Promise<T>) => Promise<T>; readonly db: ScopedDatabase; readonly clock: { now(): Date };
  readonly send: PushSender; readonly timeoutMs: number; readonly budgetMs: number; readonly report?: (event: AlertReport) => void;
}) {
  const nowMs = () => cfg.clock.now().getTime();
  return {
    async run(): Promise<AlertRunSummary> {
      const started = nowMs(), count = { tenants: 0, sent: 0, gone: 0, refused: 0, unknown: 0, errors: 0 };
      for (const tenantId of await cfg.service((tx) => dueAlertTenants(tx, new Date(started)))) {
        // A claim is spent when it commits, so none is made without the time to send it.
        if (nowMs() - started + cfg.timeoutMs > cfg.budgetMs) return { ...count, budgetSpent: true };
        count.tenants += 1;
        try {
          const now = cfg.clock.now(), messages = await cfg.db.tenant(tenantId, (tx) => claim(tx, tenantId, now));
          const done = await Promise.all(messages.map(async (m) => {
            const { id: deviceId, endpoint, p256dh, auth } = m.device, ttl = Math.ceil((m.expiresAt - now.getTime()) / 1000);
            const text: AlertMessage = { count: m.approvals.length, approvalId: m.approvals.length === 1 ? m.approvals[0]! : null };
            const answer = await cfg.send({ endpoint, keys: { p256dh, auth } }, JSON.stringify(text), Math.min(ttl, DAY_SECONDS));
            count[answer.outcome] += 1;
            if (answer.outcome === "refused" || answer.outcome === "unknown") safeReport(cfg.report, { tenantId, deviceId, answer });
            return { ...m, answer };
          }));
          await cfg.db.tenant(tenantId, (tx) => settle(tx, tenantId, now, done));
        } catch (error) { count.errors += 1; safeReport(cfg.report, { tenantId, error }); }
      }
      return { ...count, budgetSpent: false };
    },
  };
}
