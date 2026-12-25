// Alerts on this device: browser state, screens, client (approvals.md A-18, A-20; ZSB-38).
import { createHash } from "node:crypto";
import { createElement as h } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApprovalView } from "@zs/contracts";
import { AlertsCard } from "../src/components/account/alerts-card";
import { ApprovalsView } from "../src/components/approvals/approvals-view";
import { linkedNote } from "../src/components/approvals/approvals-model";
import { AlertsLine } from "../src/components/home/alerts-line";
import { SessionGate } from "../src/components/shell/session-gate";
import { alertsHere, subscribeHere, takesAlertsHere, unsubscribeHere, type DeviceAlerts } from "../src/lib/alerts";
import { ApiError } from "../src/lib/api";
import { safeNextUrl, signInHref } from "../src/lib/safe-next";
import { requestSignOut, SessionContext } from "../src/lib/session";
import { act, approvalRow, expectCalls, expectFail, expectHas, expectLacks, FB, httpClient, json, makeDemo, mkKeys, NF, plainText, uid } from "./fixture-kit";
import { failQuery, keys, renderScreen } from "./helpers/render";

let search = "";
vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams(search),
  useRouter: () => ({ push: () => undefined, replace: () => undefined }), usePathname: () => "/approvals" }));
afterEach(() => { search = ""; vi.unstubAllGlobals(); });

const bytes = (fill: number) => new Uint8Array(65).fill(fill).buffer, [KEY, OTHER] = [1, 2].map((n) => Buffer.from(bytes(n)).toString("base64url")) as [string, string];
const ENDPOINT = "https://fcm.googleapis.com/fcm/send/abc", FINGERPRINT = createHash("sha256").update(ENDPOINT).digest("hex");
const device = { id: uid(1), fingerprint: FINGERPRINT, enabledAt: "2026-12-24T08:00:00.000Z" };
type Sub = { endpoint: string; options: { applicationServerKey: ArrayBuffer | null }; unsubscribe: () => Promise<boolean>; toJSON(): unknown };
/** A browser: its permission, and the subscription that its service worker holds. */
function browser({ permission = "granted", bound, agent = "", push = true, standalone = false }: {
  permission?: NotificationPermission; bound?: ArrayBuffer; agent?: string; push?: boolean; standalone?: boolean } = {}) {
  const state = { sub: null as Sub | null, asked: [] as unknown[] };
  const make = (key: ArrayBuffer | null): Sub => ({ endpoint: ENDPOINT, options: { applicationServerKey: key },
    unsubscribe: async () => { state.sub = null; return true; }, toJSON: () => ({ endpoint: ENDPOINT, expirationTime: null, keys: { p256dh: "p", auth: "a" } }) });
  if (bound) state.sub = make(bound);
  const pushManager = { getSubscription: async () => state.sub, subscribe: async (options: { applicationServerKey: string }) => {
    if (state.sub) throw new DOMException("Still subscribed", "InvalidStateError");
    state.asked.push(options); const raw = Buffer.from(options.applicationServerKey, "base64url");
    return (state.sub = make(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.length) as ArrayBuffer));
  } };
  vi.stubGlobal("navigator", { userAgent: agent, platform: "", maxTouchPoints: 0, serviceWorker: { getRegistration: async () => ({ pushManager }), ready: Promise.resolve({ pushManager }) } });
  vi.stubGlobal("Notification", { permission });
  vi.stubGlobal("window", { matchMedia: () => ({ matches: standalone }), ...(push ? { PushManager: {}, Notification: {} } : {}) });
  return state;
}

describe("this browser", () => {
  const here = async (devices = [device], publicKey: string | null = KEY) => { const r = await alertsHere({ publicKey, devices }); return [r.state, r.deviceId]; };
  it("is on only with permission, a subscription to this server's key and a row on the server", async () => {
    browser({ bound: bytes(1) });
    expect([await here(), await here([]), await here([{ ...device, fingerprint: "0".repeat(64) }]), await here([device], null)])
      .toEqual([["on", uid(1)], ["other", null], ["other", null], ["off", null]]);
    browser({ bound: bytes(2) }); expect(await here()).toEqual(["off", null]);
    browser(); expect(await here()).toEqual(["off", null]);
    browser({ permission: "default", bound: bytes(1) }); expect(await here()).toEqual(["off", null]);
    browser({ permission: "denied", bound: bytes(1) }); expect(await here()).toEqual(["blocked", null]);
    browser({ push: false }); expect(await here()).toEqual(["unsupported", null]);
    browser({ push: false, agent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0)" }); expect(await here()).toEqual(["install", null]);
    browser({ push: false, agent: "Mozilla/5.0 (iPhone; CPU iPhone OS 15_0)", standalone: true }); expect(await here()).toEqual(["unsupported", null]);
  });
  it("always makes a new subscription, and drops it without ever holding up a sign-out", async () => {
    const b = browser({ bound: bytes(1) });
    expect(await subscribeHere(KEY)).toEqual({ endpoint: ENDPOINT, keys: { p256dh: "p", auth: "a" } });
    expect(b.asked).toEqual([{ userVisibleOnly: true, applicationServerKey: KEY }]);
    expect([await takesAlertsHere(), await unsubscribeHere(), b.sub, await takesAlertsHere()]).toEqual([true, true, null, false]);
    const stuck = browser({ bound: bytes(1) }); stuck.sub!.unsubscribe = async () => { throw new Error("push service"); };
    expect([await unsubscribeHere(), stuck.sub]).toEqual([false, stuck.sub]);
    const kept = browser({ bound: bytes(1) }); kept.sub!.unsubscribe = async () => false;
    await expect(subscribeHere(KEY)).rejects.toThrow(/kept its old subscription/); expect(kept.asked).toEqual([]);
    vi.stubGlobal("navigator", { serviceWorker: { getRegistration: () => new Promise(() => undefined) } });
    expect(await unsubscribeHere(5)).toBe(false);
    vi.stubGlobal("navigator", { serviceWorker: { getRegistration: async () => { throw new Error("no worker"); } } });
    expect(await unsubscribeHere()).toBe(false);
    vi.stubGlobal("navigator", {});
    expect(await unsubscribeHere()).toBe(true);
    vi.stubGlobal("navigator", { serviceWorker: { ready: new Promise(() => undefined) } });
    await expect(subscribeHere(OTHER, 5)).rejects.toThrow(/service worker/);
  });
});

describe("signing out", () => {
  const answer = (status: number) => (async () => new Response(null, { status })) as typeof fetch;
  it("drops the subscription only once the server ended the session", async () => {
    const b = browser({ bound: bytes(1) }), held = b.sub;
    for (const refused of [answer(401), answer(503), (async () => { throw new TypeError("Failed to fetch"); }) as typeof fetch]) {
      expect([await requestSignOut(refused), b.sub]).toEqual([false, held]);
    }
    expect([await requestSignOut(async () => { expect(b.sub).toBe(held); return new Response(null, { status: 204 }); }), b.sub]).toEqual([true, null]);
  });
});

describe("the screens", () => {
  const show = (state: DeviceAlerts | null, o: { staff?: boolean; publicKey?: string | null } = {}) => {
    const fill = (c: Parameters<typeof failQuery>[0]) => {
      if (state === null) failQuery(c, keys.alerts, new ApiError("server", "")); else c.setQueryData(keys.alerts, { publicKey: o.publicKey === undefined ? KEY : o.publicKey, state, deviceId: null });
    };
    return [AlertsLine, AlertsCard].map((view) => plainText(renderScreen(h(view), { fill, staff: o.staff ?? false }))) as [string, string];
  };
  it("says on Home that alerts are off, whatever the reason, and why in Settings", () => {
    const [home, card] = show("off");
    expectHas(home, ["Alerts are off on this device.", "Turn on alerts"]);
    expectHas(card, ["Alerts are off on this device.", "Turn on alerts", "It never says who or what it is about"]);
    for (const [state, why] of [["blocked", "This browser blocks alerts"], ["install", "Add to Home Screen"], ["unsupported", "This browser cannot show alerts. Everything else works."]] as const) {
      const [line, text] = show(state);
      expectHas(line, ["Alerts are off on this device.", "See why"]);
      expectHas(text, ["Alerts are off on this device.", why]); expectLacks(text, ["Turn on alerts"]);
    }
  });
  it("does not call them off on a phone that still takes somebody else's", () => {
    const [home, card] = show("other");
    expectHas(home, ["Alerts are off for you on this device.", "Turn on alerts"]);
    expectHas(card, ["Somebody else who signed in here may still get theirs on it.", "Turn on alerts", "Turn off alerts"]);
  });
  it("lets a member who does not approve turn off somebody else's, and offers nothing else", () => {
    const [home, card] = [AlertsLine, AlertsCard].map((view) => plainText(renderScreen(h(view), { staff: true, fill: (c) => c.setQueryData(keys.othersAlerts, true) }))) as [string, string];
    expect(home.trim()).toBe(""); expectHas(card, ["Somebody else who signed in here may still get theirs on it.", "Turn off alerts"]);
    expectLacks(card, ["Turn on alerts", "waits for your approval"]);
  });
  it("says nothing on Home while they are on, not known, not offered, or for staff", () => {
    const [home, card] = show("on");
    expect(home.trim()).toBe(""); expectHas(card, ["Alerts are on for this device.", "Turn off alerts"]);
    for (const nothing of [show(null), show("off", { publicKey: null }), show("off", { staff: true })]) expect(nothing.map((t) => t.trim())).toEqual(["", ""]);
  });
});

describe("the link of an alert", () => {
  const row = (n: number, over: Record<string, unknown> = {}) => approvalRow(uid(n), "crm.deal.create", { tenantId: uid(99), type: "deal", id: uid(50 + n) },
    { send: null, contact: null, requester: { kind: "system", name: "enrichment" }, ...over }) as unknown as ApprovalView;
  const screen = (linked: ApprovalView | Error | null, items = [row(1), row(2)]) => renderScreen(h(ApprovalsView), { fill: (c) => {
    c.setQueryData(keys.approvals, { pages: [{ items, nextCursor: null }], pageParams: [null] });
    if (linked instanceof Error) failQuery(c, keys.approval(uid(2)), linked); else if (linked) c.setQueryData(keys.approval(linked.id), linked);
  } });
  const order = (html: string) => [...html.matchAll(/data-approval="([^"]+)"/g)].map((m) => m[1]);
  it("puts its approval first, once, also from a page that is not loaded yet", () => {
    search = `approval=${uid(2)}`;
    expect(order(screen(row(2)))).toEqual([uid(2), uid(1)]);
    search = `approval=${uid(3)}`;
    expect([order(screen(row(3))), screen(row(3)).includes("approval-linked-note")]).toEqual([[uid(3), uid(1), uid(2)], false]);
    search = "approval=%3Cscript%3E"; expect(order(screen(null))).toEqual([uid(1), uid(2)]);
  });
  it("says so when it no longer waits, or is not this person's to see", () => {
    search = `approval=${uid(2)}`;
    expectHas(plainText(screen(row(2, { status: "rejected", standing: "rejected" }), [])), ["The approval you opened no longer waits: it was rejected.", "Nothing is waiting"]);
    for (const old of [screen(new ApiError("not_found", "")), screen(row(2, { status: "rejected", standing: "rejected" }))]) expect(order(old)).toEqual([uid(1)]);
    expectHas(plainText(screen(new ApiError("not_found", ""))), ["The approval you opened is not here."]);
    expect([linkedNote("pending"), linkedNote("expired")]).toEqual([null, "The approval you opened no longer waits: it expired."]);
  });
  it("says when it could not be read, and shows no card from an older answer", () => {
    search = `approval=${uid(3)}`;
    const failed = new ApiError("server", ""), text = "The approval you opened could not be loaded.";
    const with3 = (data: ApprovalView | undefined, items = [row(1)]) => renderScreen(h(ApprovalsView), { fill: (c) => {
      c.setQueryData(keys.approvals, { pages: [{ items, nextCursor: null }], pageParams: [null] }); failQuery(c, keys.approval(uid(3)), failed);
      if (data) c.getQueryCache().find({ queryKey: keys.approval(uid(3)) })!.setState({ data });
    } });
    for (const html of [with3(undefined), with3(row(3))]) { expect(order(html)).toEqual([uid(1)]); expectHas(plainText(html), [text, "Try again"]); }
    expectLacks(plainText(with3(row(3), [row(3)])), [text]);
  });
  it("is kept through sign-in", () => {
    vi.stubGlobal("window", { location: { search: `?approval=${uid(2)}` } });
    const gate = renderScreen(h(SessionContext.Provider, { value: { session: { status: "signed_out", reason: "expired" }, signOut: () => undefined,
      retry: () => undefined, setBusinessName: () => undefined } }, h(SessionGate, null, null)), { live: true });
    expect(gate).toContain(`href="/sign-in?next=%2Fapprovals%3Fapproval%3D${uid(2)}"`);
    vi.unstubAllGlobals();
    const query = `?approval=${uid(2)}`, href = signInHref("/approvals", query);
    expect(href).toBe(`/sign-in?next=%2Fapprovals%3Fapproval%3D${uid(2)}`);
    expect(safeNextUrl(new URL(href, "https://app.example").searchParams.get("next"), "https://app.example")).toBe(`https://app.example/approvals${query}`);
    expect([signInHref("/", ""), signInHref("/customers", `?q=${"y".repeat(600)}`)]).toEqual(["/sign-in", "/sign-in?next=%2Fcustomers"]);
  });
});

describe("the client and the demo", () => {
  const input = { endpoint: ENDPOINT, keys: { p256dh: `B${"A".repeat(86)}`, auth: "A".repeat(22) } };
  it("reads, adds and removes over HTTP, and reads one approval", async () => {
    const approval = approvalRow(uid(2), "crm.deal.create", { tenantId: uid(99), type: "deal", id: uid(52) }, { send: null, contact: null, requester: { kind: "system", name: "enrichment" } });
    const { api, calls } = httpClient([json(200, { publicKey: null, devices: [] }), json(201, act(device)), json(200, act({ id: uid(1), removed: false })), json(200, approval)]), key = mkKeys();
    expect(await api.getAlerts()).toEqual({ publicKey: null, devices: [] });
    expect(await api.addAlertDevice(input, key())).toEqual(device);
    await api.removeAlertDevice(uid(1), key());
    expect(await api.getApproval(uid(2))).toMatchObject({ id: uid(2) });
    expectCalls(calls, [["GET", "/api/v1/alerts"], ["POST", "/api/v1/alerts/devices", { body: input, key: "k-1" }],
      ["DELETE", `/api/v1/alerts/devices/${uid(1)}`, { key: "k-2" }], ["GET", `/api/v1/approvals/${uid(2)}`]]);
  });
  it("offers nothing in the demo until a key is set, and then keeps one row per phone", async () => {
    const demo = makeDemo(), key = mkKeys(), publicKey = input.keys.p256dh;
    expect(await demo.getAlerts()).toEqual({ publicKey: null, devices: [] });
    await expectFail(demo.addAlertDevice(input, key()), NF);
    demo.offerAlerts(publicKey);
    const on = await demo.addAlertDevice(input, key());
    expect([on.fingerprint, await demo.addAlertDevice(input, key()), await demo.getAlerts()]).toEqual([FINGERPRINT, on, { publicKey, devices: [on] }]);
    await demo.removeAlertDevice(on.id, key()); expect((await demo.getAlerts()).devices).toEqual([]);
    const [first] = (await demo.listApprovals()).items;
    expect(await demo.getApproval(first!.id)).toEqual(first);
    await demo.rejectApproval(first!.id, key());
    expect(await demo.getApproval(first!.id)).toMatchObject({ standing: "rejected" });
    await expectFail(demo.getApproval(uid(98)), NF);
    demo.actAs("staff"); await expectFail(demo.getAlerts(), FB);
  });
});
