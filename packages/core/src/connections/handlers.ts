// Connections C-5, C-7, C-13, C-16: connect/disconnect action handlers and tenant reads.
import {
  CONNECTION_CONNECT_ACTION, CONNECTION_CONNECTED_EVENT, CONNECTION_DISCONNECT_ACTION, CONNECTION_DISCONNECT_REQUESTED_EVENT,
  Conflict, NotFound, TenantDenied, ValidationFailed, connectConnectionCommandSchema, connectionSchema,
  disconnectConnectionCommandSchema, type Connection, type ConnectionTier, type Target,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import type { ActionHandler } from "../actions/dispatch.js";
import { currentTenant } from "../booking/create.js";
import { parseOrFail, pgCode, pgConstraint } from "../crm/rows.js";
import { findMembership } from "../members/access.js";
import { catalogToolkit } from "./catalog.js";
import { TENANT_LIVE_SHOPIFY_SQL } from "./shared.js";
import { connectIdempotencyKey } from "./tokens.js";

interface ConnectionRow {
  id: string; toolkit: string; tier: ConnectionTier; account_label: string | null; account_domain: string;
  status: Connection["status"]; reauthorize_reason: Connection["reauthorizeReason"]; last_error_code: string | null;
  revoke_outcome: "revoked" | "failed" | null; last_checked_at: Date; created_at: Date;
}
/** C-13: never select Composio or external account IDs. */
const COLUMNS = "id, tier, toolkit, account_label, account_domain, status, reauthorize_reason,"
  + " last_error_code, revoke_outcome, last_checked_at, created_at";

/** C-18: every API-returned connection carries its tier. */
export const managedConnectionFromRow = (r: ConnectionRow): Connection & { tier: ConnectionTier } => connectionSchema.parse({
  id: r.id, toolkit: r.toolkit, tier: r.tier, accountLabel: r.account_label, accountDomain: r.account_domain,
  status: r.status, reauthorizeReason: r.reauthorize_reason,
  revokeFailed: r.revoke_outcome === "failed" || r.last_error_code === "revoke_failed" || r.last_error_code === "account_mismatch",
  readBlocked: r.status === "active" && r.last_error_code === "provider_permission_denied",
  lastCheckedAt: r.last_checked_at.toISOString(), createdAt: r.created_at.toISOString(),
}) as Connection & { tier: ConnectionTier };

const rowsOf = (tx: Transaction, sql: string, params: readonly unknown[]) =>
  tx.query<ConnectionRow>(sql, [...params]).then((r) => r.rows.map(managedConnectionFromRow));
export const getConnection = (tx: Transaction, tenantId: string, id: string) =>
  rowsOf(tx, `SELECT ${COLUMNS} FROM connections WHERE tenant_id=$1 AND id=$2`, [tenantId, id]).then((rows) => rows[0] ?? null);
/** C-13: all live rows plus newest `historyLimit` disconnected rows. */
export const listConnections = (tx: Transaction, tenantId: string, historyLimit = 20): Promise<Connection[]> => rowsOf(
  tx, `(SELECT ${COLUMNS} FROM connections WHERE tenant_id=$1 AND status <> 'disconnected')
       UNION ALL (SELECT ${COLUMNS} FROM connections WHERE tenant_id=$1 AND status = 'disconnected' ORDER BY created_at DESC, id LIMIT $2)
       ORDER BY created_at DESC, id`, [tenantId, historyLimit]);
/** C-10: tenant's active/reauthorize rows (default max 20) for MCP tools. */
export const listLiveConnections = (tx: Transaction, tenantId: string, limit = 20): Promise<Connection[]> => rowsOf(
  tx, `SELECT ${COLUMNS} FROM connections WHERE tenant_id=$1 AND status IN ('active','reauthorize') ORDER BY created_at DESC, id LIMIT $2`,
  [tenantId, limit]);
export const countTokensWithAccess = (tx: Transaction, tenantId: string, now: Date): Promise<number> =>
  tx.query<{ count: string }>(
    `SELECT count(*)::text AS count FROM automation_tokens
      WHERE tenant_id=$1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > $2) AND 'connections:read' = ANY(scopes::text[])`,
    [tenantId, now]).then((r) => Number(r.rows[0]?.count ?? 0));

async function resolveConnectionTarget(tx: Transaction, target: Target): Promise<Target | null> {
  if (target.type !== "connection") throw new ValidationFailed("Connection actions require a connection target");
  const tenantId = await currentTenant(tx);
  return tenantId && tenantId === target.tenantId ? { tenantId, type: "connection", id: target.id } : null;
}
const CONNECT_CONFLICTS: Readonly<Record<string, [string, string]>> = {
  "23514:connections_verified_attempt": ["The connection attempt is no longer verified", "attempt_changed"],
  "23505:connections_one_live_per_toolkit": ["This app is already connected", "already_connected"],
  "23505:connections_pkey": ["The connection ID is already in use", "id_in_use"],
  "23505:connections_composio_account": ["The connection ID is already in use", "id_in_use"],
};

/** C-5, C-7: reserved-key only; DB pulls Composio account from the verified attempt via `connections_take_attempt`. */
export const connectConnectionHandler: ActionHandler = {
  resolveTarget: resolveConnectionTarget,
  async handle({ tx, command, binding, now }) {
    const { payload } = parseOrFail(connectConnectionCommandSchema, command);
    if (command.target.id !== payload.connectionId) throw new ValidationFailed("Target must name the connection");
    if (command.idempotencyKey !== connectIdempotencyKey(payload.connectionId))
      throw new ValidationFailed("A connection is added only from the confirm step");
    if (!catalogToolkit(payload.toolkit)) throw new ValidationFailed("Unknown toolkit");
    const member = await findMembership(tx, binding.tenantId, binding.actorId);
    if (!member) throw new TenantDenied();
    if ((await tx.query("SELECT 1 FROM connections WHERE tenant_id=$1 AND id=$2", [binding.tenantId, payload.connectionId])).rowCount)
      throw new Conflict("The connection ID is already in use", { reason: "id_in_use" });
    const liveSql = payload.toolkit === "shopify" ? TENANT_LIVE_SHOPIFY_SQL
      : "SELECT 1 FROM connections WHERE tenant_id=$1 AND toolkit=$2 AND status IN ('active','reauthorize','disconnecting')";
    if ((await tx.query(liveSql, payload.toolkit === "shopify" ? [binding.tenantId] : [binding.tenantId, payload.toolkit])).rowCount)
      throw new Conflict("This app is already connected", { reason: "already_connected" });
    const row = (await tx.query<ConnectionRow>(
      `INSERT INTO connections (tenant_id, id, tier, toolkit, external_account_id, account_domain, account_label,
         status, connected_by, last_checked_at, created_at, updated_at)
       VALUES ($1,$2,'composio',$3,$4,$5,$6,'active',$7,$8,$8,$8) RETURNING ${COLUMNS}`,
      [binding.tenantId, payload.connectionId, payload.toolkit, payload.externalAccountId,
        payload.accountDomain, payload.accountLabel, member.memberId, now])).rows[0]!;
    const result = managedConnectionFromRow(row);
    return {
      result: { ...result },
      event: { type: CONNECTION_CONNECTED_EVENT, payload: { connectionId: result.id, toolkit: result.toolkit } },
    };
  },
  mapError(error) {
    const match = CONNECT_CONFLICTS[`${pgCode(error) ?? ""}:${pgConstraint(error) ?? ""}`];
    return match ? new Conflict(match[0], { reason: match[1] }) : undefined;
  },
};

/** C-13: active/reauthorize -> disconnecting with outbox event; retired rows return as-is. */
export const disconnectConnectionHandler: ActionHandler = {
  resolveTarget: resolveConnectionTarget,
  async handle({ tx, command, binding, now }) {
    const { payload } = parseOrFail(disconnectConnectionCommandSchema, command);
    if (command.target.id !== payload.connectionId) throw new ValidationFailed("Target must name the connection");
    const cur = (await tx.query<{ status: Connection["status"] }>(
      "SELECT status FROM connections WHERE tenant_id=$1 AND id=$2 FOR UPDATE", [binding.tenantId, payload.connectionId])).rows[0];
    if (!cur) throw new NotFound();
    const moves = cur.status === "active" || cur.status === "reauthorize";
    if (moves) {
      await tx.query("UPDATE connections SET status='disconnecting', updated_at=$3 WHERE tenant_id=$1 AND id=$2",
        [binding.tenantId, payload.connectionId, now]);
    }
    const connection = (await getConnection(tx, binding.tenantId, payload.connectionId))!;
    const event = moves
      ? { event: { type: CONNECTION_DISCONNECT_REQUESTED_EVENT, payload: { connectionId: connection.id, toolkit: connection.toolkit } } }
      : {};
    return { result: { ...connection }, ...event };
  },
};

export const connectionHandlers: Readonly<Record<string, ActionHandler>> = Object.freeze({
  [CONNECTION_CONNECT_ACTION]: connectConnectionHandler, [CONNECTION_DISCONNECT_ACTION]: disconnectConnectionHandler,
});
