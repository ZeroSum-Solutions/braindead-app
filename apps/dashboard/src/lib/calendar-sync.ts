import type { Permission } from "@zs/contracts";
import { isApiError, type CalendarConnection } from "./api";
import { isDefinitive } from "./intent-key";

export interface ReturnNotice { tone: "success" | "info" | "error"; message: string }

export const MANAGE_CALENDARS: Permission = "publish";
export const CONFIRM_EXPIRED_MESSAGE = "That connection request expired. Connect again.";
export const CANCELLED_MESSAGE = "Nothing was connected.";
export const CONNECTED_MESSAGE = "Google Calendar connected. Busy times start blocking slots after the first sync.";
export const GRANT_CHANGED_MESSAGE =
  "Another Google account is now waiting here. Nothing was connected. Check the account below before you connect.";
export const GOOGLE_ACCESS_URL = "https://myaccount.google.com/permissions";
const UNKNOWN_RETURN = "Google Calendar could not be connected. Try again from this page.";

export const RETURN_REASONS: Readonly<Record<string, string>> = {
  denied: "Google access was not allowed. Nothing changed.",
  exchange_failed: "Google did not finish connecting. Nothing changed. Try again from this page.",
  no_refresh_token:
    "Google did not grant lasting access. Remove Zero Sum from your Google account's third-party access, then connect again.",
  scope_missing: "Allow access to calendar events on Google's screen, then connect again.",
  forbidden: "Only an owner can connect calendars. Nothing changed.",
  conflict: "This calendar changed while you were on Google's screen. Check its status below, then connect again if you need to.",
  browser_mismatch: "Finish connecting in the same browser you started in. Try again from this page.",
  invalid_state: "That connect link expired or is not valid. Try again from this page.",
  unavailable: "We could not reach the server to finish connecting. Try again in a minute.",
};

export const isGrantChanged = (error: unknown) => isApiError(error, "conflict") && error.reason === "grant_changed";

/** Shared OAuth/connect notice builders reused by managed-connections.ts. */
export function buildReturnNotice(
  outcome: string | null, reason: string | null, connected: string,
  reasons: Readonly<Record<string, string>>, fallback: string,
): ReturnNotice | null {
  if (outcome === "connected") return { tone: "success", message: connected };
  // Own keys only: reason comes from the URL query string.
  if (outcome === "error")
    return { tone: "error", message: reason !== null && Object.hasOwn(reasons, reason) ? reasons[reason]! : fallback };
  return null;
}
export function buildConfirmErrorNotice(
  error: unknown,
  opts: { grantChanged: string; conflict: string; forbidden: string; fallback: string; alreadyConnected?: string },
): ReturnNotice | null {
  if (!isDefinitive(error)) return null;
  const message = isGrantChanged(error) ? opts.grantChanged
    : isApiError(error, "not_found") ? CONFIRM_EXPIRED_MESSAGE
    : isApiError(error, "conflict") ? (opts.alreadyConnected && error.reason === "already_connected" ? opts.alreadyConnected : opts.conflict)
    : isApiError(error, "forbidden") ? opts.forbidden
    : isApiError(error) ? error.message : opts.fallback;
  return { tone: "error", message };
}
export function buildConnectErrorMessage(
  error: unknown,
  opts: { notFound: string; forbidden: string; extra?: (error: unknown) => string | null },
): string {
  const extra = opts.extra?.(error);
  if (extra !== null && extra !== undefined) return extra;
  if (isApiError(error, "not_found")) return opts.notFound;
  if (isApiError(error, "forbidden")) return opts.forbidden;
  return isApiError(error) ? error.message : "Something went wrong. Try again.";
}

export const returnNotice = (outcome: string | null, reason: string | null) =>
  buildReturnNotice(outcome, reason, CONNECTED_MESSAGE, RETURN_REASONS, UNKNOWN_RETURN);
export const confirmErrorNotice = (error: unknown) => buildConfirmErrorNotice(error, {
  grantChanged: GRANT_CHANGED_MESSAGE, conflict: RETURN_REASONS.conflict!,
  forbidden: RETURN_REASONS.forbidden!, fallback: UNKNOWN_RETURN,
});
export const connectErrorMessage = (error: unknown) => buildConnectErrorMessage(error, {
  notFound: "Google Calendar is not set up on this server yet.", forbidden: "Only an owner can connect calendars.",
});

export function currentConnection(items: readonly CalendarConnection[], resourceId: string): CalendarConnection | null {
  const mine = items.filter((item) => item.resourceId === resourceId);
  return mine.find((item) => item.status === "active" || item.status === "reauthorize")
    ?? mine.filter((i) => i.status === "disconnecting")
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))[0]
    ?? null;
}
export function busyTimesChanged(before: readonly CalendarConnection[], after: readonly CalendarConnection[]): boolean {
  const now = new Map(after.map((item) => [item.id, item]));
  const seen = new Set(before.map((item) => item.id));
  return before.some((item) => {
    const next = now.get(item.id);
    return !next || next.status !== item.status || next.lastSyncedAt !== item.lastSyncedAt;
  }) || after.some((item) => !seen.has(item.id) && item.lastSyncedAt !== null);
}

const SYNC_ERRORS: Readonly<Record<string, string>> = {
  too_many_events: "This Google Calendar has more events than one sync reads. Busy times for the next 30 days are up to date.",
  too_many_changes: "Too many changes arrived at once. The next sync reads the whole calendar again.",
  run_deadline: "The last sync took too long. It tries again by itself.",
};
export const syncErrorMessage = (code: string) => Object.hasOwn(SYNC_ERRORS, code)
  ? SYNC_ERRORS[code]!
  : "The last sync did not finish. It tries again by itself; busy times from before still apply.";

export function disconnectingStatus(lastError: string | null): { message: string; stuck: boolean } {
  if (lastError === null) return { message: "Removing its busy times. Events already added stay in Google.", stuck: false };
  return {
    stuck: true,
    message: lastError === "token_unreadable"
      ? "We could not read the saved Google access, so we cannot confirm it has ended. " +
        "Its busy times still block slots until we fix this on our side. It tries again by itself."
      : "Google has not confirmed the disconnect yet, so its busy times still block slots. It tries again by itself.",
  };
}
