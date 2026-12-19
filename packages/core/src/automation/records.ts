// M5 Activepieces rows and edge record mappers (W-2, W-9, W-14).
import type {
  AutomationEventType, AutomationScope, AutomationToken, WebhookDelivery,
  WebhookDeliveryFinalReason, WebhookDeliveryStatus, WebhookEndpoint,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { iso } from "../crm/rows.js";
import { derivedId } from "../edge/ids.js";
import { one, optIso } from "./worker-loop.js";

export const automationActorId = (tenantId: string, tokenId: string) =>
  derivedId(tenantId, "activepieces", tokenId, "actor");
export const webhookEventId = (eventId: string) => `evt_${eventId.replaceAll("-", "")}`;

const loadRow = <T extends object>(
  tx: Transaction, table: string, columns: string, tenantId: string, id: string, lock?: "update" | "share",
) => one<T>(tx,
  `SELECT ${columns} FROM ${table} WHERE tenant_id=$1 AND id=$2${lock ? ` FOR ${lock.toUpperCase()}` : ""}`,
  [tenantId, id]);

export interface EndpointRow {
  tenant_id: string; id: string; url: string; description: string | null; events: AutomationEventType[]; enabled: boolean;
  revision: string; secret_version: number; previous_secret_version: number | null; previous_valid_until: Date | null;
  scan_from: Date; activated_at: Date; created_at: Date; updated_at: Date;
}
export const ENDPOINT_COLUMNS = `tenant_id, id, url, description, events::text[] AS events, enabled, revision::text AS revision,
  secret_version, previous_secret_version, previous_valid_until, scan_from, activated_at, created_at, updated_at`;
export const loadEndpoint = (tx: Transaction, tenantId: string, id: string, lock = false) =>
  loadRow<EndpointRow>(tx, "webhook_endpoints", ENDPOINT_COLUMNS, tenantId, id, lock ? "update" : undefined);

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
export const loadDelivery = (tx: Transaction, tenantId: string, id: string, lock = false) =>
  loadRow<DeliveryRow>(tx, "webhook_deliveries", DELIVERY_COLUMNS, tenantId, id, lock ? "update" : undefined);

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
export const loadToken = (tx: Transaction, tenantId: string, id: string, lock?: "update" | "share") =>
  loadRow<TokenRow>(tx, "automation_tokens", TOKEN_COLUMNS, tenantId, id, lock);

export const tokenActive = (row: Pick<TokenRow, "revoked_at" | "expires_at">, now: Date) =>
  row.revoked_at === null && (row.expires_at === null || now.getTime() < row.expires_at.getTime());

export const tokenRecord = (row: TokenRow): AutomationToken => ({
  id: row.id, tenantId: row.tenant_id, name: row.name, scopes: [...row.scopes], siteIds: [...row.site_ids],
  actorId: automationActorId(row.tenant_id, row.id), createdBy: row.created_by, createdAt: iso(row.created_at),
  expiresAt: optIso(row.expires_at), revokedAt: optIso(row.revoked_at), revokedBy: row.revoked_by,
});
