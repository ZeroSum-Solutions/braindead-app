// M5 Google Calendar connections & push intake (google-calendar.md G-1, G-4, G-5, G-8).
import {
  CALENDAR_GOOGLE_CONNECT_ACTION, CALENDAR_GOOGLE_DISCONNECT_ACTION, calendarConnectionSchema,
  connectGoogleCalendarCommandSchema, disconnectCalendarCommandSchema, NotFound, TenantDenied, ValidationFailed,
  type CalendarConnection, type Target,
} from "@zs/contracts";
import { DatabaseUnavailable, type ScopedDatabase, type Transaction } from "@zs/db";
import type { z } from "zod";
import type { ActionHandler } from "../actions/dispatch.js";
import { currentTenant } from "../booking/create.js";
import { qAll, qFirst, qHit } from "../common.js";
import { idInUse, parseOrFail } from "../crm/rows.js";

interface ConnectionRow {
  id: string; resource_id: string; calendar_id: string; account_email: string | null;
  status: CalendarConnection["status"]; last_synced_at: Date | null; last_error: string | null; created_at: Date;
}
export interface CalendarPushNotification {
  readonly channelId: string; readonly messageNumber: string; readonly resourceState: string; readonly now: Date;
}
const COLS = "id, resource_id, calendar_id, account_email, status, last_synced_at, last_error, created_at";
export const connectionFromRow = (r: ConnectionRow): CalendarConnection => calendarConnectionSchema.parse({
  id: r.id, provider: "google", resourceId: r.resource_id, calendarId: r.calendar_id,
  accountEmail: r.account_email, status: r.status,
  lastSyncedAt: r.last_synced_at ? r.last_synced_at.toISOString() : null,
  lastError: r.last_error, createdAt: r.created_at.toISOString(),
});
export const googleConnectIdempotencyKey = (id: string) => `oauth-google:${id.toLowerCase()}`;
export const resourceInTenant = (tx: Transaction, tenantId: string, resourceId: string) =>
  qHit(tx, "SELECT 1 FROM booking_resources WHERE tenant_id=$1 AND id=$2", [tenantId, resourceId]);
export async function getCalendarConnection(tx: Transaction, tenantId: string, id: string): Promise<CalendarConnection | null> {
  const row = await qFirst<ConnectionRow>(tx, `SELECT ${COLS} FROM calendar_connections WHERE tenant_id=$1 AND id=$2`, [tenantId, id]);
  return row ? connectionFromRow(row) : null;
}
export async function listCalendarConnections(tx: Transaction, tenantId: string, historyLimit = 100): Promise<CalendarConnection[]> {
  return (await qAll<ConnectionRow>(tx,
    `(SELECT ${COLS} FROM calendar_connections WHERE tenant_id=$1 AND status <> 'disconnected')
     UNION ALL (SELECT ${COLS} FROM calendar_connections WHERE tenant_id=$1 AND status = 'disconnected'
       ORDER BY created_at DESC, id LIMIT $2)
     ORDER BY created_at DESC, id`, [tenantId, historyLimit])).map(connectionFromRow);
}
export async function recordCalendarPush(db: ScopedDatabase, input: CalendarPushNotification): Promise<{ stored: boolean }> {
  if (!db.platform) throw new DatabaseUnavailable("connect");
  return db.platform(async (tx) => ({
    stored: await qHit(tx,
      `INSERT INTO calendar_push_notifications (channel_id, message_number, resource_state, received_at)
       VALUES ($1,$2::bigint,$3,$4) ON CONFLICT DO NOTHING`,
      [input.channelId, input.messageNumber, input.resourceState, input.now]),
  }));
}
const connectionAction = <S extends z.ZodType<{ payload: { connectionId: string } }>>(
  schema: S, run: (ctx: Parameters<ActionHandler["handle"]>[0], payload: z.infer<S>["payload"]) => Promise<CalendarConnection>,
): ActionHandler => ({
  async resolveTarget(tx: Transaction, target: Target) {
    if (target.type !== "calendar_connection") throw new ValidationFailed("Calendar actions require a calendar_connection target");
    const tenantId = await currentTenant(tx);
    return tenantId && tenantId === target.tenantId ? { tenantId, type: "calendar_connection", id: target.id } : null;
  },
  async handle(ctx) {
    const { payload } = parseOrFail(schema, ctx.command);
    if (ctx.command.target.id !== payload.connectionId) throw new ValidationFailed("Target must name the connection");
    return { result: { ...(await run(ctx, payload)) } };
  },
});
export const connectGoogleCalendarHandler = connectionAction(
  connectGoogleCalendarCommandSchema, async ({ tx, command, binding, now }, p) => {
    if (command.idempotencyKey !== googleConnectIdempotencyKey(p.connectionId))
      throw new ValidationFailed("Calendar connect runs only from the OAuth callback");
    if (!(await resourceInTenant(tx, binding.tenantId, p.resourceId)))
      throw new TenantDenied("Booking resource is not owned by this tenant");
    if (await qHit(tx, "SELECT 1 FROM calendar_connections WHERE tenant_id=$1 AND id=$2", [binding.tenantId, p.connectionId]))
      throw idInUse("calendar connection");
    await tx.query(
      `UPDATE calendar_connections SET status='disconnecting', updated_at=$3
        WHERE tenant_id=$1 AND resource_id=$2 AND status IN ('active','reauthorize')`,
      [binding.tenantId, p.resourceId, now]);
    const row = (await qFirst<ConnectionRow>(tx,
      `INSERT INTO calendar_connections (tenant_id, id, resource_id, calendar_id, account_email, status, refresh_token_sealed, scope,
         created_by, next_sync_at, created_at, updated_at)
       VALUES ($1,$2,$3,'primary',$4,'active',$5,$6,$7,$8,$8,$8) RETURNING ${COLS}`,
      [binding.tenantId, p.connectionId, p.resourceId, p.accountEmail, p.refreshTokenSealed, p.scope, binding.actorId, now]))!;
    return connectionFromRow(row);
  });
export const disconnectCalendarHandler = connectionAction(disconnectCalendarCommandSchema, async ({ tx, binding, now }, p) => {
  const cur = await qFirst<{ status: CalendarConnection["status"] }>(tx,
    "SELECT status FROM calendar_connections WHERE tenant_id=$1 AND id=$2 FOR UPDATE", [binding.tenantId, p.connectionId]);
  if (!cur) throw new NotFound();
  if (cur.status === "active" || cur.status === "reauthorize")
    await tx.query("UPDATE calendar_connections SET status='disconnecting', updated_at=$3 WHERE tenant_id=$1 AND id=$2",
      [binding.tenantId, p.connectionId, now]);
  return (await getCalendarConnection(tx, binding.tenantId, p.connectionId))!;
});
export const calendarHandlers: Readonly<Record<string, ActionHandler>> = Object.freeze({
  [CALENDAR_GOOGLE_CONNECT_ACTION]: connectGoogleCalendarHandler,
  [CALENDAR_GOOGLE_DISCONNECT_ACTION]: disconnectCalendarHandler,
});
