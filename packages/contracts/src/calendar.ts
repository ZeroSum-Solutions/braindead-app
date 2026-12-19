import { z } from "zod";
import { b64url43Schema, cmdSchema, idSchema, instantSchema, listResponseSchema, obj } from "./primitives.js";

/** M5 Google Calendar busy sync (google-calendar.md G-1..G-5). */
export const CALENDAR_GOOGLE_CONNECT_ACTION = "calendar.google.connect";
export const CALENDAR_GOOGLE_DISCONNECT_ACTION = "calendar.google.disconnect";
export const CONNECT_BROWSER_KEY_HEADER = "x-zs-browser-key";
export const PENDING_GRANT_HEADER = "x-zs-pending-grant";
export const PENDING_GRANT_PATTERN = /^zgg1\.[A-Za-z0-9_-]{1,3451}\.[A-Za-z0-9_-]{43}$/;
export const grantIdSchema = b64url43Schema;
export const connectGoogleCalendarRequestSchema = obj({ resourceId: idSchema, browserBinding: b64url43Schema });
export const pendingGoogleConnectSchema = obj({
  grantId: grantIdSchema, resourceId: idSchema, accountEmail: z.string().nullable(), expiresAt: instantSchema,
});
export type PendingGoogleConnect = z.infer<typeof pendingGoogleConnectSchema>;
export const confirmGoogleConnectRequestSchema = obj({ grantId: grantIdSchema });
export const connectGoogleCalendarResponseSchema = obj({ authorizeUrl: z.url({ protocol: /^https?$/ }) });
export const connectGoogleCalendarInputSchema = obj({
  connectionId: idSchema, resourceId: idSchema, accountEmail: z.string().min(3).max(254).nullable(), scope: z.string().max(2000),
  refreshTokenSealed: z.string().regex(/^zsg1\.[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22,2800}$/),
});
export const connectGoogleCalendarCommandSchema = cmdSchema(
  CALENDAR_GOOGLE_CONNECT_ACTION, "calendar_connection", connectGoogleCalendarInputSchema,
);
export const disconnectCalendarInputSchema = obj({ connectionId: idSchema });
export const disconnectCalendarCommandSchema = cmdSchema(
  CALENDAR_GOOGLE_DISCONNECT_ACTION, "calendar_connection", disconnectCalendarInputSchema,
);
export const calendarConnectionStatusSchema = z.enum(["active", "reauthorize", "disconnecting", "disconnected"]);
export type CalendarConnectionStatus = z.infer<typeof calendarConnectionStatusSchema>;
export const calendarConnectionSchema = obj({
  id: idSchema, provider: z.literal("google"), resourceId: idSchema, calendarId: z.string(),
  accountEmail: z.string().nullable(), status: calendarConnectionStatusSchema,
  lastSyncedAt: instantSchema.nullable(), lastError: z.string().nullable(), createdAt: instantSchema,
});
export type CalendarConnection = z.infer<typeof calendarConnectionSchema>;
export const calendarConnectionListSchema = listResponseSchema(calendarConnectionSchema);
