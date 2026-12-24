// "Where is my order", end to end over HTTP (connections.md C-31 to C-33): API, signed port, worker, a fake store. Every buyer is synthetic.
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import {
  createHttpShopifyPort, createLocalStubSessionCheck, createShopifyClient, createShopifyNativeWorker, parseSealKeys,
  type ConnectionLimiter, type HubPort, type ShopifyPort,
} from "@zs/core";
import { draftOrderReplyOutputSchema, replyOutputSchema, threadDetailSchema } from "@zs/contracts";
import { asService } from "@zs/db";
import { createApp, createHs256Verifier, type App } from "../src/app.js";
import { connectionsInternalRoutes } from "../src/connections/internal.js";
import { call, clock, errorOf, NOW, ORIGIN, rows, SECRET, signedInMember, svc, useHarness, type MemberSetup } from "./setup/t11-helpers.js";
import { CLIENT_ID, CLIENT_SECRET, FakeShopify, SHOP, SHOP_GID } from "../../../packages/core/test/shopify/fake-shopify.js";
import { sealToken } from "../../../packages/core/src/shopify/seal.js";

const HOST = "worker.haldenrowe.example", INTERNAL = ["conn", "internal", "f".repeat(32)].join("-");
const KEYS = parseSealKeys({ current: Buffer.alloc(32, 7).toString("base64"), currentId: "k1" }), PATH = "/v1/inbox/order-replies";
let staff: MemberSetup, fake: FakeShopify, limited: boolean, deadline: AbortSignal | undefined;
let on: App, off: App, workerOff: App, none: App;
const getH = useHarness({ clock }, async (h) => {
  staff = await signedInMember(h.database, h.fixture, h.a.tenantId, "staff");
  const [member] = await rows<{ id: string }>(h, "SELECT id FROM tenant_members WHERE tenant_id=$1 LIMIT 1", [h.a.tenantId]);
  await svc(h, `INSERT INTO connections (tenant_id,id,tier,toolkit,external_account_id,account_domain,account_label,status,connected_by,
      last_checked_at,created_at,updated_at) VALUES ($1,$2,'native','shopify',$3,$4,'Test store','active',$5,$6,$6,$6)`,
  [h.a.tenantId, randomUUID(), SHOP_GID, SHOP, member!.id, NOW]);
  const a = sealToken(KEYS, { shopId: SHOP_GID, column: "access" }, "shpat_test");
  const r = sealToken(KEYS, { shopId: SHOP_GID, column: "refresh" }, "shprt_test"), at = Date.parse(NOW);
  await svc(h, `INSERT INTO shopify_installs (shop_id,shop_domain,shop_name,scopes,status,access_sealed,access_key_id,refresh_sealed,refresh_key_id,
      access_expires_at,refresh_expires_at,installed_at,created_at,updated_at)
    VALUES ($1,$2,'Test store','read_orders','live',$3,$4,$5,$6,$7,$8,$9,$9,$9)`,
  [SHOP_GID, SHOP, a.text, a.keyId, r.text, r.keyId, new Date(at + 3_600_000), new Date(at + 7_776_000_000), NOW]);
}, 120_000);

const limiter: ConnectionLimiter = { take: async (_charges, o) => (deadline = o?.signal, limited ? { ok: false, retryAfterSeconds: 31 } : { ok: true }) };
const app = (shopify: ShopifyPort | null, orderReplies = true) => createApp({
  verifier: createHs256Verifier(SECRET, { clock }), sessionCheck: createLocalStubSessionCheck(getH().database.db, clock), clock,
  db: getH().database.db, generateId: randomUUID, config: { allowedOrigins: [ORIGIN] },
  ...(shopify === null ? {} : { connections: { connector: {} as never, stateSecrets: { current: "s".repeat(40) },
    returnUrl: "https://app.haldenrowe.example/account/connections", limiter, shopify, orderReplies } }),
});
/** The API and the worker as two apps, with only the signed request between them. Each has its own switch. */
const build = (inApi: boolean, orderReplies: boolean) => {
  const native = createShopifyNativeWorker({
    service: (w) => asService(getH().database.servicePool, w), clock, hub: {} as HubPort, newId: randomUUID,
    client: createShopifyClient({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, apiVersion: "2026-10", timeoutMs: 1000,
      fetch: (i, init) => fake.fetch(i, init) }),
    config: { clientId: CLIENT_ID, secrets: { current: CLIENT_SECRET }, sealKeys: KEYS, graceDays: 7, orderReplies },
  });
  const worker = connectionsInternalRoutes({
    worker: { takeNonce: async () => true } as never, native, env: "preview", secrets: { current: INTERNAL }, clock });
  return app(createHttpShopifyPort({ workerUrl: `https://${HOST}`, env: "preview", secrets: { current: INTERNAL }, clock,
    fetch: async (i, init) => worker.request(String(i), init) }), inApi);
};
beforeEach(() => {
  [fake, limited, on, off, workerOff, none] = [new FakeShopify(), false, build(true, true), build(false, true), build(true, false), app(null)];
  fake.currentAccess.add("shpat_test"); fake.tokenShop.set("shpat_test", SHOP);
});

const ask = (body: unknown, o: { token?: string; key?: string; to?: App } = {}) =>
  call(o.to ?? on, "POST", PATH, { token: o.token ?? staff.token, key: o.key ?? randomUUID(), body });
const newEmail = () => `ada.${randomUUID().slice(0, 8)}@example.com`;
const customer = async (email: string) => {
  const r = await call(on, "POST", "/v1/crm/contacts", { token: getH().a.token, key: randomUUID(), body: { displayName: "Ada", email } });
  return r.body.result.contact.id as string;
};
const stock = (email: string) => {
  const trackingInfo = [{ company: "Royal Mail", number: "AB123", url: "https://track.example.com/AB123" }];
  fake.orders = [
    { id: 1, name: "#1001", email, created_at: NOW, fulfillmentStatus: "FULFILLED",
      fulfillments: [{ status: "SUCCESS", displayStatus: "IN_TRANSIT", trackingInfo }] },
    { id: 2, name: "#1002", email: "bob@example.com", created_at: NOW }];
};
const drafts = async () => (await rows(getH(), "SELECT 1 FROM inbox_replies")).length;

describe("order replies over HTTP (C-33)", () => {
  it("staff draft it, the thread shows it, and only an owner approves it for the address the order came from", async () => {
    const email = newEmail(), contactId = await customer(email), key = randomUUID();
    stock(email);
    const made = await ask({ contactId, orderNumber: " #1001 " }, { key }), out = draftOrderReplyOutputSchema.parse(made.body).result;
    expect([made.status, out.matched, out.orderId, (await ask({ contactId, orderNumber: "1001" }, { key })).body, fake.calls.length])
      .toEqual([201, true, "1", made.body, 2]);
    expect(deadline).toBeInstanceOf(AbortSignal); // The request's own deadline goes along.
    expect(JSON.stringify(made.body)).not.toMatch(/@|AB123|Royal/);

    const seen = threadDetailSchema.parse((await call(on, "GET", `/v1/inbox/threads/c_${contactId}`, { token: staff.token })).body);
    expect(seen.entries).toMatchObject([{ type: "reply", reply: { id: out.replyId, status: "draft", subject: "About your order",
      body: expect.stringContaining("Royal Mail, tracking number AB123") } }]);
    const approve = (token: string) => call(on, "POST", `/v1/inbox/replies/${out.replyId}/approve`, { token, key: randomUUID(), body: {} });
    const move = (to: string) => svc(getH(), "UPDATE crm_contacts SET normalized_email=$2 WHERE id=$1", [contactId, to]);
    expect((await approve(staff.token)).status).toBe(403);
    await move(newEmail());
    const refused = await approve(getH().a.token);
    expect([refused.status, errorOf(refused).details]).toEqual([409, { reason: "order_reply_address" }]);
    await move(email);
    expect(replyOutputSchema.parse((await approve(getH().a.token)).body).result.status).toBe("approved");
  });

  it("answers another buyer's order and an unknown number alike", async () => {
    stock(newEmail());
    const textOf = async (orderNumber: string) => {
      const contactId = await customer(newEmail()), res = await ask({ contactId, orderNumber });
      expect([res.status, res.body.result]).toMatchObject([201, { matched: false, connectionId: null, orderId: null }]);
      return (await rows<{ body: string }>(getH(), "SELECT body FROM inbox_replies WHERE id=$1", [res.body.result.replyId]))[0]!.body;
    };
    const texts = [await textOf("1001"), await textOf("1002"), await textOf("9999")];
    expect([new Set(texts).size, texts[0]!.startsWith("Hello,\n\nWe could not match that order number")]).toEqual([1, true]);
  });

  it("maps every refusal to its status and writes nothing", async () => {
    const email = newEmail(), contactId = await customer(email), good = { contactId, orderNumber: "1001" }, h = getH();
    stock(email);
    const start = await drafts(), status = async (...p: Parameters<typeof ask>) => (await ask(...p)).status;
    expect([await status(good, { token: "nope" }), await status(good, { to: none }), await status(good, { to: off }),
      await status(good, { to: workerOff }), await status(good, { token: h.b.token }), await status({ contactId: randomUUID(), orderNumber: "1" })])
      .toEqual([401, 404, 404, 404, 403, 403]);
    for (const bad of [{ contactId }, { ...good, orderNumber: "1 OR 2" }, { ...good, replyEmail: email }, { ...good, matched: true }])
      expect(await status(bad), JSON.stringify(bad)).toBe(400);
    expect((await call(on, "POST", PATH, { token: staff.token, body: good })).status).toBe(400);
    limited = true;
    const slow = await ask(good);
    expect([slow.status, slow.headers.get("retry-after"), fake.calls.length]).toEqual([429, "31", 0]);
    expect(await status(good, { to: off })).toBe(404); // Off answers the same with the limit used up.
    limited = false;
    const conflict = async () => { const res = await ask(good); return [res.status, errorOf(res).details]; };
    fake.graphqlErrors = [{ message: "x", extensions: { code: "ACCESS_DENIED" } }];
    expect(await conflict()).toEqual([409, { reason: "order_access_denied" }]);
    fake.graphqlErrors = null; fake.failGraphql = { status: 500 };
    expect(await status(good)).toBe(503);
    fake.failGraphql = null; fake.uninstalled = true;
    expect(await conflict()).toEqual([409, { reason: "store_needs_reconnect" }]);
    // The other business has no store.
    const theirs = await call(on, "POST", "/v1/crm/contacts", { token: h.b.token, key: randomUUID(), body: { displayName: "Bo", email: newEmail() } });
    const none_ = await ask({ contactId: theirs.body.result.contact.id, orderNumber: "1001" }, { token: h.b.token });
    expect([none_.status, errorOf(none_).details]).toEqual([409, { reason: "store_not_connected" }]);
    expect(await drafts()).toBe(start);
  });
});
