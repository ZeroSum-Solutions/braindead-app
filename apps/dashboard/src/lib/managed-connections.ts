import { shopDomainSchema, type Permission } from "@zs/contracts";
import {
  isApiError, type CancelManagedConnectResult, type ManagedConnectionsApi, type ManagedConnectOutcome, type ManagedConnection,
} from "./api";
import {
  buildConfirmErrorNotice, buildConnectErrorMessage, buildReturnNotice,
  CANCELLED_MESSAGE, CONFIRM_EXPIRED_MESSAGE, isGrantChanged, type ReturnNotice,
} from "./calendar-sync";

export { CANCELLED_MESSAGE, CONFIRM_EXPIRED_MESSAGE, isGrantChanged };
export const MANAGE_MANAGED_CONNECTIONS: Permission = "integrations";
export const SHOP_DOMAIN_HELP = "Enter your store's address, such as halden-rowe.myshopify.com.";
export const CONNECTED_MESSAGE = "Shopify connected. Agents with a connections token can now read this store's orders.";
export const GRANT_CHANGED_MESSAGE =
  "Another store is now waiting here. Nothing was connected. Check the store below before you connect.";
export const PENDING_TIMEOUT_MESSAGE = "Shopify has not finished yet. Check again in a moment.";
export const STILL_WAITING_MESSAGE = "Waiting for Shopify to finish connecting.";
export const STAFF_ERROR = "Shopify was not connected. Ask an owner to connect it.";
export const RECONNECT_STILL_DISCONNECTING =
  "This store is still disconnecting. Wait until it shows Disconnected, then connect it again.";
export const REAUTHORIZE_HOME_LINE = "A connected store needs you to reconnect it. Agents cannot read its orders until you do.";
export const DISCONNECT_TITLE = "Disconnect Shopify?";
export const DISCONNECT_WHAT = "Disconnecting stops our access and asks Shopify to remove the app's access.";
export const DISCONNECT_AGENTS = "Agents can no longer read this store's orders.";
export const REVOKE_FAILED_MESSAGE =
  "Shopify did not confirm it removed the app's access. "
  + "In your Shopify admin, open Settings, then Apps, and remove the app to end its access.";
export const READ_BLOCKED_MESSAGE =
  "Shopify is blocking agents from reading this store's orders because the app's permissions in the store do not allow it. " +
  "Reconnecting will not fix this: the store's app permissions need to change.";
export const RECONNECT_TITLE = "Reconnect Shopify?";
export const RECONNECT_WHAT = "Reconnect disconnects the current link first, then sends you to Shopify to approve the app again.";
export const RECONNECT_NATIVE_WHAT =
  "Reconnect disconnects the old link first. The old link was made before the Shopify App Store app, and Shopify cannot reauthorize it.";
export const RECONNECT_NATIVE_NEXT =
  "Then you get a code here. Install ZS Business Connections from the Shopify App Store, " +
  "open it in your Shopify admin and enter the code there.";
export const RECONNECT_NATIVE_CONFIRM = "You confirm the store here when it has entered the code.";
export const STATUS_POLLS = 5;
export const STATUS_POLL_MS = 2_000;
export const RECONNECT_POLLS = 15;
export const RECONNECT_POLL_MS = 2_000;
const UNKNOWN_RETURN = "Shopify could not be connected. Try again from this page.";
const ALREADY_CONNECTED = "This store is already connected.";
const PENDING_KEY = "zs-managed-pending";
const PENDING_REMEMBER_MS = 10 * 60_000;

export const RETURN_REASONS: Readonly<Record<string, string>> = {
  invalid_attempt: "That connect link expired or is not valid. Try again from this page.",
  browser_mismatch: "Finish connecting in the same browser you started in. Try again from this page.",
  attempt_changed: "Another connect started in this browser while you were on Shopify. Nothing changed. Try again from this page.",
  forbidden: "Only an owner can connect Shopify. Nothing changed.",
  rate_limited: "Too many tries. Wait a few minutes, then connect again.",
  conflict: "This store changed while you were on Shopify. Check its status below, then connect again if you need to.",
  not_connected: "Shopify did not finish connecting. Nothing changed. Try again from this page.",
  expired: "That connect link expired. Try again from this page.",
  provider_unavailable: "We could not reach Shopify to finish connecting. Try again in a minute.",
  unavailable: "We could not reach the server to finish connecting. Try again in a minute.",
};
export const REAUTHORIZE_MESSAGES = {
  provider_status: "Shopify says the connection needs approval again.",
  auth_error: "Shopify no longer accepts the saved access.",
} as const;

export function parseShopDomain(input: string): string | null {
  let text = input.trim().toLowerCase().replace(/^https?:\/\//, "").split(/[/?#]/, 1)[0] ?? "";
  if (!text) return null;
  if (!text.includes(".")) text = `${text}.myshopify.com`;
  const parsed = shopDomainSchema.safeParse(text);
  return parsed.success ? parsed.data : null;
}
export const returnNotice = (outcome: string | null, reason: string | null) =>
  buildReturnNotice(outcome, reason, CONNECTED_MESSAGE, RETURN_REASONS, UNKNOWN_RETURN);
export const confirmErrorNotice = (error: unknown) => buildConfirmErrorNotice(error, {
  grantChanged: GRANT_CHANGED_MESSAGE, conflict: RETURN_REASONS.conflict!,
  forbidden: RETURN_REASONS.forbidden!, fallback: UNKNOWN_RETURN, alreadyConnected: ALREADY_CONNECTED,
});
export const connectErrorMessage = (error: unknown) => buildConnectErrorMessage(error, {
  notFound: "Shopify connections are not set up on this server yet.",
  forbidden: "Only an owner can connect Shopify.",
  extra: (e) => e instanceof DisconnectPendingError ? e.message
    : isApiError(e, "rate_limited") ? RETURN_REASONS.rate_limited!
    : isApiError(e, "conflict") ? (e.reason === "already_connected" ? ALREADY_CONNECTED : RETURN_REASONS.conflict!)
    : isApiError(e, "validation") ? SHOP_DOMAIN_HELP : null,
});

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
export interface PollOptions { stopped?: () => boolean; sleep?: (ms: number) => Promise<void>; polls?: number; delayMs?: number }
export async function pollConnectStatus(
  check: () => Promise<ManagedConnectOutcome>,
  { stopped = () => false, sleep = defaultSleep, polls = STATUS_POLLS, delayMs = STATUS_POLL_MS }: PollOptions = {},
): Promise<ManagedConnectOutcome | "timeout" | "stopped"> {
  for (let asked = 0; asked < polls; asked += 1) {
    await sleep(delayMs);
    if (stopped()) return "stopped";
    const outcome = await check();
    if (stopped()) return "stopped";
    if (outcome.connection !== "pending") return outcome;
  }
  return "timeout";
}

type PendingStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;
const tryStore = <T>(fn: () => T, fallback: T): T => { try { return fn(); } catch { return fallback; } };
export const pendingStorage = (): PendingStorage | undefined => tryStore(() => globalThis.sessionStorage, undefined);
export const rememberPending = (s: PendingStorage | undefined, now: number) => {
  tryStore(() => s?.setItem(PENDING_KEY, String(now + PENDING_REMEMBER_MS)), undefined);
};
export const pendingRemembered = (s: PendingStorage | undefined, now: number) => tryStore(() => {
  const until = Number(s?.getItem(PENDING_KEY));
  return Number.isFinite(until) && until > now;
}, false);
export const forgetPending = (s: PendingStorage | undefined) => { tryStore(() => s?.removeItem(PENDING_KEY), undefined); };

export class DisconnectPendingError extends Error {
  constructor() { super(RECONNECT_STILL_DISCONNECTING); this.name = "DisconnectPendingError"; }
}
export async function waitUntilDisconnected(
  connectionId: string, read: () => Promise<readonly ManagedConnection[]>,
  { sleep = defaultSleep, polls = RECONNECT_POLLS, delayMs = RECONNECT_POLL_MS }: Pick<PollOptions, "sleep" | "polls" | "delayMs"> = {},
): Promise<void> {
  for (let asked = 0; asked < polls; asked += 1) {
    if (asked > 0) await sleep(delayMs);
    const row = (await read()).find((item) => item.id === connectionId);
    if (!row || row.status === "disconnected") return;
  }
  throw new DisconnectPendingError();
}
export async function disconnectForNativeInstall(
  api: Pick<ManagedConnectionsApi, "disconnectManagedConnection" | "listManagedConnections">,
  connection: Pick<ManagedConnection, "id">, idempotencyKey: string,
  wait: Pick<PollOptions, "sleep" | "polls" | "delayMs"> = {},
): Promise<void> {
  const result = await api.disconnectManagedConnection(connection.id, { idempotencyKey });
  if (result.status !== "disconnected") await waitUntilDisconnected(connection.id, () => api.listManagedConnections(), wait);
}
export async function reconnectStore(
  api: Pick<ManagedConnectionsApi, "disconnectManagedConnection" | "listManagedConnections" | "startManagedConnect">,
  connection: Pick<ManagedConnection, "id" | "toolkit" | "accountDomain">, idempotencyKey: string,
  wait: Pick<PollOptions, "sleep" | "polls" | "delayMs"> = {},
): Promise<{ authorizeUrl: string }> {
  await disconnectForNativeInstall(api, connection, idempotencyKey, wait);
  return api.startManagedConnect(connection.toolkit, connection.accountDomain);
}

// Live row in same ms counts as newer too (reconnect under fixed clock).
const hasNewer = (items: readonly ManagedConnection[], item: ManagedConnection) => items.some((o) => {
  if (o.id === item.id || o.toolkit !== item.toolkit || o.accountDomain !== item.accountDomain) return false;
  const [mine, theirs] = [Date.parse(item.createdAt), Date.parse(o.createdAt)];
  return theirs > mine || (theirs === mine && o.status !== "disconnected");
});
export const currentConnections = (items: readonly ManagedConnection[]) =>
  items.filter((item) => item.status !== "disconnected" || (item.revokeFailed && !hasNewer(items, item)));
export const needsReauthorize = (items: readonly ManagedConnection[] | undefined) =>
  items?.some((item) => item.status === "reauthorize") ?? false;
export const cancelNotice = (result: CancelManagedConnectResult): ReturnNotice => result.revokeFailed
  ? { tone: "error", message: `${CANCELLED_MESSAGE} ${REVOKE_FAILED_MESSAGE}` }
  : { tone: "info", message: CANCELLED_MESSAGE };
export const reauthorizeMessage = (reason: ManagedConnection["reauthorizeReason"]) =>
  `${reason !== null ? REAUTHORIZE_MESSAGES[reason] : "Shopify access ended."} ` +
  "Agents cannot read this store's orders until you reconnect or disconnect it.";

export type ReconnectPath = "composio" | "native_install" | "reopen" | "none";
export function reconnectPath(
  connection: Pick<ManagedConnection, "tier">, state: "native" | "off" | "unknown" | "pending",
): ReconnectPath {
  if (state === "unknown" || state === "pending") return "none";
  if (connection.tier === "native") return "reopen";
  return state === "off" ? "composio" : connection.tier === "composio" ? "native_install" : "reopen";
}
