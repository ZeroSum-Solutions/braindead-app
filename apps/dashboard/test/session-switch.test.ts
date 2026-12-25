// A tab stops when another tab signs in as someone else: the cookies, and so the company behind every request, are shared.
import { createElement as h } from "react";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SwitchedTab } from "../src/components/shell/session-gate";
import { createHttpClient } from "../src/lib/api/http-client";
import { onOtherSignIn, setOpenedFor } from "../src/lib/opened-for";
import { requestSignOut, sessionChange, watchSession, type Session } from "../src/lib/session";
import { cancelClaim, confirmClaim, getClaim, startClaim } from "../src/lib/shopify-claims";

const MINE = { tenantId: "t-1", userId: "u-1" };
const as = (tenantId: string, userId: string, over = {}): Session => ({ status: "signed_in", tenantId, userId, role: "owner", ...over });
const ME = as("t-1", "u-1"), OTHER = as("t-2", "u-2", { businessName: "Second Company", email: "two@example.com" });
const STOPPED = { status: "switched", businessName: "Second Company", email: "two@example.com" };
const settle = () => new Promise((r) => setTimeout(r, 20));

let browser = 0;
const stops: (() => void)[] = [];
afterEach(() => { browser += 1; for (const stop of stops.splice(0)) stop(); });
/** One tab of this test's browser: `read` is what the server says about the shared cookies. */
function tab(read: () => Promise<Session>, mine: Parameters<typeof watchSession>[0] = MINE) {
  const view = new EventTarget(), page = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const changed = vi.fn(), reads = vi.fn(read);
  const stop = watchSession(mine, changed, { read: reads, view, page, channel: new BroadcastChannel(`browser-${browser}`) });
  stops.push(stop);
  return { view, page, changed, reads, stop, focus: () => view.dispatchEvent(new Event("focus")) };
}

describe("a tab whose browser signed in as someone else", () => {
  it("tells another company or person from the same one, a sign-out, and an answer that says nothing", () => {
    expect([sessionChange(MINE, OTHER), sessionChange(MINE, as("t-1", "u-2")), sessionChange(MINE, as("t-2", "u-1"))])
      .toEqual([STOPPED, { status: "switched" }, { status: "switched" }]);
    expect(sessionChange(MINE, { status: "signed_out", reason: "expired" })).toEqual({ status: "signed_out", reason: "expired" });
    // Someone who is still signing up in another tab: this tab stops, and does not finish it for them.
    expect(sessionChange(MINE, { status: "signed_out", reason: "no_workspace", userId: "u-2" })).toEqual({ status: "switched" });
    const same: Session[] = [as("t-1", "u-1", { role: "staff" }), { status: "unavailable" }, { status: "loading" }];
    expect(same.map((s) => sessionChange(MINE, s))).toEqual([null, null, null]);
  });

  it("watches a pending sign-up and stops when another tenantless user signs in", async () => {
    const mine = { tenantId: null, userId: "u-1" };
    let userId = mine.userId;
    const t = tab(async () => ({ status: "signed_out", reason: "no_workspace", userId }), mine);
    t.focus(); await settle();
    expect(t.changed).not.toHaveBeenCalled();
    expect(sessionChange(mine, ME)).toBeNull();
    expect(sessionChange(mine, OTHER)).toEqual(STOPPED);
    userId = "u-2"; t.focus();
    await vi.waitFor(() => expect(t.changed.mock.calls).toEqual([[{ status: "switched" }]]));
  });

  it("looks each time the person comes back, stops once, and looks no more after that", async () => {
    let now = ME;
    const t = tab(async () => now);
    const back = [t.focus, () => t.view.dispatchEvent(new Event("pageshow")), () => t.page.dispatchEvent(new Event("visibilitychange"))];
    for (const event of back) { event(); await settle(); }
    t.page.visibilityState = "hidden"; back[2]!(); await settle();
    expect(t.reads).toHaveBeenCalledTimes(3);
    expect(t.changed).not.toHaveBeenCalled();
    now = OTHER; t.focus(); await settle();
    t.page.visibilityState = "visible";
    for (const event of back) event();
    await settle();
    expect([t.reads.mock.calls.length, t.changed.mock.calls]).toEqual([4, [[STOPPED]]]);
  });

  it("is told by the tab that opens, before the person comes back, and the new tab asks nothing itself", async () => {
    let now = ME;
    const first = tab(async () => now);
    await settle();
    expect(first.reads).not.toHaveBeenCalled();
    now = OTHER;
    const second = tab(async () => now);
    await vi.waitFor(() => expect(first.changed.mock.calls).toEqual([[STOPPED]]));
    expect(second.reads).not.toHaveBeenCalled();
  });

  it("looks again when the sign-in came during a look, and says nothing once it is closed", async () => {
    const answers = [ME, OTHER], t = tab(async () => { await settle(); return answers.shift()!; });
    t.focus(); t.focus();
    await vi.waitFor(() => expect(t.changed.mock.calls).toEqual([[STOPPED]]));
    const closed = tab(async () => { await settle(); return OTHER; });
    closed.focus(); closed.stop();
    await settle(); await settle();
    expect([closed.reads.mock.calls.length, closed.changed.mock.calls]).toEqual([1, []]);
  });

  it("says with every request whom the tab was opened for", async () => {
    const sent: (string | null)[] = [];
    const answer = async (_url: unknown, init?: RequestInit) => {
      sent.push(new Headers(init?.headers).get("X-ZS-Opened-For")); return Response.json({}, { status: 404 });
    };
    vi.stubGlobal("fetch", answer);
    try {
      const api = createHttpClient({ baseUrl: "/api", fetch: answer as typeof fetch });
      const ask = () => Promise.allSettled([api.getBusiness(), api.startExport({ idempotencyKey: "k" }), getClaim(), startClaim(), requestSignOut()]);
      await ask();
      expect(sent.splice(0)).toEqual([null, null, null, null, null]);
      setOpenedFor(MINE);
      await ask();
      expect(sent).toEqual(["t-1/u-1", "t-1/u-1", "t-1/u-1", "t-1/u-1", "t-1/u-1"]);
    } finally { vi.unstubAllGlobals(); }
  });

  it("stops at every refused request, also when the caller shows the error in its own way", async () => {
    let details: object = { reason: "other_sign_in" };
    const answer = async () => Response.json({ error: { code: "Unauthorized", message: "m", details } }, { status: 401 });
    vi.stubGlobal("fetch", answer);
    const stopped = vi.fn(), off = onOtherSignIn(stopped);
    try {
      const api = createHttpClient({ baseUrl: "/api", fetch: answer as typeof fetch });
      const calls = [() => api.checkManagedConnectStatus(), getClaim, startClaim, () => confirmClaim("c"), () => cancelClaim("c"), requestSignOut];
      for (const [i, call] of calls.entries()) { await Promise.allSettled([call()]); expect(stopped).toHaveBeenCalledTimes(i + 1); }
      details = {}; // A session that has ended is no other sign-in.
      await Promise.allSettled(calls.map((call) => call()));
      off(); details = { reason: "other_sign_in" };
      await Promise.allSettled(calls.map((call) => call()));
      expect(stopped).toHaveBeenCalledTimes(calls.length);
    } finally { off(); vi.unstubAllGlobals(); }
  });

  it("names the new sign-in and starts afresh from Home", () => {
    const html = renderToString(h(SwitchedTab, { businessName: "Second Company", email: "two@example.com" }));
    for (const text of ["This tab has stopped", 'href="/"',
      "Another tab signed in to Second Company as two@example.com. Nothing from the earlier session is kept here."]) expect(html).toContain(text);
    expect(renderToString(h(SwitchedTab, {}))).toContain("Another tab signed in. Nothing");
  });
});
