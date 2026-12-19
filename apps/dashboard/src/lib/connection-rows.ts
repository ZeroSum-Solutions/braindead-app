import type { QueryStatus } from "@tanstack/react-query";
import type { CalendarConnection, ManagedConnection } from "./api";
import { currentConnection, disconnectingStatus, syncErrorMessage } from "./calendar-sync";
import { currentConnections, REAUTHORIZE_HOME_LINE } from "./managed-connections";
import { listed, plural } from "./plural";

export type ChecklistStatus = "ok" | "action" | "warn" | "pending" | "off";
export interface ChecklistItem {
  id: "google_calendar" | "shopify"; label: string; detail: string;
  status: ChecklistStatus; badge: string; actionLabel: string | null;
}

const LABELS: Record<ChecklistItem["id"], string> = { google_calendar: "Google Calendar", shopify: "Shopify" };
const calendars = (n: number) => plural(n, "booking calendar", "booking calendars");
const itemOf = (
  id: ChecklistItem["id"], status: ChecklistStatus, badge: string, detail: string, actionLabel: string | null = null,
): ChecklistItem => ({ id, label: LABELS[id], status, badge, detail, actionLabel });

function calendarItem(items: readonly CalendarConnection[], canManage: boolean): ChecklistItem {
  const current = [...new Set(items.map((i) => i.resourceId))]
    .map((id) => currentConnection(items, id)).filter((i): i is CalendarConnection => i !== null);
  const reconnect = current.filter((i) => i.status === "reauthorize").length;
  if (reconnect > 0) return canManage
    ? itemOf("google_calendar", "action", "Needs action",
      `${calendars(reconnect)} stopped syncing. Reconnect to keep busy times blocked.`, "Reconnect")
    : itemOf("google_calendar", "warn", "Needs an owner",
      `${calendars(reconnect)} stopped syncing. Ask an owner to reconnect ${reconnect === 1 ? "it" : "them"}.`);
  const stuck = current.find((i) => i.status === "disconnecting" && i.lastError !== null);
  if (stuck) return itemOf("google_calendar", "warn", "Disconnect stuck", disconnectingStatus(stuck.lastError).message);
  const active = current.filter((i) => i.status === "active");
  const failed = active.find((i) => i.lastError !== null);
  if (failed) return itemOf("google_calendar", "warn", "Sync problem", syncErrorMessage(failed.lastError!));
  const waiting = active.filter((i) => i.lastSyncedAt === null).length;
  if (waiting > 0) return itemOf("google_calendar", "pending", "Waiting",
    `${calendars(waiting)} waiting for the first sync. Busy times block slots after it.`);
  const leaving = current.filter((i) => i.status === "disconnecting").length;
  if (leaving > 0) return itemOf("google_calendar", "pending", "Disconnecting",
    `${calendars(leaving)} disconnecting. ${disconnectingStatus(null).message}`);
  if (active.length > 0) return itemOf("google_calendar", "ok", "Connected", `${calendars(active.length)} syncing busy times`);
  return itemOf("google_calendar", "off", "Not connected",
    canManage
      ? "Not connected. Connect it so busy times block bookings."
      : "Not connected. An owner can connect it so busy times block bookings.");
}

function shopifyItem(items: readonly ManagedConnection[]): ChecklistItem {
  const stores = currentConnections(items).filter((i) => i.toolkit === "shopify");
  const active = stores.filter((i) => i.status === "active");
  const problems: { line: string; action: string }[] = [];
  if (stores.some((i) => i.status === "reauthorize")) problems.push({ line: REAUTHORIZE_HOME_LINE, action: "Reconnect" });
  const unrevoked = stores.filter((i) => i.revokeFailed).map((i) => i.accountDomain);
  if (unrevoked.length > 0) problems.push({
    line: `Shopify did not confirm it removed the app from ${listed(unrevoked)}. Remove the app in your Shopify admin.`,
    action: "See steps",
  });
  const blocked = active.filter((i) => i.readBlocked).map((i) => i.accountDomain);
  if (blocked.length > 0)
    problems.push({ line: `The app's permissions in ${listed(blocked)} block order reads.`, action: "Check access" });
  if (problems.length > 0) return itemOf("shopify", "action", "Needs action", problems.map((p) => p.line).join(" "), problems[0]!.action);
  const leaving = stores.find((i) => i.status === "disconnecting");
  if (leaving) return itemOf("shopify", "pending", "Disconnecting",
    `Disconnecting ${leaving.accountDomain}: removing our access and asking Shopify to remove the app's access.`);
  if (active.length > 0) return itemOf("shopify", "ok", "Connected", active.map((i) => i.accountLabel ?? i.accountDomain).join(", "));
  return itemOf("shopify", "off", "Not connected", "Not connected. Connect a store so agents can read its orders.");
}

export const unreadItem = (id: ChecklistItem["id"]) =>
  itemOf(id, "warn", "Couldn't check", `Couldn't read ${LABELS[id]}. Try again.`);
export function connectionChecklist(
  calendar: readonly CalendarConnection[],
  managed: readonly ManagedConnection[] | null,
  { canManageCalendars = true }: { canManageCalendars?: boolean } = {},
): ChecklistItem[] {
  const first = calendarItem(calendar, canManageCalendars);
  return managed === null ? [first] : [first, shopifyItem(managed)];
}

export interface ChecklistRead<T> {
  data: T | undefined; status: QueryStatus; fetchStatus: "fetching" | "paused" | "idle";
  isPending: boolean; isError: boolean; error: Error | null; refetch: () => Promise<unknown>;
}
export function combineChecklist(
  calendar: ChecklistRead<readonly CalendarConnection[]>,
  managed: ChecklistRead<readonly ManagedConnection[]> | null,
  options: { canManageCalendars?: boolean } = {},
) {
  const reads: ChecklistRead<unknown>[] = managed ? [calendar, managed] : [calendar];
  const stalled = (r: ChecklistRead<unknown>) => r.isPending && r.fetchStatus === "paused";
  const failed = reads.find((r) => r.isError) ?? null;
  const loading = reads.some((r) => r.isPending);
  const isPending = !failed && loading;
  const status: QueryStatus = failed ? "error" : isPending ? "pending" : "success";
  const fetchStatus = reads.some(stalled) ? "paused" : reads.some((r) => r.fetchStatus === "fetching") ? "fetching" : "idle";
  const data = !loading && reads.some((r) => r.data !== undefined)
    ? connectionChecklist(calendar.data ?? [], managed ? managed.data ?? [] : null, options).map((row) => {
      const read = row.id === "google_calendar" ? calendar : managed;
      return read && read.data === undefined ? unreadItem(row.id) : row;
    })
    : undefined;
  const refetch = async () => {
    await Promise.all(reads.filter((r) => r.isError || stalled(r) || r.isPending).map((r) => r.refetch()));
  };
  return { data, status, fetchStatus, isPending, isError: failed !== null, error: failed?.error ?? null, refetch } as const;
}
