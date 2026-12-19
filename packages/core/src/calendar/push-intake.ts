// G-8: stores one verified Google push notification into the platform intake table.
import { DatabaseUnavailable, type ScopedDatabase } from "@zs/db";

export interface CalendarPushNotification {
  readonly channelId: string; readonly messageNumber: string; readonly resourceState: string; readonly now: Date;
}
export async function recordCalendarPush(db: ScopedDatabase, input: CalendarPushNotification): Promise<{ stored: boolean }> {
  if (!db.platform) throw new DatabaseUnavailable("connect");
  return db.platform(async (tx) => ({
    stored: (await tx.query(
      `INSERT INTO calendar_push_notifications (channel_id, message_number, resource_state, received_at)
       VALUES ($1,$2::bigint,$3,$4) ON CONFLICT DO NOTHING`,
      [input.channelId, input.messageNumber, input.resourceState, input.now])).rowCount === 1,
  }));
}
