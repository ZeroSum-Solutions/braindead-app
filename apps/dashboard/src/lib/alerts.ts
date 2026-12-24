// Alerts on this device (approvals.md A-18, A-20). The browser holds the subscription; our server keeps a copy.
import type { AlertStatus, AlertSubscription } from "@zs/contracts";

/**
 * `other`: this browser still takes alerts, but not for this member: somebody whose session ended turned them on here.
 * `blocked`: the browser refuses alerts from this site. `install`: an iPhone or iPad shows them only for an app on its Home Screen.
 */
export type DeviceAlerts = "on" | "off" | "other" | "blocked" | "install" | "unsupported";
export interface AlertsHere { publicKey: string | null; state: DeviceAlerts; deviceId: string | null }

const registration = async () => ("serviceWorker" in navigator ? await navigator.serviceWorker.getRegistration() : undefined) ?? null;
const subscription = async () => await (await registration())?.pushManager?.getSubscription() ?? null;
const base64url = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const boundTo = (sub: PushSubscription, publicKey: string) =>
  sub.options.applicationServerKey !== null && base64url(sub.options.applicationServerKey) === publicKey;
const fingerprint = async (endpoint: string) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(endpoint)))].map((b) => b.toString(16).padStart(2, "0")).join("");
const needsInstall = () => (/iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1))
  && !window.matchMedia("(display-mode: standalone)").matches;

/** Asks the browser nothing that shows a prompt. */
export async function alertsHere({ publicKey, devices }: AlertStatus): Promise<AlertsHere> {
  const is = (state: DeviceAlerts, deviceId: string | null = null): AlertsHere => ({ publicKey, state, deviceId });
  if (publicKey === null) return is("off");
  if (!("serviceWorker" in navigator && "PushManager" in window && "Notification" in window)) return is(needsInstall() ? "install" : "unsupported");
  if (Notification.permission === "denied") return is("blocked");
  const sub = Notification.permission === "granted" ? await subscription() : null;
  if (!sub || !boundTo(sub, publicKey)) return is("off");
  const own = await fingerprint(sub.endpoint), device = devices.find((d) => d.fingerprint === own);
  return device ? is("on", device.id) : is("other");
}
/** The worker that is running. Just after the first visit it still installs, and a browser subscribes only through one that runs. */
const running = (waitMs: number) => Promise.race([navigator.serviceWorker.ready, new Promise<never>((_, fail) => {
  setTimeout(() => fail(new Error("The app's service worker is not installed yet")), waitMs);
})]);
/** After the person allowed alerts: a new subscription, bound to the server's key. An old one could still be somebody else's. */
export async function subscribeHere(publicKey: string, waitMs = 10_000): Promise<AlertSubscription> {
  const manager = (await running(waitMs)).pushManager;
  await (await manager.getSubscription())?.unsubscribe();
  // A browser that kept the old one would hand it out again, and the other member's alerts would go on arriving unseen.
  if (await manager.getSubscription()) throw new Error("The browser kept its old subscription");
  const { endpoint, keys } = (await manager.subscribe({ userVisibleOnly: true, applicationServerKey: publicKey })).toJSON();
  return { endpoint: endpoint ?? "", keys: { p256dh: keys?.p256dh ?? "", auth: keys?.auth ?? "" } };
}
/** For a member who gets no alerts of their own: does this browser still take somebody else's? */
export const takesAlertsHere = async (): Promise<boolean> =>
  "Notification" in window && Notification.permission === "granted" && await subscription() !== null;
/** Never fails and never waits long. True only when this browser holds no subscription any more. Once the browser dropped it, the push service refuses the next alert and our server forgets the device. */
export const unsubscribeHere = (waitMs = 2_000): Promise<boolean> => Promise.race([
  subscription().then((sub) => sub?.unsubscribe()).then(subscription).then((left) => left === null, () => false),
  new Promise<boolean>((done) => { setTimeout(() => done(false), waitMs); }),
]);
