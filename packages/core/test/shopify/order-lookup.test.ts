// Order lookup (connections.md C-31, C-32) against Postgres and FakeShopify. Every buyer is synthetic.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { asService } from "@zs/db";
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

const makeNative = (o: { on?: boolean; fetch?: typeof fetch } = {}) => createShopifyNativeWorker({
  service: (w) => asService(db.servicePool, w), clock, hub: {} as HubPort, newId: randomUUID, report: (e) => reports.push(e),
  client: createShopifyClient({
    clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, apiVersion: "2026-10", fetch: o.fetch ?? fake.fetch, timeoutMs: 1000,
  }),
  config: {
    clientId: CLIENT_ID, secrets: { current: CLIENT_SECRET }, sealKeys: KEYS, graceDays: 7,
    ...(o.on === false ? {} : { orderReplies: true }),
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
    const matched = { outcome: "matched", connectionId: connA, orderId: "1", order: { name: "#1001", progress: "not_shipped" } };
    for (const [number, email] of [["1001", ADA], ["#1001", ADA], ["  # 1001 ", ` ${ADA.toUpperCase()} `]] as const)
      expect(await ask(number, email), number).toMatchObject(matched);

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
      order(7, "#7", { address: ADA }), order(8, "EN1008", ADA)];
    for (const number of ["1001", "5", "6", "7", "1008"]) expect(await ask(number), number).toStrictEqual(NOT_MATCHED);
    expect(await ask("en1008")).toMatchObject({ outcome: "matched", order: { name: "EN1008" } });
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

  it("compares the name again on the order it read", async () => {
    worker = makeNative({ fetch: afterRead(1, () => { fake.orders = [order(1, "#7777", ADA)]; }) });
    expect(await ask("1001")).toStrictEqual(NOT_MATCHED);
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
  });

  it("marks the install and only its connection on a 401", async () => {
    fake.uninstalled = true;
    expect(await ask("1001")).toStrictEqual({ outcome: "needs_reconnect" });
    expect(Object.fromEntries((await rowsOf()).map((r) => [r.id, r.status]))).toEqual({ [connA]: "reauthorize", [connB]: "active" });
    fake.calls.length = 0;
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
    await seedConnection(fx, { tenantId: fx.a.tenantId, memberId: members[fx.a.tenantId]!, accountId: "ca_managed" });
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
      ship("FAILURE")], { cancelledAt: "2026-11-02T10:00:00Z" })).toEqual({
      name: "#1001", placedAt: "2026-11-01T10:00:00.000Z", cancelled: true, progress: "not_shipped",
      shipments: [{ status: "problem", parcels: [] }], truncated: false });
  });

  it("keeps tracking that fits, nulls what does not, and says when some was left out", async () => {
    const good = { company: "Royal Mail", number: "AB 123-456", url: "https://track.example.com/p?n=AB123" };
    const parcels = (await read([ship("IN_TRANSIT", [good, { ...good, company: "two\nlines" }, { ...good, number: "<b>1</b>" },
      { ...good, url: "http://track.example.com/" }]), ship("IN_TRANSIT", [{ ...good, url: "https://zs-test-store.myshopify.com/1/orders/x" },
      { ...good, url: "https://user:pw@track.example.com/" }, { ...good, url: `https://track.example.com/${"a".repeat(500)}` },
      { ...good, url: "https://track.example.com/a b" }, { company: "", number: null, url: null }])])).shipments.flatMap((s) => s.parcels);
    const all = { carrier: good.company, trackingNumber: good.number, trackingUrl: good.url };
    expect(parcels).toEqual([all, { ...all, carrier: null }, { ...all, trackingNumber: null }, ...Array(5).fill({ ...all, trackingUrl: null })]);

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
    expect(reports).toEqual(Array(2).fill({ kind: "order_lookup", tenantId: fx.a.tenantId, connectionId: connA, code: "answered", ms: 0 }));
  });
});
