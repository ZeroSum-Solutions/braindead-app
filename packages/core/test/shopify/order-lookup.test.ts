// Order lookup (connections.md C-31, C-32) against Postgres and FakeShopify. Every buyer is synthetic.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { asService, type Transaction } from "@zs/db";
import { createTestDatabase, createTwoTenantFixture, type TestDatabase, type TwoTenantFixture } from "@zs/db/testing";
import { shopifyOrderLookupResponseSchema } from "@zs/contracts";
import { createLocalShopifyPort, createShopifyClient, createShopifyNativeWorker, handleShopifyOperation, parseSealKeys,
  type HubPort, type ShopifyNativeReport, type ShopifyWorkerOps } from "../../src/index.js";
import { sealToken } from "../../src/shopify/seal.js";
import { addMember, makeClock, seedConnection, T0, type TestClock } from "../connections/harness.js";
import { CLIENT_ID, CLIENT_SECRET, FakeShopify, SHOP, SHOP_GID, type FakeOrder } from "./fake-shopify.js";

const SHOP_B = "other-store.myshopify.com", SHOP_B_GID = "gid://shopify/Shop/9002";
const ADA = "ada@example.com", BOB = "bob@example.com";
const KEYS = parseSealKeys({ current: Buffer.alloc(32, 7).toString("base64"), currentId: "k1" });
const NOT_MATCHED = { outcome: "not_matched" };

let db: TestDatabase, fx: TwoTenantFixture, fake: FakeShopify, clock: TestClock, reports: ShopifyNativeReport[];
let worker: ReturnType<typeof makeNative>, connA: string, connB: string;
const members: Record<string, string> = {};
const q = (sql: string, p?: unknown[]) => db.pool.query(sql, p);

const onService = <T>(w: (tx: Transaction) => Promise<T>) => asService(db.servicePool, w);
const makeNative = (o: { on?: boolean; fetch?: typeof fetch; service?: typeof onService } = {}) => createShopifyNativeWorker({
  service: o.service ?? onService, clock, hub: {} as HubPort, newId: randomUUID, report: (e) => reports.push(e),
  client: createShopifyClient({
    clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, apiVersion: "2026-10", fetch: o.fetch ?? fake.fetch, timeoutMs: 1000,
  }),
  config: {
    clientId: CLIENT_ID, secrets: { current: CLIENT_SECRET }, sealKeys: KEYS, graceDays: 7,
    orderReplies: o.on !== false,
  },
});
/** A live install with its own token. */
async function install(shop: string, gid: string) {
  const access = `shpat_${randomUUID()}`, refresh = `shprt_${randomUUID()}`;
  fake.currentAccess.add(access); fake.tokenShop.set(access, shop); fake.currentRefresh.add(refresh);
  const s = sealToken(KEYS, { shopId: gid, column: "access" }, access), r = sealToken(KEYS, { shopId: gid, column: "refresh" }, refresh);
  await q(`INSERT INTO shopify_installs (shop_id,shop_domain,shop_name,scopes,status,access_sealed,access_key_id,refresh_sealed,
      refresh_key_id,access_expires_at,refresh_expires_at,installed_at,created_at,updated_at)
    VALUES ($1,$2,'Test store','read_orders','live',$3,$4,$5,$6,$7,$8,$9,$9,$9)`,
  [gid, shop, s.text, s.keyId, r.text, r.keyId, new Date(T0 + 3_600_000), new Date(T0 + 7_776_000_000), new Date(T0)]);
}
async function connect(tenantId: string, shop: string, gid: string): Promise<string> {
  const id = randomUUID();
  await q(`INSERT INTO connections (tenant_id,id,tier,toolkit,external_account_id,account_domain,account_label,status,connected_by,
      last_checked_at,created_at,updated_at) VALUES ($1,$2,'native','shopify',$3,$4,'Test store','active',$5,$6,$6,$6)`,
  [tenantId, id, gid, shop, members[tenantId], new Date(T0)]);
  return id;
}
const order = (id: number, name: string, email: unknown, more: Partial<FakeOrder> = {}): FakeOrder =>
  ({ id, name, email, created_at: "2026-11-01T10:00:00Z", ...more });
const ask = (orderNumber: string, replyEmail = ADA, tenantId = fx.a.tenantId) =>
  createLocalShopifyPort(worker).orderLookup({ tenantId, orderNumber, replyEmail });
const queries = () => fake.calls.filter((c) => c.url.endsWith("/graphql.json")).map((c) => String(c.body?.query));
const rowsOf = async () => (await q("SELECT id, status, last_error_code FROM connections ORDER BY id")).rows;
/** Runs `hook` after the nth GraphQL answer, before the worker sees it. */
const afterRead = (n: number, hook: () => unknown): typeof fetch => async (i, init) => {
  const r = await fake.fetch(i, init);
  if (String(i).endsWith("/graphql.json") && queries().length === n) await hook();
  return r;
};

beforeAll(async () => {
  db = await createTestDatabase(); fx = await createTwoTenantFixture(db);
  for (const t of [fx.a.tenantId, fx.b.tenantId]) members[t] = (await addMember(fx, t, "owner")).memberId;
}, 120_000);
afterAll(async () => { await db?.close(); });
beforeEach(async () => {
  for (const t of ["connections", "shopify_installs", "shopify_locks"]) await q(`DELETE FROM ${t}`);
  fake = new FakeShopify(); clock = makeClock(); fake.now = () => clock.now(); reports = []; worker = makeNative();
  await install(SHOP, SHOP_GID); await install(SHOP_B, SHOP_B_GID);
  connA = await connect(fx.a.tenantId, SHOP, SHOP_GID); connB = await connect(fx.b.tenantId, SHOP_B, SHOP_B_GID);
  fake.orders = [order(1, "#1001", ADA), order(2, "#1002", BOB), order(3, "#10010", ADA), order(4, "#1003", null)];
  fake.ordersByShop = { [SHOP_B]: [order(9, "#2001", ADA)] };
});

describe("who an order is told to (C-31)", () => {
  it("answers only for the exact number and the exact buyer address, and says the same thing every other way", async () => {
    const matched = { outcome: "matched", connectionId: connA, orderId: "1", order: {
      name: "#1001", placedAt: "2026-11-01T10:00:00.000Z", cancelled: false, progress: "not_shipped", shipments: [], truncated: false } };
    for (const [number, email] of [["1001", ADA], ["#1001", ADA], ["  # 1001 ", ` ${ADA.toUpperCase()} `]] as const)
      expect(await ask(number, email), number).toStrictEqual(matched);

    const refusals = {
      "another buyer's order": await ask("1002"), "no such order": await ask("9999"), "the start of a number": await ask("100"),
      "no email on the order": await ask("1003"), "a plus tag": await ask("1001", "ada+shop@example.com"),
      "a dot": await ask("1001", "a.da@example.com"), "another domain": await ask("1001", "ada@example.org"),
      "the other tenant's order": await ask("2001"),
    };
    for (const [why, out] of Object.entries(refusals)) expect(out, why).toStrictEqual(NOT_MATCHED);
    // No report says which it was, or holds an address.
    expect([JSON.stringify([refusals, reports]).includes("@"), new Set(reports.map((r) => r.kind === "order_lookup" && r.code))])
      .toEqual([false, new Set(["answered"])]);
  });

  it("treats two orders with one name, an unusable buyer address and a missing prefix as no match", async () => {
    fake.orders = [order(1, "#1001", ADA), order(2, "1001", ADA), order(5, "#5", " "), order(6, "#6", "ada@éxample.com"),
      order(8, "EN1008", ADA), order(9, "#9", " Ada@Example.COM "), order(10, "#10", "\u212Aate@example.com")];
    for (const number of ["1001", "5", "6", "1008"]) expect(await ask(number), number).toStrictEqual(NOT_MATCHED);
    expect(await ask("en1008")).toMatchObject({ outcome: "matched", order: { name: "EN1008" } });
    // Shopify keeps the case a buyer typed. A letter that only folds to ASCII is another mailbox.
    expect([await ask("9"), await ask("10", "kate@example.com")]).toMatchObject([{ outcome: "matched", orderId: "9" }, NOT_MATCHED]);
  });

  it("refuses a number that could carry search syntax before anything is read", async () => {
    for (const bad of ["1001 OR name:1002", "*", "1001*", "name:1", "10\"01", "", "#", "##1", "-1", "1-", "1".repeat(41), "１００１", "ſ1"]) {
      const raw = JSON.stringify({ tenantId: fx.a.tenantId, orderNumber: bad, replyEmail: ADA });
      expect(await handleShopifyOperation(worker, "order_lookup", raw), bad).toMatchObject({ status: 400 });
    }
    expect([fake.calls.length, reports]).toEqual([0, []]);
  });

  it("reads each tenant's own store with its own token", async () => {
    expect([await ask("2001", ADA, fx.b.tenantId), await ask("1001", ADA, fx.b.tenantId), await ask("2001"), await ask("1001", ADA, randomUUID())])
      .toMatchObject([{ outcome: "matched", connectionId: connB, orderId: "9" }, NOT_MATCHED, NOT_MATCHED, { outcome: "not_connected" }]);
    const hosts = fake.calls.map((c) => [new URL(c.url).host, fake.tokenShop.get(c.headers["x-shopify-access-token"]!)]);
    expect([hosts.every(([host, owner]) => host === owner), hosts.map(([h]) => h)]).toEqual([true, [SHOP_B, SHOP_B, SHOP_B, SHOP]]);
  });

  it("reads nothing when the install at that domain is another shop than the connection's", async () => {
    await q("DELETE FROM connections WHERE id=$1", [connA]);
    await connect(fx.a.tenantId, SHOP, "gid://shopify/Shop/7");
    expect([await ask("1001"), fake.calls.length]).toEqual([{ outcome: "unavailable" }, 0]);
  });
});

describe("the two reads (C-32)", () => {
  it("asks for one order's email only after exactly one name is equal, even when Shopify ignores the search", async () => {
    await ask("1001");
    const [find, read] = queries(), never = /customer|phone|address|total|price|lineItems/i;
    expect([queries().length, never.test(find!), /email/i.test(find!), never.test(read!), /\bemail\b/.test(read!), Math.max(...fake.costs) <= 1000])
      .toEqual([2, false, false, false, true, true]);
    expect(fake.calls.map((c) => c.body?.variables)).toEqual([{ first: 50, query: "name:1001" }, { id: "gid://shopify/Order/1" }]);

    fake.calls.length = 0; fake.ignoreSearch = true;
    expect([await ask("1001"), await ask("9999"), queries().length]).toMatchObject([{ outcome: "matched", orderId: "1" }, NOT_MATCHED, 3]);
  });

  it("does not decide when more loosely matching names are left than it read", async () => {
    // The right order, or a second one with its name, may be on the page that was not read.
    const others = Array.from({ length: 49 }, (_, i) => order(100 + i, `#1001${i}`, BOB));
    fake.orders = [order(1, "#1001", ADA), ...others];
    expect(await ask("1001")).toMatchObject({ outcome: "matched", orderId: "1" });
    fake.orders = [...fake.orders, order(2, "1001", BOB)];
    expect(await ask("1001")).toStrictEqual({ outcome: "unavailable" });
    fake.orders = fake.orders.slice(1);
    expect(await ask("1001")).toStrictEqual(NOT_MATCHED);
    fake.ignoreSearch = true; fake.orders = [...fake.orders, order(1, "#1001", ADA)]; fake.calls.length = 0;
    expect([await ask("1001"), queries().length]).toEqual([{ outcome: "unavailable" }, 1]);
  });

  it("tells nobody that an order was not found when it changed or went away between the reads", async () => {
    for (const later of [[order(1, "#7777", ADA)], []]) {
      worker = makeNative({ fetch: afterRead(1, () => { fake.orders = later; }) });
      fake.orders = [order(1, "#1001", ADA)]; fake.calls.length = 0;
      expect([await ask("1001"), queries().length]).toEqual([{ outcome: "unavailable" }, 2]);
    }
  });

  it("never reads a denied or failed answer as no match, and leaves the connection alone on a denial", async () => {
    const before = await rowsOf();
    fake.graphqlErrors = [{ message: "Access denied for email field.", extensions: { code: "ACCESS_DENIED" } }];
    expect(await ask("1001")).toStrictEqual({ outcome: "permission_denied" });
    fake.graphqlErrors = [{ message: "This app is not approved to access the email field." }];
    expect(await ask("1001")).toStrictEqual({ outcome: "unavailable" });
    fake.graphqlErrors = null;
    for (const [status, outcome] of [[403, "permission_denied"], [429, "rate_limited"], [500, "unavailable"]] as const) {
      fake.failGraphql = { status };
      expect(await ask("1001"), String(status)).toStrictEqual({ outcome });
    }
    fake.failGraphql = null; fake.calls.length = 0;
    // The second read is the one that asks for the email.
    worker = makeNative({ fetch: afterRead(1, () => { fake.graphqlErrors = [{ extensions: { code: "ACCESS_DENIED" } }]; }) });
    expect([await ask("1001"), queries().length, await rowsOf()]).toEqual([{ outcome: "permission_denied" }, 2, before]);
    expect(reports.map((r) => r.kind === "order_lookup" && r.code))
      .toEqual(["permission_denied", "unavailable", "permission_denied", "rate_limited", "unavailable", "permission_denied"]);
  });

  it("does not turn a second read that failed, or an answer it cannot use, into no match", async () => {
    for (const [status, outcome] of [[429, "rate_limited"], [500, "unavailable"], [401, "needs_reconnect"]] as const) {
      fake.failGraphql = null; fake.calls.length = 0;
      worker = makeNative({ fetch: afterRead(1, () => { fake.failGraphql = { status }; }) });
      expect([await ask("1001"), queries().length], String(status)).toEqual([{ outcome }, 2]);
    }
  });

  it("says unavailable, never no match, for an answer that is not what was asked for", async () => {
    fake.orders = [order(1, "#1001", ADA, { created_at: "x" })];
    expect(await ask("1001")).toStrictEqual({ outcome: "unavailable" });
    const row = { id: "gid://shopify/Order/1", name: "#1001" }, list = (...nodes: unknown[]) => ({ orders: { nodes, pageInfo: { hasNextPage: false } } });
    const { email, ...noEmail } = { ...row, email: BOB, createdAt: "2026-11-01T10:00:00Z", fulfillments: [] }, read = { ...noEmail, email };
    /** Answers the first read, then the second. */
    const scripted = async (first: unknown, second?: unknown) => {
      let n = 0;
      worker = makeNative({ fetch: async () => new Response(JSON.stringify({ data: (n += 1) === 1 ? first : second }), { headers: { "content-type": "application/json" } }) });
      return [await ask("1001"), n];
    };
    for (const first of [{}, { orders: null }, { orders: { ...list().orders, nodes: null } }, { orders: { nodes: [] } }, list(null), list("#1001"),
      list({ id: row.id }), list({ ...row, name: 1001 }), list({ name: row.name }), list({ ...row, id: "gid://shopify/Customer/1" }), list(row, { id: row.id })])
      expect(await scripted(first), JSON.stringify(first)).toEqual([{ outcome: "unavailable" }, 1]);
    for (const second of [{}, { order: null }, { order: "x" }, { order: { ...read, id: "gid://shopify/Order/2" } }, { order: { ...read, name: null } },
      { order: noEmail }, { order: { ...read, email: { address: ADA } } }])
      expect(await scripted(list(row), second), JSON.stringify(second)).toEqual([{ outcome: "unavailable" }, 2]);
    // The same answers, complete, are a decision.
    expect([await scripted(list()), await scripted(list(row), { order: read }), await scripted(list(row), { order: { ...read, email: null } })])
      .toEqual([[NOT_MATCHED, 1], [NOT_MATCHED, 2], [NOT_MATCHED, 2]]);
  });

  it("logs a lookup that the database broke, once, and still fails", async () => {
    const logged: unknown[][] = [[], [], []];
    // Reading the connection, reading the token, and reading the connection again.
    for (const at of [0, 1, 2]) {
      let n = 0; reports = [];
      worker = makeNative({ service: (w) => ((n += 1) === at + 1 ? Promise.reject(new Error("no database")) : onService(w)) });
      await expect(ask("1001")).rejects.toThrow("no database");
      logged[at] = reports;
    }
    const line = (connectionId: string | null) => [{ kind: "order_lookup", tenantId: fx.a.tenantId, connectionId, code: "failed", ms: 0 }];
    expect(logged).toEqual([line(null), line(connA), line(connA)]);
  });

  it("answers busy, needs_reconnect or not_connected when it cannot get a token, and asks for no order", async () => {
    const stale = () => q("UPDATE shopify_installs SET access_expires_at=$2 WHERE shop_id=$1", [SHOP_GID, new Date(T0 - 1000)]);
    await stale();
    await q("INSERT INTO shopify_locks (shop_domain,held_until,holder) VALUES ($1,$2,$3)", [SHOP, new Date(T0 + 20_000), randomUUID()]);
    expect([await ask("1001"), fake.calls.length]).toEqual([{ outcome: "busy" }, 0]);
    await q("DELETE FROM shopify_locks");
    // The caller's deadline reaches the refresh too.
    let seen: AbortSignal | null | undefined; const ac = new AbortController();
    worker = makeNative({ fetch: async (i, init) => { seen ??= init?.signal; ac.abort(); init?.signal?.throwIfAborted(); return fake.fetch(i, init); } });
    expect([await worker.orderLookup({ tenantId: fx.a.tenantId, orderNumber: "1001", replyEmail: ADA }, ac.signal), seen?.aborted, fake.calls.length])
      .toEqual([{ outcome: "unavailable" }, true, 0]);
    worker = makeNative(); fake.currentRefresh.clear();
    expect([await ask("1001"), queries().length]).toEqual([{ outcome: "needs_reconnect" }, 0]);
    await q("DELETE FROM shopify_installs WHERE shop_id=$1", [SHOP_GID]);
    await q("UPDATE connections SET status='active', reauthorize_reason=NULL, last_error_code=NULL WHERE id=$1", [connA]);
    expect([await ask("1001"), queries().length]).toEqual([{ outcome: "not_connected" }, 0]);
  });

  it("marks the install and only its connection on a 401", async () => {
    fake.uninstalled = true;
    expect(await ask("1001")).toStrictEqual({ outcome: "needs_reconnect" });
    expect(Object.fromEntries((await rowsOf()).map((r) => [r.id, r.status]))).toEqual({ [connA]: "reauthorize", [connB]: "active" });
    fake.calls.length = 0;
    expect([await ask("1001"), fake.calls.length]).toEqual([{ outcome: "needs_reconnect" }, 0]);
    // The connection alone decides, even while the install still has a good token.
    fake.uninstalled = false;
    await q("UPDATE shopify_installs SET status='live' WHERE shop_id=$1", [SHOP_GID]);
    expect([await ask("1001"), fake.calls.length]).toEqual([{ outcome: "needs_reconnect" }, 0]);
  });

  it("asks Shopify nothing when off, unconnected, disconnecting, disconnected or on the managed tier", async () => {
    worker = makeNative({ on: false });
    expect([await ask("1001"), reports])
      .toEqual([{ outcome: "off" }, [{ kind: "order_lookup", tenantId: fx.a.tenantId, connectionId: null, code: "off", ms: 0 }]]);
    worker = makeNative();
    await q("UPDATE connections SET status='disconnecting' WHERE id=$1", [connA]);
    expect(await ask("1001")).toStrictEqual({ outcome: "not_connected" });
    await q("UPDATE connections SET status='disconnected', account_label=NULL WHERE id=$1", [connA]);
    expect(await ask("1001")).toStrictEqual({ outcome: "not_connected" });
    // Managed tier, for a store that also has a live native install.
    await seedConnection(fx, { tenantId: fx.a.tenantId, memberId: members[fx.a.tenantId]!, accountId: "ca_managed", domain: SHOP });
    expect([await ask("1001"), fake.calls.length]).toEqual([{ outcome: "not_connected" }, 0]);
  });

  it("drops the order when the connection changed while Shopify answered", async () => {
    worker = makeNative({ fetch: afterRead(2, () =>
      q("UPDATE connections SET status='reauthorize', reauthorize_reason='auth_error' WHERE id=$1", [connA])) });
    expect(await ask("1001")).toStrictEqual({ outcome: "needs_reconnect" });
    fake.calls.length = 0;
    await q("UPDATE connections SET status='active', reauthorize_reason=NULL WHERE id=$1", [connA]);
    worker = makeNative({ fetch: afterRead(2, async () => {
      await q("UPDATE connections SET status='disconnecting' WHERE id=$1", [connA]);
      await q("UPDATE connections SET status='disconnected', account_label=NULL WHERE id=$1", [connA]);
    }) });
    expect([await ask("1001"), queries().length]).toEqual([{ outcome: "not_connected" }, 2]);
  });

  it("drops the order when another store took the connection's place, and re-checks a no match too", async () => {
    const swap = async () => {
      await q("UPDATE connections SET status='disconnecting' WHERE tenant_id=$1 AND status='active'", [fx.a.tenantId]);
      await q("UPDATE connections SET status='disconnected', account_label=NULL WHERE tenant_id=$1", [fx.a.tenantId]);
      await connect(fx.a.tenantId, "third-store.myshopify.com", "gid://shopify/Shop/9003");
    };
    worker = makeNative({ fetch: afterRead(2, swap) });
    expect([await ask("1001"), queries().length]).toEqual([{ outcome: "not_connected" }, 2]);
    await q("DELETE FROM connections WHERE tenant_id=$1", [fx.a.tenantId]); await connect(fx.a.tenantId, SHOP, SHOP_GID);
    fake.calls.length = 0; worker = makeNative({ fetch: afterRead(1, swap) });
    expect([await ask("9999"), queries().length]).toEqual([{ outcome: "not_connected" }, 1]);
  });

  it("hands the caller's deadline to Shopify", async () => {
    const ac = new AbortController(), input = { tenantId: fx.a.tenantId, orderNumber: "1001", replyEmail: ADA };
    let seen: AbortSignal | undefined;
    const ops = { orderLookup: async (_i: unknown, s?: AbortSignal) => { seen = s; return NOT_MATCHED; } } as unknown as ShopifyWorkerOps;
    await createLocalShopifyPort(ops).orderLookup(input, ac.signal);
    expect(seen).toBe(ac.signal);
    fake.hangGraphql = true;
    const started = performance.now();
    expect([await worker.orderLookup(input, AbortSignal.timeout(50)), performance.now() - started < 900]).toEqual([{ outcome: "unavailable" }, true]);
  });
});

describe("the order in our own words (C-32)", () => {
  const read = async (fulfillments: unknown, more: Partial<FakeOrder> = {}) => {
    fake.orders = [order(1, "#1001", ADA, { fulfillments, ...more })];
    const out = await ask("1001");
    if (out.outcome !== "matched") throw new Error(out.outcome);
    return out.order;
  };
  const ship = (displayStatus: unknown, trackingInfo: unknown[] = [], status = "SUCCESS") => ({ status, displayStatus, trackingInfo });

  it("maps progress, cancellation and shipment status from fixed lists, and drops void shipments", async () => {
    const progress: Record<string, string> = {
      UNFULFILLED: "not_shipped", OPEN: "not_shipped", REQUEST_DECLINED: "not_shipped", IN_PROGRESS: "preparing",
      PENDING_FULFILLMENT: "preparing", PARTIALLY_FULFILLED: "part_shipped", FULFILLED: "shipped", ON_HOLD: "on_hold",
      SCHEDULED: "scheduled", FULFILLMENT_NOT_REQUIRED: "no_shipping_needed", constructor: "unknown", NEW_WORD: "unknown",
    };
    for (const [theirs, ours] of Object.entries(progress))
      expect((await read([], { fulfillmentStatus: theirs })).progress, theirs).toBe(ours);
    const check = async (rows: [unknown, string][]) =>
      expect((await read(rows.map(([s]) => ship(s)))).shipments.map((s) => s.status)).toEqual(rows.map(([, s]) => s));
    await check([["LABEL_PRINTED", "preparing"], ["LABEL_PURCHASED", "preparing"], ["SUBMITTED", "preparing"], ["CONFIRMED", "preparing"],
      ["FULFILLED", "shipped"], ["MARKED_AS_FULFILLED", "shipped"], [null, "shipped"]]);
    await check([["CARRIER_PICKED_UP", "in_transit"], ["IN_TRANSIT", "in_transit"], ["OUT_FOR_DELIVERY", "out_for_delivery"],
      ["READY_FOR_PICKUP", "ready_for_pickup"], ["PICKED_UP", "picked_up"], ["ATTEMPTED_DELIVERY", "delivery_attempted"],
      ["DELAYED", "delayed"], ["DELIVERED", "delivered"], ["NOT_DELIVERED", "problem"], ["NEW_WORD", "unknown"]]);
    expect(await read([ship("IN_TRANSIT", [], "CANCELLED"), ship("IN_TRANSIT", [], "ERROR"), ship("CANCELED"), ship("LABEL_VOIDED"),
      ship("IN_TRANSIT", [], "FAILURE"), ship(null, [], "FAILURE"), null, ship("FAILURE")], { cancelledAt: "2026-11-02T10:00:00Z" })).toEqual({
      name: "#1001", placedAt: "2026-11-01T10:00:00.000Z", cancelled: true, progress: "not_shipped",
      shipments: [{ status: "problem", parcels: [] }], truncated: false });
    // Not a success yet, or a word we do not know: still a shipment, and never called shipped.
    expect((await read([ship(null, [], "PENDING"), ship("CONFIRMED", [], "OPEN"), ship(null, [], "NEW_WORD"), ship("IN_TRANSIT", [], "NEW_WORD")]))
      .shipments.map((s) => s.status)).toEqual(["unknown", "preparing", "unknown", "in_transit"]);
  });

  it("keeps tracking that fits, nulls what does not, and says when some was left out", async () => {
    const good = { company: "Royal Mail", number: "AB 123-456", url: "https://track.example.com/p?n=AB123" };
    const parcels = (await read([ship("IN_TRANSIT", [good, { ...good, company: "two\nlines" }, { ...good, number: "<b>1</b>" },
      { ...good, url: "http://track.example.com/" }]), ship("IN_TRANSIT", [{ ...good, url: "https://zs-test-store.myshopify.com/1/orders/x" },
      { ...good, url: "https://user:pw@track.example.com/" }, { ...good, url: `https://track.example.com/${"a".repeat(500)}` },
      { ...good, url: "https://track.example.com/a b" }, { company: "", number: null, url: null }])])).shipments.flatMap((s) => s.parcels);
    const all = { carrier: good.company, trackingNumber: good.number, trackingUrl: good.url };
    expect(parcels).toEqual([all, { ...all, carrier: null }, { ...all, trackingNumber: null }, ...Array(5).fill({ ...all, trackingUrl: null })]);

    // Text that is no URL at all is dropped too: no error, and one log line.
    const text = ["", "N/A", "www.example.com/1", "https://a b", "https://x.example.com:99999/", "https:track.example.com/1", 7, null];
    reports.length = 0;
    expect([(await read([ship("IN_TRANSIT", text.slice(0, 5).map((url) => ({ ...good, url }))),
      ship("IN_TRANSIT", text.slice(5).map((url) => ({ ...good, url })))])).shipments.flatMap((s) => s.parcels), reports.length])
      .toEqual([Array(8).fill({ ...all, trackingUrl: null }), 1]);

    // The read stops at 11, so one void among them can hide a twelfth.
    const hidden = await read([...Array.from({ length: 10 }, () => ship("IN_TRANSIT")), ship("CANCELED"), ship("IN_TRANSIT")]);
    expect([hidden.shipments.length, hidden.truncated]).toEqual([10, true]);
    const many = await read(Array.from({ length: 11 }, () => ship("IN_TRANSIT")));
    const crowded = await read([ship("IN_TRANSIT", Array.from({ length: 6 }, () => good))]);
    const exact = await read(Array.from({ length: 10 }, () => ship("IN_TRANSIT", Array.from({ length: 5 }, () => good))));
    expect([[many.shipments.length, many.truncated], [crowded.shipments[0]!.parcels.length, crowded.truncated],
      [exact.shipments.length, exact.truncated]]).toEqual([[10, true], [5, true], [10, false]]);
  });

  it("has no room for the buyer's address in an answer, and keeps the number, order and addresses out of the log", async () => {
    const matched = await ask("1001"), text = JSON.stringify(matched);
    expect([/@|email/i.test(text), shopifyOrderLookupResponseSchema.safeParse({ ...matched, buyerEmail: ADA }).success,
      shopifyOrderLookupResponseSchema.safeParse({ outcome: "not_matched", reason: "other_buyer" }).success]).toEqual([false, false, false]);
    await ask("1002");
    worker = makeNative({ fetch: afterRead(2, () => { clock.ms += 40; }) }); fake.calls.length = 0;
    await ask("1001");
    expect(reports.pop()).toMatchObject({ code: "answered", ms: 40 });
    expect(reports).toEqual(Array(2).fill({ kind: "order_lookup", tenantId: fx.a.tenantId, connectionId: connA, code: "answered", ms: 0 }));
  });
});
