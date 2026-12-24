// Home shows only API data: wallet (D-4) and connections (G-5, C-13), never sample meters/accounts/amounts.
import type { QueryClient } from "@tanstack/react-query";
import { createElement as h } from "react";
import { describe, expect, it, vi } from "vitest";
import type { WalletSummary } from "@zs/contracts";
import { HomeView } from "../src/components/home/home-view";
import { ApiError, type CalendarConnection, type ManagedConnection } from "../src/lib/api";
import { createDemoAdapter } from "../src/lib/api/demo/adapter";
import { combineChecklist, connectionChecklist, type ChecklistRead } from "../src/lib/connection-rows";
import { WALLET_POLL_MS } from "../src/lib/queries";
import { expectHas, expectLacks, FB, plainText, rej } from "./fixture-kit";
import { failQuery, keys, renderScreen } from "./helpers/render";

vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: () => undefined, replace: () => undefined }), usePathname: () => "/" }));
const id = (n: number) => `0b7e5c1a-9d2f-4a3b-8c6d-1e2f3a4b5c${String(n).padStart(2, "0")}`;
const CAL: CalendarConnection = { id: id(70), provider: "google", resourceId: id(61), calendarId: "primary",
  accountEmail: "owner@example.com", status: "active", lastSyncedAt: "2026-11-06T10:00:00.000Z",
  lastError: null, createdAt: "2026-11-01T10:00:00.000Z" };
const STORE: ManagedConnection = { id: id(80), toolkit: "shopify", accountLabel: "Halden Rowe", accountDomain: "halden-rowe.myshopify.com",
  status: "active", reauthorizeReason: null, revokeFailed: false, readBlocked: false,
  lastCheckedAt: "2026-11-06T10:00:00.000Z", createdAt: "2026-11-01T10:00:00.000Z" };
const cal = (o: Partial<CalendarConnection> = {}) => ({ ...CAL, ...o });
const sto = (o: Partial<ManagedConnection> = {}) => ({ ...STORE, ...o });
const WALLET: WalletSummary = { currency: "usd", balance: 4118, reserved: 250, available: 3868 };
const SAMPLE = /sample data|Sample data|Coming soon|Wallet and usage|top-up\b.*\$\d|Instagram|Google Business/;
const SRV = new ApiError("server", "We could not reach the server.", 503);
const home = (fill: (c: QueryClient) => void, staff = false) =>
  renderScreen(h(HomeView), { staff, fill: (c) => { c.setQueryData(keys.resources, []); fill(c); } });
const homeTxt = (fill: (c: QueryClient) => void, staff = false) => plainText(home(fill, staff));
const seed = (c: QueryClient, cs: CalendarConnection[] = [CAL], ms: ManagedConnection[] = [STORE], w = WALLET) => {
  c.setQueryData(keys.wallet, w); c.setQueryData(keys.calendarConnections, cs); c.setQueryData(keys.managedConnections, ms);
};

describe("Home without sample data", () => {
  it("counts pending approvals in the headline, and does not claim all is well before it knows (A-17)", () => {
    vi.useFakeTimers({ now: new Date("2026-11-06T15:00:00.000Z"), toFake: ["Date"] });
    try {
      const line = (count?: (c: QueryClient) => void) => /(One thing needs|Nothing needs|Couldn't check everything)[^.]*\./.exec(homeTxt((c) => {
        seed(c); c.setQueryData(keys.threads, { pages: [{ items: [], nextCursor: null }], pageParams: [null] });
        c.setQueryData(keys.bookings({ from: new Date().toISOString(), limit: 4 }), { items: [] }); count?.(c);
      }))?.[0];
      expect([line((c) => c.setQueryData(keys.approvalCount, { pending: 3 })), line((c) => c.setQueryData(keys.approvalCount, { pending: 0 })),
        line((c) => failQuery(c, keys.approvalCount, SRV)), line()])
        .toEqual(["One thing needs you today.", "Nothing needs you right now.", "Couldn't check everything.", undefined]);
    } finally { vi.useRealTimers(); }
  });

  it("renders real wallet/connections and handles empty, loading, failed, polling, sync, and disconnect", () => {
    const html = home((c) => seed(c)), body = plainText(html);
    expectLacks(html, ['data-testid="sample-badge"', 'role="meter"']);
    expectHas(html, ['data-testid="checklist-google_calendar"', 'data-testid="checklist-shopify"']);
    expectLacks(body, [SAMPLE, /\d+ of \d+|held for sends/]);
    expectHas(body, ["Available $38.68", "$2.50 held for jobs in progress, of $41.18", "1 booking calendar syncing busy times",
      "Halden Rowe", "No connection needs you", "Google Calendar and Shopify are in Connections"]);
    const empty = homeTxt((c) => seed(c, [], [], { currency: "usd", balance: 0, reserved: 0, available: 0 }));
    expectHas(empty, ["No money in the wallet yet"]);
    expectLacks(empty, ["Available", "Everything is connected"]);
    expect(empty.match(/Not connected/g)?.length).toBeGreaterThanOrEqual(2);
    const loading = home(() => undefined);
    expect(loading).toContain('aria-label="Loading the wallet"');
    expect(plainText(loading)).not.toMatch(SAMPLE);
    const failed = homeTxt((c) => {
      failQuery(c, keys.wallet, SRV); failQuery(c, keys.calendarConnections, SRV); c.setQueryData(keys.managedConnections, []);
    });
    expectHas(failed, ["Try again"]);
    expectLacks(failed, [/Available|booking calendar/]);
    let cache: QueryClient | null = null;
    home((c) => { cache = c; seed(c); });
    const opts = cache!.getQueryCache().find({ queryKey: keys.wallet })!.options as {
      refetchInterval?: unknown; refetchOnWindowFocus?: unknown;
    };
    expect([opts.refetchInterval, opts.refetchOnWindowFocus]).toEqual([WALLET_POLL_MS, true]);
    const wait = homeTxt((c) => seed(c, [cal({ lastSyncedAt: null })], [sto({ status: "disconnecting" })]));
    expectHas(wait, ["1 booking calendar waiting for the first sync", "Disconnecting halden-rowe.myshopify.com"]);
    expectLacks(wait, [/syncing busy times|Not connected/]);
    const err = homeTxt((c) => seed(c, [cal({ lastError: "run_deadline" })]));
    expectHas(err, ["Sync problem", "The last sync took too long."]);
    expect(err).not.toContain("syncing busy times");
  });

  it("handles owner reauth, 403/503 partial failures, legacy 404, and staff restrictions", () => {
    expectHas(homeTxt((c) => seed(c, [CAL], [sto({ status: "reauthorize", reauthorizeReason: "auth_error" })])),
      ["1 connection needs you", "Needs action"]);
    const old = homeTxt((c) => { c.setQueryData(keys.wallet, WALLET); c.setQueryData(keys.calendarConnections, [CAL]);
      failQuery(c, keys.managedConnections, new ApiError("not_found", "We could not find that.", 404)); });
    expectHas(old, ["Google Calendar is in Connections"]);
    expect(old).not.toContain("Shopify");
    const refHtml = home((c) => { c.setQueryData(keys.wallet, WALLET); c.setQueryData(keys.calendarConnections, [CAL]);
      failQuery(c, keys.managedConnections, new ApiError("forbidden", "You do not have access to that.", 403)); });
    expect(refHtml).toContain('data-testid="checklist-shopify"');
    expectHas(plainText(refHtml), ["Couldn't read Shopify", "Couldn't check everything.", "Try again"]);
    expect(plainText(refHtml)).not.toContain("No connection needs you");
    expectHas(homeTxt((c) => { c.setQueryData(keys.wallet, WALLET);
      c.setQueryData(keys.calendarConnections, [cal({ status: "reauthorize" })]);
      failQuery(c, keys.managedConnections, SRV); }), ["1 connection needs you", "Reconnect", "Couldn't check the others.",
      "Couldn't read Shopify", "Couldn't check everything."]);
    expectHas(homeTxt((c) => { c.setQueryData(keys.wallet, WALLET); failQuery(c, keys.calendarConnections, SRV);
      c.setQueryData(keys.managedConnections, [sto({ status: "reauthorize", reauthorizeReason: "auth_error" })]); }),
    ["1 connection needs you", "Couldn't read Google Calendar"]);
    const staffHtml = home((c) => { c.setQueryData(keys.wallet, WALLET); c.setQueryData(keys.calendarConnections, [CAL]); }, true);
    expectLacks(staffHtml, ["wallet-title", 'data-testid="checklist-shopify"']);
    expect(staffHtml).toContain('data-testid="checklist-google_calendar"');
    expectHas(plainText(staffHtml), ["Google Calendar is in Connections"]);
    expectLacks(plainText(staffHtml), ["$38.68", "Shopify"]);
    expect(homeTxt((c) => c.setQueryData(keys.calendarConnections, []), true)).toContain("An owner can connect it");
    const sr = homeTxt((c) => c.setQueryData(keys.calendarConnections, [cal({ status: "reauthorize" })]), true);
    expectHas(sr, ["Ask an owner to reconnect it.", "Needs an owner", "No connection needs you", "None need you"]);
    expect(sr).not.toMatch(/\bReconnect\b|\d+ connections? needs? you|One thing needs you|\b1 needs you/);
  });
});

describe("connections checklist, read combiner, and demo wallet", () => {
  const read = <T,>(o: Partial<ChecklistRead<T>>): ChecklistRead<T> => ({ data: undefined, status: "pending", fetchStatus: "idle",
    isPending: true, isError: false, error: null, refetch: async () => undefined, ...o });
  const done = <T,>(data: T, o: Partial<ChecklistRead<T>> = {}) => read<T>({ data, status: "success", isPending: false, ...o });
  const oth = (n: number, d: string, o: Partial<ManagedConnection> = {}) => sto({ id: id(n), accountDomain: d, accountLabel: null, ...o });
  const chk = connectionChecklist;

  it("maps calendar/managed states, keeps revoke warnings until replaced, names problem stores, gates Reconnect", () => {
    expect([chk([], null).map((i) => [i.id, i.status]), chk([cal({ status: "reauthorize" })], [STORE]).map((i) => i.status),
      chk([cal({ status: "disconnected" })], [sto({ readBlocked: true })]).map((i) => i.status),
      chk([CAL], [sto({ status: "disconnected" })])[1]]).toMatchObject([
      [["google_calendar", "off"]], ["action", "ok"], ["off", "action"], { status: "off", actionLabel: null }]);
    for (const [cs, exp] of [
      [[CAL], { status: "ok", badge: "Connected", detail: "1 booking calendar syncing busy times" }],
      [[cal({ lastSyncedAt: null })], { status: "pending", badge: "Waiting",
        detail: expect.stringContaining("waiting for the first sync") }],
      [[cal({ lastError: "too_many_changes" })], { status: "warn", badge: "Sync problem",
        detail: expect.stringContaining("Too many changes") }],
      [[CAL, cal({ id: id(71), resourceId: id(62), lastSyncedAt: null })], { status: "pending" }],
      [[cal({ status: "disconnecting" })], { status: "pending", badge: "Disconnecting",
        detail: expect.stringContaining("Removing its busy times") }],
      [[cal({ status: "disconnecting", lastError: "revoke_failed" })], { status: "warn", badge: "Disconnect stuck",
        detail: expect.stringContaining("still block slots") }],
      [[cal({ status: "disconnecting", lastError: "token_unreadable" })],
        { detail: expect.stringContaining("could not read the saved Google access") }],
      [[CAL, cal({ id: id(72), status: "disconnecting", lastError: "revoke_failed", createdAt: "2026-10-01T10:00:00.000Z" })],
        { status: "ok" }],
    ] as const) expect(chk([...cs], null)[0]).toMatchObject(exp);
    const unrev = sto({ status: "disconnected", revokeFailed: true });
    const reauth = oth(82, "north.myshopify.com", { status: "reauthorize", reauthorizeReason: "auth_error" });
    const [u1, u2] = [oth(83, "south.myshopify.com", { status: "disconnected", revokeFailed: true }),
      oth(84, "east.myshopify.com", { status: "disconnected", revokeFailed: true })];
    const row = chk([], [reauth, u1])[1]!;
    expect([chk([], [sto({ status: "disconnecting" })])[1], chk([], [unrev])[1],
      chk([], [unrev, sto({ id: id(81), createdAt: "2026-11-05T10:00:00.000Z" })])[1],
      chk([], [unrev, sto({ id: id(85) })])[1], chk([], [sto({ status: "disconnected" })])[1]!.status, row,
      chk([cal({ status: "reauthorize" })], null)[0],
      chk([cal({ status: "reauthorize" })], null, { canManageCalendars: false })[0]]).toMatchObject([
      { status: "pending", badge: "Disconnecting", actionLabel: null },
      { status: "action", actionLabel: "See steps", detail: expect.stringContaining("Remove the app in your Shopify admin") },
      { status: "ok", detail: "Halden Rowe" }, { status: "ok", detail: "Halden Rowe" }, "off",
      { status: "action", actionLabel: "Reconnect" }, { status: "action", actionLabel: "Reconnect" },
      { status: "warn", actionLabel: null, badge: "Needs an owner", detail: expect.stringContaining("Ask an owner to reconnect it.") }]);
    expectHas(row.detail, ["reconnect", "south.myshopify.com"]);
    expect(chk([], [u1, u2])[1]!.detail).toContain("south.myshopify.com and east.myshopify.com");
  });

  it("combines checklist reads and enforces demo wallet role/offline/expired session", async () => {
    const failed = read<ManagedConnection[]>({ status: "error", isPending: false, isError: true, error: SRV });
    const combined = combineChecklist(done([CAL]), failed);
    expect([combineChecklist(done([CAL], { fetchStatus: "paused" }), read({ fetchStatus: "fetching" })),
      combineChecklist(done([CAL]), read({ fetchStatus: "paused" })).fetchStatus,
      combined.status, combined.data?.map((r) => [r.id, r.badge]),
      combineChecklist(read({ status: "error", isPending: false, isError: true }), failed).data]).toEqual([
      expect.objectContaining({ status: "pending", fetchStatus: "fetching", data: undefined }), "paused",
      "error", [["google_calendar", "Connected"], ["shopify", "Couldn't check"]], undefined]);
    const demo = createDemoAdapter();
    await expect(demo.getWallet()).resolves.toMatchObject({ currency: "usd" });
    demo.actAs("staff"); await rej(demo.getWallet(), FB);
    demo.actAs("owner"); demo.setOffline(true); await rej(demo.getWallet(), { kind: "network" });
    demo.setOffline(false); demo.expireSession(); await rej(demo.getWallet(), { kind: "unauthorized" });
  });
});
