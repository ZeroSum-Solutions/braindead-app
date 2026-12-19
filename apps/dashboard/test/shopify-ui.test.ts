// Shopify card and Home notice (connections.md C-5, C-7, C-8, C-10, C-11, C-13, C-18).
import type { QueryClient } from "@tanstack/react-query";
import { createElement as h } from "react";
import { describe, expect, it, vi } from "vitest";
import { CONNECTION_RETENTION_LINE, READ_SCOPE_DISCLOSURES } from "@zs/contracts";
import { ShopifyCard } from "../src/components/account/shopify-card";
import { ReconnectNotice } from "../src/components/home/reconnect-notice";
import type { ManagedConnection, PendingManagedConnection } from "../src/lib/api";
import { ApiError } from "../src/lib/api/errors";
import { READ_BLOCKED_MESSAGE, REAUTHORIZE_HOME_LINE, REVOKE_FAILED_MESSAGE, STAFF_ERROR } from "../src/lib/managed-connections";
import { ClaimsUnavailable } from "../src/lib/shopify-claims";
import { failQuery, keys, renderScreen } from "./helpers/render";

vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: () => undefined, replace: () => undefined }), usePathname: () => "/account/connections", }));

const DOM = "halden-rowe.myshopify.com";
const FORM = 'data-testid="shopify-connect-form"';
const ROW = 'data-testid="shopify-row"';
const WAIT = 'data-testid="shopify-waiting"';
const conn = (patch: Partial<ManagedConnection> = {}): ManagedConnection => ({
  id: "b7d9f1a3-5c7e-4a9b-8d1f-000000000001", toolkit: "shopify", accountLabel: "Halden Rowe", accountDomain: DOM,
  status: "active", reauthorizeReason: null, revokeFailed: false, readBlocked: false,
  lastCheckedAt: "2026-11-06T12:00:00.000Z", createdAt: "2026-11-05T12:00:00.000Z", ...patch, });
const rc = (extra: Partial<ManagedConnection> = {}) => conn({ status: "reauthorize", reauthorizeReason: "auth_error", ...extra });
const pending: PendingManagedConnection = { grantId: "g".repeat(43), toolkit: "shopify", shopDomain: DOM, accountLabel: "Halden Rowe",
  expiresAt: "2026-11-06T12:10:00.000Z", tokensWithAccess: 2, };
interface Opts { items?: ManagedConnection[]; pending?: PendingManagedConnection | null;
  notice?: Parameters<typeof ShopifyCard>[0]["notice"];
  waiting?: boolean; staff?: boolean; live?: boolean; fill?: (c: QueryClient) => void;
}
const card = ({ items = [], pending: w = null, notice = null, waiting = false, staff = false, live = false, fill }: Opts = {}) =>
  renderScreen(h(ShopifyCard, { notice, onNotice: () => undefined, waiting, onSettled: () => undefined }), {
    staff, live, fill: (c) => { c.setQueryData(keys.managedConnections, items); c.setQueryData(keys.managedPending, w); fill?.(c); },
  });
const cCard = (patch: Partial<ManagedConnection> = {}, opts: Opts = {}) => card({ items: [conn(patch)], ...opts });
const rCard = (extra: Partial<ManagedConnection> = {}, opts: Opts = {}) => card({ items: [rc(extra)], ...opts });
const native = (c: QueryClient) => c.setQueryData(keys.shopifyClaim, null);
const claimErr = (err: Error) => (c: QueryClient) => failQuery(c, keys.shopifyClaim, err);
const txt = (html: string) => html.replaceAll("<!-- -->", "").replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ");
const tid = (html: string, id: string) =>
  txt(new RegExp(`<([a-z0-9]+)[^>]*data-testid="${id}"[^>]*>[\\s\\S]*?</\\1>`).exec(html)?.[0] ?? "").trim();

describe("ShopifyCard & ReconnectNotice", () => {
  it("gates connect form, native tier, and confirm screen disclosures (C-5, C-7, C-11, C-18)", () => {
    const html = card();
    expect([html.includes(FORM), html.includes('placeholder="your-store.myshopify.com"'), html.includes('data-testid="shopify-confirm"')])
      .toEqual([true, true, false]);
    expect(txt(html)).toContain("Store address"); expect(txt(html)).toContain("Connect Shopify");
    expect(txt(html)).toContain(
      "Let your agents read orders from your Shopify store. They can read only; nothing in your store is changed.", );
    const nat = card({ fill: native });
    expect([nat.includes(FORM), nat.includes("your-store.myshopify.com")]).toEqual([false, false]);
    expect(txt(nat)).toContain("install ZS Business Connections from the Shopify App Store");
    for (const tier of ["native", undefined] as const) { const r = rCard(tier ? { tier } : {}, { fill: native });
      expect([txt(r).includes("open ZS Business Connections in your Shopify admin"), txt(r).includes("Reconnect Halden Rowe")])
        .toEqual([true, false]);
    }
    const leg = rCard({ tier: "composio" }, { fill: native });
    expect([txt(leg).includes("Reconnect Halden Rowe"), leg.includes('data-testid="shopify-reopen-note"')]).toEqual([true, false]);
    expect(txt(leg)).not.toContain("open ZS Business Connections in your Shopify admin");
    for (const err of [new Error("claim status failed"), new ClaimsUnavailable(403)]) {
      const unk = card({ fill: claimErr(err) });
      expect([unk.includes(FORM), unk.includes('data-testid="shopify-native-unknown"')]).toEqual([false, true]);
    }
    expect(card({ fill: claimErr(new ClaimsUnavailable(404)) })).toContain(FORM);
    for (const st of ["active", "reauthorize", "disconnecting"] as const) { const live = cCard({ status: st });
      expect([live.includes(ROW), live.includes(FORM), txt(live).includes("Connect another store")]).toEqual([true, false, false]);
    }
    const ret = cCard({ status: "disconnected", revokeFailed: true });
    expect([ret.includes(FORM), txt(ret).includes("Connect another store")]).toEqual([true, false]);
    const pg = card({ pending });
    expect(pg).toMatch(/<div[^>]*role="region"[^>]*aria-labelledby="shopify-confirm-label"/);
    expect([ tid(pg, "shopify-confirm-question"), tid(pg, "shopify-confirm-domain"), tid(pg, "shopify-confirm-label-value"),
      tid(pg, "shopify-confirm-scopes"), tid(pg, "shopify-confirm-tokens"),
      tid(pg, "shopify-confirm-disclosure"), tid(pg, "shopify-confirm-retention"), ]).toEqual([
      `Connect Halden Rowe (${DOM})?`, DOM, "Halden Rowe", "read_orders", "2 tokens can read this store's orders.",
      READ_SCOPE_DISCLOSURES["connections:read"].replace(/\s+/g, " "), CONNECTION_RETENTION_LINE.replace(/\s+/g, " "), ]);
    for (const s of ["Cancel", "Connect store", "If you did not just connect Shopify, choose Cancel."]) expect(txt(pg)).toContain(s);
    expect(tid(card({ pending: { ...pending, tokensWithAccess: 1 } }), "shopify-confirm-tokens"))
      .toBe("1 token can read this store's orders.");
    expect(tid(card({ pending: { ...pending, tokensWithAccess: 0 } }), "shopify-confirm-tokens")).toBe("None can read orders yet.");
  });

  it("renders rows, notices, staff cache isolation, 404 state, and Home notice (C-8, C-10, C-13, C-18)", () => {
    const act = cCard();
    expect([tid(act, "shopify-status"), tid(act, "shopify-domain"), tid(act, "shopify-warning")]).toEqual(["Connected", DOM, ""]);
    expect([txt(act).includes("Disconnect Halden Rowe"), txt(act).includes("Reconnect Halden Rowe")]).toEqual([true, false]);
    expect(cCard({ accountLabel: null })).toMatch(/<h3[^>]*>halden-rowe\.myshopify\.com<\/h3>/);
    const reauth = rCard();
    expect(tid(reauth, "shopify-status")).toBe("Reconnect needed");
    expect(tid(reauth, "shopify-warning")).toContain("Agents cannot read this store's orders until you reconnect or disconnect it.");
    expect([txt(reauth).includes("Reconnect Halden Rowe"), txt(reauth).includes("Disconnect Halden Rowe")]).toEqual([true, true]);
    expect([reauth.includes('data-testid="shopify-disconnect-copy"'), reauth.includes('data-testid="shopify-reconnect-copy"')])
      .toEqual([false, false]);
    const blk = cCard({ readBlocked: true });
    expect([tid(blk, "shopify-status"), tid(blk, "shopify-warning"), READ_BLOCKED_MESSAGE.includes("app's permissions")])
      .toEqual(["Connected", READ_BLOCKED_MESSAGE, true]);
    expect([txt(blk).includes("Reconnect Halden Rowe"), txt(blk).includes("Disconnect Halden Rowe")]).toEqual([false, true]);
    expect(txt(rCard({ readBlocked: true }))).not.toContain("permissions");
    const ing = cCard({ status: "disconnecting" });
    expect(tid(ing, "shopify-status")).toBe("Disconnecting");
    expect(txt(ing)).toContain("Removing our access and asking Shopify to remove the app's access.");
    expect(txt(ing)).not.toMatch(/Disconnect Halden Rowe|Reconnect Halden Rowe/);
    expect(cCard({ status: "disconnected" })).not.toContain(ROW);
    expect(tid(cCard({ status: "disconnecting", revokeFailed: true }), "shopify-warning")).toBe(REVOKE_FAILED_MESSAGE);
    const unc = cCard({ status: "disconnected", accountLabel: null, revokeFailed: true });
    expect([tid(unc, "shopify-status"), tid(unc, "shopify-warning"), tid(unc, "shopify-domain")])
      .toEqual(["Disconnected", REVOKE_FAILED_MESSAGE, DOM]);
    expect(txt(unc)).not.toMatch(/Disconnect Halden Rowe|Reconnect Halden Rowe|Disconnect halden-rowe/);
    expect(txt(rCard({ tier: "composio" }, { live: true }))).not.toContain("Reconnect Halden Rowe");
    expect(txt(rCard({ tier: "composio" }, { live: true, fill: claimErr(new ClaimsUnavailable(500)) })))
      .not.toContain("Reconnect Halden Rowe");
    for (const t of ["composio", undefined] as const) expect(txt(rCard(t ? { tier: t } : {}))).toContain("Reconnect Halden Rowe");
    const eN = card({ notice: { tone: "error", message: "That connect link expired. Try again from this page." } });
    expect(eN).toMatch(/role="alert"[^>]*data-testid="shopify-return"|data-testid="shopify-return"[^>]*role="alert"/);
    expect([tid(eN, "shopify-return").includes("That connect link expired."), /<button[^>]*aria-label="Dismiss"/.test(eN)])
      .toEqual([true, true]);
    expect(card({ notice: { tone: "success", message: "Shopify connected." } }))
      .toMatch(/role="status"[^>]*data-testid="shopify-return"|data-testid="shopify-return"[^>]*role="status"/);
    expect([tid(card({ waiting: true }), "shopify-waiting"), card({ waiting: false }).includes(WAIT)])
      .toEqual(["Waiting for Shopify to finish connecting.", false]);
    const staff = card({
      staff: true, items: [conn()], pending, waiting: true, notice: { tone: "error", message: "Try again from this page." }, });
    expect([txt(staff).includes("Only an owner can connect or disconnect Shopify."), tid(staff, "shopify-return")])
      .toEqual([true, STAFF_ERROR]);
    for (const s of [FORM, ROW, 'data-testid="shopify-confirm"', WAIT, "Connect store", "Try again from this page."]) {
      expect(staff).not.toContain(s);
    }
    const off = card({ fill: (c) => failQuery(c, keys.managedConnections, new ApiError("not_found", "x", 404)) });
    expect([tid(off, "shopify-not-set-up"), off.includes(FORM)]).toEqual(["Shopify connections are not set up on this server yet.", false]);
    const home = (items: ManagedConnection[] | undefined, s = false) =>
      renderScreen(h(ReconnectNotice), { staff: s, fill: (c) => { if (items) c.setQueryData(keys.managedConnections, items); } });
    const al = home([conn(), rc({ id: "b7d9f1a3-5c7e-4a9b-8d1f-000000000002" })]);
    expect([tid(al, "home-reconnect").includes(REAUTHORIZE_HOME_LINE), al.includes('href="/account/connections"')]).toEqual([true, true]);
    for (const [items, s] of [ [[conn()], false], [[], false], [[conn({ status: "disconnecting" })], false],
      [undefined, false], [[conn({ status: "reauthorize" })], true],
    ] as const) expect(home(items ? [...items] : undefined, s)).not.toContain("home-reconnect");
  });
});
