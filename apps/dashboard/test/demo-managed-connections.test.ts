// Demo managed-tier connections (connections.md C-4, C-5, C-7, C-13).
import { afterEach, describe, expect, it, vi } from "vitest";
import { connectionListSchema, connectionSchema, pendingConnectionSchema } from "@zs/contracts";
import { DEMO_CONNECTIONS_WORKER_MS, DEMO_MANAGED_GRANT_MS } from "../src/lib/api/demo/managed-connections";
import { expectFail, expectFails, FB, makeDemo, mkKeys, NF } from "./fixture-kit";

const [NOW, SHOP, MISSING] = [new Date("2026-11-06T13:00:00.000Z"), "halden-rowe.myshopify.com", "00000000-0000-4000-8000-000000000099"];
const setup = () => {
  const [api, key] = [makeDemo(NOW), mkKeys("mgd")];
  const rows = async () => connectionListSchema.parse({ items: await api.listManagedConnections() }).items;
  const pending = () => api.getPendingManagedConnect();
  const start = (shop = SHOP, tk = "shopify") => api.startManagedConnect(tk, shop);
  const disc = (id: string, opts = key()) => api.disconnectManagedConnection(id, opts);
  const confirm = async () => api.confirmManagedConnect((await pending())?.grantId ?? "x".repeat(43));
  const connect = async (shop = SHOP) => { await start(shop); return connectionSchema.parse(await confirm()); };
  return { api, key, rows, pending, start, disc, confirm, connect };
};
afterEach(() => vi.unstubAllGlobals());

describe("demo adapter: managed connections", () => {
  it("stages grant, validates domain/toolkit/role/config/duplicate, and expires/cancels/revokes", async () => {
    const { api, rows, pending, start, confirm } = setup();
    api.setManagedTokensWithAccess(3);
    expect([await rows(), await pending(), await start(), await rows()])
      .toEqual([[], null, { authorizeUrl: "http://127.0.0.1/account/connections?connection=confirm" }, []]);
    expect(pendingConnectionSchema.parse(await pending())).toEqual({
      grantId: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/), toolkit: "shopify", shopDomain: SHOP, accountLabel: "Halden Rowe",
      expiresAt: new Date(NOW.getTime() + DEMO_MANAGED_GRANT_MS).toISOString(), tokensWithAccess: 3 });
    const connected = await confirm();
    expect(connectionSchema.parse(connected)).toMatchObject({ toolkit: "shopify", accountDomain: SHOP, accountLabel: "Halden Rowe",
      status: "active", revokeFailed: false, reauthorizeReason: null });
    expect([await pending(), await rows()]).toEqual([null, [connected]]);
    await expectFails([SHOP, "other-shop.myshopify.com"].map((s) =>
      [start(s), { kind: "conflict", reason: "already_connected" }] as const));
    expect(await pending()).toBeNull();

    const g = setup();
    for (const bad of ["example.com", "a.myshopify.com.evil.test", "https://a.myshopify.com", "", "-a.myshopify.com"]) {
      await expectFail(g.start(bad), { kind: "validation" }, bad);
    }
    await expectFails([[g.start(SHOP, "gmail"), NF], [g.start(SHOP, "Bad Toolkit"), { kind: "validation" }]]);
    g.api.actAs("staff");
    await expectFails([[g.api.listManagedConnections(), FB], [g.start(), FB], [g.pending(), FB], [g.disc(MISSING), FB]]);
    g.api.actAs("owner");
    g.api.setManagedConnectionsConfigured(false);
    await expectFails([[g.api.listManagedConnections(), NF], [g.start(), NF], [g.pending(), NF]]);

    const e = setup();
    await expectFail(e.api.confirmManagedConnect("x".repeat(43)), NF);
    await e.start();
    const shown = (await e.pending())!;
    await e.start("other-shop.myshopify.com");
    await expectFail(e.api.confirmManagedConnect(shown.grantId), { kind: "conflict", reason: "grant_changed" });
    expect([(await e.pending())?.shopDomain, await e.rows()]).toEqual(["other-shop.myshopify.com", []]);
    e.api.advance(DEMO_MANAGED_GRANT_MS);
    expect(await e.pending()).toBeNull();
    await expectFail(e.confirm(), NF);
    await e.start();
    e.api.expireManagedPendingGrant();
    expect(await e.pending()).toBeNull();
    await e.start();
    expect([await e.api.checkManagedConnectStatus(), await e.api.cancelManagedConnect(), await e.pending(),
      await e.api.cancelManagedConnect(), await e.api.checkManagedConnectStatus()]).toEqual([
      { connection: "confirm" }, { cancelled: true, revokeFailed: false }, null,
      { cancelled: false, revokeFailed: false }, { connection: "error", reason: "expired" }]);
    e.api.setManagedRevokeFails(true);
    await e.start();
    await expect(e.api.cancelManagedConnect()).resolves.toEqual({ cancelled: true, revokeFailed: true });
  });

  it("disconnects with replay/worker/revokeFailed, trims retired rows to 20, and handles reauthorize", async () => {
    const { api, rows, start, disc, connect } = setup();
    const first = connectionSchema.parse(await disc((await connect()).id, { idempotencyKey: "same" }));
    expect([first.status, await disc(first.id, { idempotencyKey: "same" }), (await rows())[0]!.status])
      .toEqual(["disconnecting", first, "disconnecting"]);
    api.advance(DEMO_CONNECTIONS_WORKER_MS);
    expect((await rows())[0]).toMatchObject({ status: "disconnected", revokeFailed: false });
    await expect(start()).resolves.toBeDefined();
    await expectFail(disc(MISSING), NF);
    const ids: string[] = [];
    for (let n = 0; n < 22; n++) {
      const c = await connect(`shop-${n}.myshopify.com`);
      ids.push(c.id);
      await disc(c.id);
      api.advance(DEMO_CONNECTIONS_WORKER_MS);
      await rows();
    }
    const list = await rows(), rowIds = list.map((r) => r.id);
    expect([list.length, list.every((r) => r.status === "disconnected" && r.accountLabel === null),
      rowIds.includes(ids[0]!), rowIds.includes(ids[1]!), rowIds.includes(ids[21]!),
      (await connect("live-shop.myshopify.com")).accountLabel]).toEqual([20, true, false, false, true, "Live Shop"]);

    const rev = setup();
    rev.api.setManagedRevokeFails(true);
    await rev.disc((await rev.connect()).id);
    rev.api.advance(DEMO_CONNECTIONS_WORKER_MS);
    const ra = setup(), a = await ra.connect();
    ra.api.loseManagedConnectionAccess(a.id);
    expect([(await rev.rows())[0], (await ra.rows())[0], await ra.disc(a.id)])
      .toMatchObject([{ status: "disconnected", revokeFailed: true }, { status: "reauthorize", reauthorizeReason: "auth_error" },
        { status: "disconnecting" }]);
    await expectFail(ra.start(), { kind: "conflict", reason: "already_connected" });
  });
});
