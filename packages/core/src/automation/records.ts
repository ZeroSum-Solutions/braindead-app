// M5 Activepieces rows, record mappers, and H-3 token guard (W-2, W-9, W-14, H-3).
import type {
  AutomationEventType, AutomationScope, AutomationToken, WebhookDelivery,
  WebhookDeliveryFinalReason, WebhookDeliveryStatus, WebhookEndpoint,
} from "@zs/contracts";
import { DatabaseUnavailable, type Transaction } from "@zs/db";
import { pgErrCode } from "../common.js";
import { iso } from "../crm/rows.js";
import { Unauthenticated } from "../edge/errors.js";
import { derivedId } from "../edge/ids.js";
import { clockNow, one, optIso } from "./worker-loop.js";

export const INVALID_TOKEN = "Invalid or missing automation token";
const TRANSIENT = new Set(["55P03", "40P01", "40001", "57014"]);
/** `share` for reads/whoami/get_proposal; `update` for proposals to avoid lock-upgrade deadlocks. */
export type TokenLock = "share" | "update";
export const automationActorId = (tid: string, tokenId: string) => derivedId(tid, "activepieces", tokenId, "actor");
export const webhookEventId = (eventId: string) => `evt_${eventId.replaceAll("-", "")}`;
const loadRow = <T extends object>(tx: Transaction, table: string, cols: string, tid: string, id: string, lock?: TokenLock) =>
  one<T>(tx, `SELECT ${cols} FROM ${table} WHERE tenant_id=$1 AND id=$2${lock ? ` FOR ${lock.toUpperCase()}` : ""}`, [tid, id]);

export interface EndpointRow {
  tenant_id: string; id: string; url: string; description: string | null; events: AutomationEventType[]; enabled: boolean;
  revision: string; secret_version: number; previous_secret_version: number | null; previous_valid_until: Date | null;
  scan_from: Date; activated_at: Date; created_at: Date; updated_at: Date;
}
export const ENDPOINT_COLUMNS = `tenant_id, id, url, description, events::text[] AS events, enabled, revision::text AS revision,
  secret_version, previous_secret_version, previous_valid_until, scan_from, activated_at, created_at, updated_at`;
export const loadEndpoint = (tx: Transaction, tid: string, id: string, lock = false) =>
  loadRow<EndpointRow>(tx, "webhook_endpoints", ENDPOINT_COLUMNS, tid, id, lock ? "update" : undefined);
export const previousVersion = (row: Pick<EndpointRow, "previous_secret_version" | "previous_valid_until">, now: Date) =>
  row.previous_secret_version !== null && row.previous_valid_until !== null
    && now.getTime() < row.previous_valid_until.getTime() ? row.previous_secret_version : null;
export const endpointRecord = (row: EndpointRow, now: Date): WebhookEndpoint => ({
  id: row.id, tenantId: row.tenant_id, url: row.url, events: [...row.events], description: row.description,
  enabled: row.enabled, revision: Number(row.revision), secretVersion: row.secret_version,
  previousSecretValidUntil: previousVersion(row, now) === null ? null : iso(row.previous_valid_until!),
  createdAt: iso(row.created_at), updatedAt: iso(row.updated_at),
});

export interface DeliveryRow {
  id: string; endpoint_id: string; event_id: string; event_type: AutomationEventType; status: WebhookDeliveryStatus;
  attempts: number; next_attempt_at: Date; last_status_code: number | null; last_error: string | null;
  final_reason: WebhookDeliveryFinalReason | null; delivered_at: Date | null; created_at: Date; updated_at: Date;
}
export const DELIVERY_COLUMNS = `id, endpoint_id, event_id, event_type::text AS event_type, status, attempts, next_attempt_at,
  last_status_code, last_error, final_reason, delivered_at, created_at, updated_at`;
export const loadDelivery = (tx: Transaction, tid: string, id: string, lock = false) =>
  loadRow<DeliveryRow>(tx, "webhook_deliveries", DELIVERY_COLUMNS, tid, id, lock ? "update" : undefined);
export const deliveryRecord = (row: DeliveryRow): WebhookDelivery => ({
  id: row.id, endpointId: row.endpoint_id, eventId: webhookEventId(row.event_id), eventType: row.event_type,
  status: row.status, attempts: row.attempts, nextAttemptAt: iso(row.next_attempt_at),
  lastStatusCode: row.last_status_code, lastError: row.last_error, finalReason: row.final_reason,
  deliveredAt: optIso(row.delivered_at), createdAt: iso(row.created_at), updatedAt: iso(row.updated_at),
});

export interface TokenRow {
  tenant_id: string; id: string; name: string; scopes: AutomationScope[]; created_by: string; created_at: Date;
  expires_at: Date | null; revoked_at: Date | null; revoked_by: string | null; site_ids: string[];
}
export const TOKEN_COLUMNS = `tenant_id, id, name, scopes::text[] AS scopes, created_by, created_at, expires_at, revoked_at, revoked_by,
  coalesce((SELECT array_agg(s.site_id::text ORDER BY s.site_id) FROM automation_token_sites s
    WHERE s.tenant_id = automation_tokens.tenant_id AND s.token_id = automation_tokens.id), '{}') AS site_ids`;
export const loadToken = (tx: Transaction, tid: string, id: string, lock?: TokenLock) =>
  loadRow<TokenRow>(tx, "automation_tokens", TOKEN_COLUMNS, tid, id, lock);
export const tokenActive = (row: Pick<TokenRow, "revoked_at" | "expires_at">, now: Date) =>
  row.revoked_at === null && (row.expires_at === null || now.getTime() < row.expires_at.getTime());
export const tokenRecord = (row: TokenRow): AutomationToken => ({
  id: row.id, tenantId: row.tenant_id, name: row.name, scopes: [...row.scopes], siteIds: [...row.site_ids],
  actorId: automationActorId(row.tenant_id, row.id), createdBy: row.created_by, createdAt: iso(row.created_at),
  expiresAt: optIso(row.expires_at), revokedAt: optIso(row.revoked_at), revokedBy: row.revoked_by,
});
/** H-3: lock token row, read clock after lock, refuse missing/revoked/expired with W-9 401. */
export async function guardToken(
  tx: Transaction, clock: { now(): Date }, tid: string, tokenId: string, lock: TokenLock,
): Promise<{ readonly row: TokenRow; readonly now: Date }> {
  const row = await loadToken(tx, tid, tokenId, lock).catch((err: unknown) => {
    throw TRANSIENT.has(pgErrCode(err) ?? "") ? new DatabaseUnavailable("busy", { cause: err }) : err;
  });
  const now = clockNow(clock);
  if (!row || !tokenActive(row, now)) throw new Unauthenticated(INVALID_TOKEN);
  return { row, now };
}
