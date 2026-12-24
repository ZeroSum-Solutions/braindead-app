// Erasing order replies on Shopify's privacy webhooks (connections.md C-24, C-34): real worker, drafts, approvals and sends. Synthetic buyers.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createFakeProvider, createLocalShopifyPort, createShopifyClient, createShopifyNativeWorker, parseSealKeys,
  type ConnectorPort, type FakeProvider, type HubPort, type ShopifyNativeReport,
} from "../../src/index.js";
import type { JsonValue } from "@zs/contracts";
import { derivedId } from "../../src/edge/ids.js";
import { memberDispatch } from "../../src/edge/session.js";
import { sealToken } from "../../src/shopify/seal.js";
import { createTestEnv, expectErr, makeDeliveryWorker, makeGate, mkCmd, type TestEnv } from "../kit.js";
import { CLIENT_ID, CLIENT_SECRET, FakeShopify, SHOP, SHOP_GID, signWebhook } from "./fake-shopify.js";

const SHOP_B = "other-store.myshopify.com", START = "2026-12-01T09:00:00.000Z";
const KEYS = parseSealKeys({ current: Buffer.alloc(32, 7).toString("base64"), currentId: "k1" });
let env: TestEnv, fake: FakeShopify, reports: ShopifyNativeReport[], provider: FakeProvider, native: ReturnType<typeof makeNative>, tables: string[];
const owners: Record<string, { userId: string; memberId: string }> = {};
const SUMMARY = 'Send the reply "About your order"';
let seq = 1000, during: (() => Promise<unknown>) | null = null;
/** Shopify, with something else happening right after its next answer. */
const shopify: typeof fetch = async (input, init) => { const answer = await fake.fetch(input, init), hook = during; during = null; await hook?.(); return answer; };

const makeNative = () => createShopifyNativeWorker({
  service: (w) => env.service(w), clock: env.clock, hub: {} as HubPort, newId: randomUUID, report: (e) => { reports = [...reports, e]; },
  client: createShopifyClient({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, apiVersion: "2026-10", fetch: shopify, timeoutMs: 1000 }),
  config: { clientId: CLIENT_ID, secrets: { current: CLIENT_SECRET }, sealKeys: KEYS, graceDays: 7, orderReplies: true },
});
const s = (tenant = env.a, db = env.database.db) => env.session(tenant, owners[tenant]!.userId, { db, connections: {
  orderReplies: true, connector: {} as ConnectorPort, stateSecrets: { current: "s".repeat(40) }, limiter: { take: async () => ({ ok: true }) },
  shopify: createLocalShopifyPort(native) } });
/** A proposal about the reply by hand. Its summary and, for anything but a send, its payload are the caller's own words. */
const propose = (o: Pick<Order, "replyId" | "number" | "track">, as = s(), actionType = "inbox.reply.send",
  payload: JsonValue = { replyId: o.replyId, why: `#${o.number} ${o.track}` }, summary = `Again ${o.track}`) =>
  as.requestApproval({ summary, action: { actionType, target: { type: "inbox_reply", id: o.replyId }, payload } }, randomUUID());
const pending = (o: Order) => env.one<{ id: string }>("SELECT id FROM approvals WHERE target_id=$1 AND status='pending'", [o.replyId]).then((r) => r.id);
/** Approved but not run, as when the process stopped in between. */
const approveOnly = async (o: Order, note?: string) => {
  const id = await pending(o);
  await memberDispatch(env.deps(), { tenantId: env.a, actorId: owners[env.a]!.userId })(
    mkCmd(env.a, "approval.approve", "approval", id, { approvalId: id, ...(note === undefined ? {} : { note }) }));
  return id;
};
async function linkStore(tenantId: string, shop: string, gid: string) {
  const access = `shpat_${randomUUID()}`, at = env.clock.now();
  fake.currentAccess.add(access); fake.tokenShop.set(access, shop);
  const a = sealToken(KEYS, { shopId: gid, column: "access" }, access), r = sealToken(KEYS, { shopId: gid, column: "refresh" }, "shprt_x");
  await env.rows(`INSERT INTO shopify_installs (shop_id,shop_domain,shop_name,scopes,status,access_sealed,access_key_id,refresh_sealed,
      refresh_key_id,access_expires_at,refresh_expires_at,installed_at,created_at,updated_at)
    VALUES ($1,$2,'Test store','read_orders','live',$3,$4,$5,$6,$7,$7,$8,$8,$8)`,
  [gid, shop, a.text, a.keyId, r.text, r.keyId, new Date(at.getTime() + 86_400_000 * 80), at]);
  await connect(tenantId, shop, gid);
}
const connect = (tenantId: string, shop: string, gid: string, id: string = randomUUID()) =>
  env.rows(`INSERT INTO connections (tenant_id,id,tier,toolkit,external_account_id,account_domain,account_label,status,connected_by,
      last_checked_at,created_at,updated_at) VALUES ($1,$2,'native','shopify',$3,$4,'Test store','active',$5,$6,$6,$6)`,
  [tenantId, id, gid, shop, owners[tenantId]!.memberId, env.clock.now()]);
async function disconnect(tenantId: string) {
  await env.rows("UPDATE connections SET status='disconnecting' WHERE tenant_id=$1 AND status='active'", [tenantId]);
  await env.rows("UPDATE connections SET status='disconnected', account_label=NULL WHERE tenant_id=$1 AND status='disconnecting'", [tenantId]);
}

interface Order { readonly orderId: number; readonly number: string; readonly track: string; readonly contactId: string; readonly email: string; readonly replyId: string }
/** A customer, their order at the store and the matched draft about it. The order ID is as long as Shopify's: a short one turns up in UUIDs by chance. */
async function drafted(tenant = env.a, shop = tenant === env.a ? SHOP : SHOP_B, name?: string): Promise<Order> {
  const n = seq += 1, number = name ?? `N${n}`, email = `g-${n}@haldenrowe.example`, track = `TRACK${n}X`, order = {
    id: 880_000_000_000 + n, name: `#${number}`, email, created_at: "2026-11-20T10:00:00Z", fulfillmentStatus: "FULFILLED",
    fulfillments: [{ status: "SUCCESS", displayStatus: "IN_TRANSIT", trackingInfo: [{ company: "Royal Mail", number: track, url: null }] }] };
  if (shop === SHOP) fake.orders = [...fake.orders, order]; else fake.ordersByShop[SHOP_B] = [...(fake.ordersByShop[SHOP_B] ?? []), order];
  const contactId = (await s(tenant).upsertContact({ displayName: "Guest", email }, randomUUID())).result.contact.id;
  const out = (await s(tenant).draftOrderReply({ contactId, orderNumber: number }, `Draft-n${n}-${randomUUID()}`)).result;
  expect(out).toMatchObject({ matched: true, orderId: String(order.id) });
  return { orderId: order.id, number, track, contactId, email, replyId: out.replyId };
}
const approve = (o: Order, tenant = env.a) => s(tenant).approveReply(o.replyId, {}, `approve-${o.orderId}-${randomUUID()}`);
const deliver = async (after = 3_600_000) => { env.advance(after); await makeDeliveryWorker(env, provider, { settle: true, report: () => undefined }).runOnce(); };
/** Every table of the database that still says something about these orders. Read as the admin: the service role may not read every column. */
const holding = async (orders: readonly Order[]) => {
  const pattern = orders.flatMap((o) => [o.track, `#${o.number}\\y`, `"${o.number}"`, `-n${o.number.slice(1)}-`, String(o.orderId)]).join("|");
  const each = tables.map((t) => `SELECT '${t}' AS t WHERE EXISTS (SELECT 1 FROM ${t} x WHERE row_to_json(x)::text ~ $1)`);
  return (await env.database.pool.query<{ t: string }>(`${each.join(" UNION ALL ")} ORDER BY 1`, [pattern])).rows.map((r) => r.t);
};
const send = (topic: string, body: object, o: { id?: string; shop?: string } = {}) => {
  const raw = JSON.stringify(body);
  return native.webhook({ rawBody: Buffer.from(raw), hmac: signWebhook(raw), topic, shopDomain: o.shop ?? SHOP, webhookId: o.id ?? randomUUID() });
};
const customer = (orders: readonly Order[], field = "orders_to_redact") =>
  ({ shop_id: 9001, shop_domain: SHOP, customer: { id: 5, email: orders[0]?.email ?? "x@example.com" }, [field]: orders.map((o) => o.orderId),
    ...(field === "orders_requested" ? { data_request: { id: 9999 } } : {}) });
const status = async (o: Order) => (await env.rows<{ status: string }>("SELECT status FROM inbox_replies WHERE id=$1", [o.replyId]))[0]?.status ?? "gone";
/** A reply's row without its text. */
const history = (o: Order) => env.one<{ row: Record<string, unknown> }>("SELECT to_jsonb(r) - 'body' AS row FROM inbox_replies r WHERE id=$1", [o.replyId]).then((r) => r.row);
const texts = (orders: readonly Order[]) => env.rows<{ body: string }>("SELECT DISTINCT body FROM inbox_replies WHERE id=ANY($1)", [orders.map((o) => o.replyId)])
  .then((r) => r.map((x) => x.body));
const OF = `(x.target->>'id'=ANY($1) OR x.target->>'id' IN (SELECT id::text FROM approvals WHERE target_id::text=ANY($1)))`;
/** Every address that a proposal of the send is bound to, and every one that an answer about it names. */
const bound = (orders: readonly Order[]) => env.rows(`SELECT id, payload->>'destination' AS to FROM approvals WHERE target_id::text=ANY($1) AND action_type='inbox.reply.send'
  UNION ALL SELECT x.id, x.result->'payload'->>'destination' FROM actions x WHERE x.result->>'actionType'='inbox.reply.send' AND ${OF} ORDER BY 1`, [orders.map((o) => o.replyId)]);
const shapes = (orders: readonly Order[]) => env.rows(`SELECT x.id, (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(x.result) k) AS keys FROM actions x WHERE ${OF} ORDER BY 1`,
  [orders.map((o) => o.replyId)]);
const gate = (at: RegExp) => makeGate(env, at);
/** Until another transaction waits for a lock, or for good if none ever does. */
async function waiting() {
  for (let i = 0; i < 100; i += 1) {
    if ((await env.count("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND cardinality(pg_blocking_pids(pid)) > 0")) > 0) return true;
    await new Promise((r) => { setTimeout(r, 20); });
  }
  return false;
}
const delivery = (o: Order) => env.one("SELECT status, final_reason, body, request FROM message_deliveries WHERE message_id=$1", [o.replyId]);
const held = () => env.count("SELECT 1 FROM wallet_reservations WHERE status='held'");

beforeAll(async () => {
  env = await createTestEnv(START);
  for (const t of [env.a, env.b]) { owners[t] = await env.addMember(t, "owner"); await env.credit(t, 10_000); }
  tables = (await env.database.pool.query<{ t: string }>(
    "SELECT quote_ident(table_name) AS t FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE'")).rows.map((r) => r.t);
}, 120_000);
afterAll(async () => { await env?.close(); });
beforeEach(async () => {
  env.setNow(START); reports = []; fake = new FakeShopify(); fake.now = env.clock.now;
  provider = createFakeProvider({ clock: env.clock }); native = makeNative();
  for (const t of ["shopify_webhook_events", "shopify_installs"]) await env.rows(`DELETE FROM ${t}`);
  await disconnect(env.a); await disconnect(env.b); during = null;
  await env.rows("UPDATE connections SET account_domain='redacted.invalid', external_account_id='redacted' WHERE status='disconnected'");
  await env.rows("UPDATE outbox SET processed_at=$1 WHERE processed_at IS NULL", [env.clock.now()]);
  await linkStore(env.a, SHOP, SHOP_GID); await linkStore(env.b, SHOP_B, "gid://shopify/Shop/9002");
});
/** One matched reply in every state that a reply can be in, with what each step leaves behind. */
async function everyState() {
  const sent = await drafted(), unknown = await drafted(), retry = await drafted();
  for (const o of [sent, unknown, retry]) { provider.queue(o === sent ? "accept" : o === unknown ? "timeout" : "fail"); await approve(o); await deliver(0); }
  const draft = await drafted(), discarded = await drafted(), rejected = await drafted(), resumed = await drafted(), again = await drafted(), queued = await drafted();
  await s().discardReply(discarded.replyId, {}, randomUUID());
  await s().rejectApproval(await pending(rejected), { note: `Order #${rejected.number} came back, ${rejected.track}` }, randomUUID());
  // Approved first, then run by the same owner: `inbox.reply.resume`.
  await approveOnly(resumed); await approve(resumed);
  // Withdrawn, then proposed again by the approval: `approval.request`.
  await s().revokeApproval(await pending(again), { note: `Wrong parcel ${again.track}` }, randomUUID());
  await approve(again); await approve(queued);
  // Proposed once more by hand, in the caller's own words, and decided with a note.
  await propose(draft); await propose(rejected);
  await approveOnly(rejected, `Fine for ${rejected.track}`);
  // Another action proposed for it: the hub stores that payload as it came, nothing at all included.
  const drop = (await propose(draft, s(), "inbox.reply.discard", undefined, SUMMARY)).result.id;
  await s().revokeApproval(drop, {}, randomUUID());
  await propose(rejected, s(), "inbox.reply.discard", null);
  return { sent, unknown, retry, draft, discarded, rejected, resumed, again, queued };
}

describe("customers/redact (C-34)", () => {
  it("knows every place that keeps order data, and erases the listed orders from all of them in every state", async () => {
    const all = await everyState(), orders = Object.values(all), kept = await drafted(), theirs = await drafted(env.b);
    expect(await Promise.all([all.sent, all.unknown, all.retry].map(async (o) => (await delivery(o)).status))).toEqual(["sent", "uncertain", "pending"]);
    // C-34's list, proven: these tables and no other.
    expect(await holding(orders)).toEqual(["actions", "approvals", "inbox_replies", "message_deliveries", "outbox"]);
    const types = await env.rows<{ t: string }>("SELECT DISTINCT action_type AS t FROM actions WHERE result::text ~ 'TRACK' ORDER BY 1");
    expect(types.map((r) => r.t)).toEqual(["approval.approve", "approval.reject", "approval.request", "approval.revoke",
      "inbox.reply.discard", "inbox.reply.resume", "inbox.reply.send"]);

    const others = async () => [await env.rows("SELECT * FROM inbox_replies WHERE id=ANY($1) ORDER BY id", [[kept.replyId, theirs.replyId]]),
      await env.rows("SELECT * FROM actions WHERE target->>'id'=ANY($1) ORDER BY id", [[kept.replyId, theirs.replyId]]),
      await env.rows("SELECT * FROM approvals WHERE target_id=ANY($1) ORDER BY id", [[kept.replyId, theirs.replyId]])];
    const processed = () => env.rows(`SELECT id, processed_at FROM outbox WHERE event_type='message.send_requested' AND payload->>'messageId'=$1`, [all.sent.replyId]);
    const before = await others(), id = randomUUID(), taken = await processed(), sends = await bound(orders), shape = await shapes(orders);
    expect(sends.length).toBeGreaterThan(20);
    const past = await Promise.all(orders.map(history)), at = env.advance(1000), by = derivedId(env.a, "shopify-order-erasure", "actor");
    expect(await send("customers/redact", customer(orders), { id })).toEqual({ status: 200 });
    expect([await holding(orders), await others(), await texts(orders)]).toEqual([[], before, ["[erased]"]]);
    // Each reply keeps its history. An open one is discarded and one whose send was not taken in has failed, so none can be approved or sent.
    const open = [all.draft, all.rejected], lost = [all.resumed, all.again, all.queued];
    const time = (row: Record<string, unknown>, k: string) => ({ ...row, [k]: Date.parse(String(row[k])) });
    expect((await Promise.all(orders.map(history))).map((row, i) => (open.includes(orders[i]!) ? time(row, "discarded_at") : lost.includes(orders[i]!) ? time(row, "settled_at") : row)))
      .toEqual(past.map((row, i) => (open.includes(orders[i]!) ? { ...row, status: "discarded", discarded_by: by, discarded_at: at }
        : lost.includes(orders[i]!) ? { ...row, status: "failed", settled_at: at } : row)));
    expect(await env.rows("SELECT DISTINCT revoked_by, revoked_at FROM approvals WHERE target_id=ANY($1) AND revoke_note LIKE 'The store%'", [orders.map((o) => o.replyId)]))
      .toEqual([{ revoked_by: by, revoked_at: new Date(at) }]);
    // Typed notes are gone; the erasure's own note stays.
    const asked = "The store asked us to erase this order", proposals = await env.rows<Record<string, string | null>>(
      "SELECT DISTINCT status, decision_note AS decided, revoke_note AS revoked FROM approvals WHERE target_id=ANY($1)", [orders.map((o) => o.replyId)]);
    expect(proposals.map((r) => [r.status, r.decided, r.revoked].join("|")).sort()).toEqual(
      ["rejected|[erased]|", `revoked|[erased]|${asked}`, `revoked||${asked}`, "revoked||[erased]", "revoked||"].sort());
    expect(await env.rows("SELECT DISTINCT summary, payload - 'destination' = jsonb_build_object('replyId', target_id) AS bare FROM approvals WHERE target_id=ANY($1)",
      [orders.map((o) => o.replyId)])).toEqual([{ summary: SUMMARY, bare: true }]);
    // A send stays bound to its address, on the proposal and in every answer about it, and no answer loses or gains a field.
    expect(await bound(orders)).toEqual(sends);
    expect(await shapes(orders)).toEqual(shape);
    expect(await env.rows("SELECT DISTINCT payload->>'orderNumber' AS n, result->>'connectionId' AS c, result->>'orderId' AS o FROM actions WHERE target->>'id'=ANY($1) AND action_type='inbox.order-reply.draft'",
      [orders.map((o) => o.replyId)])).toEqual([{ n: "[erased]", c: null, o: null }]);
    expect(reports.filter((r) => r.kind !== "webhook" && r.kind !== "order_lookup")).toEqual([{ kind: "order_data_erased", shop: SHOP, tenantId: env.a, replies: 9, webhookId: id, requestId: null }]);
    expect(await processed()).toEqual(taken);
    expect(JSON.stringify(reports)).not.toMatch(/TRACK|@|88\d{10}/);
    // The customer stays, and the same webhook again changes nothing.
    expect(await env.count("SELECT 1 FROM crm_contacts WHERE id=ANY($1)", [orders.map((o) => o.contactId)])).toBe(9);
    reports = [];
    expect([await send("customers/redact", customer(orders), { id }), reports.map((r) => r.kind)]).toEqual([{ status: 200 }, ["webhook"]]);

    // Nothing leaves afterwards: not the queued send, not a retry, not a repeat of the one with an unknown outcome.
    const calls = provider.calls.length;
    for (let i = 0; i < 4; i += 1) await deliver();
    expect([provider.calls.length, await held(), await env.count("SELECT 1 FROM message_deliveries WHERE message_id=$1", [all.queued.replyId])])
      .toEqual([calls, 0, 0]);
    expect(await Promise.all([all.sent, all.unknown, all.retry].map(async (o) => { const d = await delivery(o); return [d.status, d.final_reason, d.body, d.request.text]; })))
      .toEqual([["sent", null], ["blocked", "approval_revoked"], ["blocked", "approval_revoked"]].map((r) => [...r, "[erased]", "[erased]"]));
    expect(await Promise.all([all.sent, all.unknown, all.retry].map(status))).toEqual(["sent", "failed", "failed"]);
    expect(await holding(orders)).toEqual([]);
    // Another order's reply still works.
    expect((await approve(kept)).result.status).toBe("approved");
  });

  it("leaves no open proposal behind, and a retry of an old call shows no text", async () => {
    const o = await drafted(), key = randomUUID();
    await s().approveReply(o.replyId, {}, key);
    await send("customers/redact", customer([o]));
    const list = await s().listApprovals({ limit: 100 });
    expect(list.items.filter((a) => a.target.id === o.replyId)).toMatchObject([{ status: "revoked", standing: "revoked", send: { body: "[erased]" } }]);
    const again = await s().approveReply(o.replyId, {}, key).then((r) => JSON.stringify(r), (e: Error) => e.name);
    expect(again).not.toContain(o.track);
  });

  it("changes a key that names the order, and leaves one that only holds its digits by chance", async () => {
    const o = await drafted(), id = (await env.one<{ id: string }>("SELECT id FROM approvals WHERE target_id=$1", [o.replyId])).id;
    const chance = `00000000-0000-4000-8000-${o.orderId}`;
    await s().rejectApproval(id, {}, chance); await s().discardReply(o.replyId, {}, `${o.number.toLowerCase()} gone`);
    await send("customers/redact", customer([o]));
    const keys = await env.rows<{ id: string; type: string; key: string }>(
      "SELECT id, action_type AS type, idempotency_key AS key FROM actions WHERE target->>'id'=ANY($1)", [[o.replyId, id]]);
    expect(keys.map((k) => [k.type, k.key]).sort()).toEqual([["approval.reject", chance],
      ...keys.filter((k) => k.type !== "approval.reject").map((k) => [k.type, `redacted:${k.id}`])].sort());
    expect(keys.map((k) => k.type).sort()).toEqual(["approval.reject", "inbox.order-reply.draft", "inbox.reply.discard"]);
  });

  it("takes an order number without a digit for a word of its own, and one with a digit wherever it stands", async () => {
    const after = async (o: Order, key: string) => {
      await s().discardReply(o.replyId, {}, key);
      await send("customers/redact", customer([o]));
      return (await env.one<{ key: string }>("SELECT idempotency_key AS key FROM actions WHERE target->>'id'=$1 AND action_type='inbox.reply.discard'", [o.replyId]))
        .key.replace(/^redacted:.*/, "redacted");
    };
    const lettered = (name: string) => drafted(env.a, SHOP, name);
    expect(await after(await lettered("A"), "say goodbye to Anna")).toBe("say goodbye to Anna");
    expect(await after(await lettered("B"), "order #b, gone")).toBe("redacted");
    expect(await after(await lettered("VIP-X"), "drop vip-x")).toBe("redacted");
    expect(await after(await lettered("VIP-Y"), "drop vip-yes")).toBe("drop vip-yes");
    const o = await drafted();
    expect(await after(o, `order${o.number}gone`)).toBe("redacted");
    // The key of a send is the server's own, and a retry of the send still finds it.
    const sent = await lettered("P");
    await approve(sent); await send("customers/redact", customer([sent]));
    expect(await env.count("SELECT 1 FROM actions WHERE target->>'id'=$1 AND action_type='inbox.reply.send' AND idempotency_key LIKE 'approval:%'", [sent.replyId])).toBe(1);
  });

  it("finds a customer's replies by order or by address, erases no one else's, and says when it could not read the list", async () => {
    const mine = await drafted(), theirs = await drafted(env.b), stranger = { id: 5, email: "x@example.com" };
    const ask = async (list: unknown, who: object = stranger) => {
      reports = [];
      expect((await send("customers/redact", { ...customer([]), customer: who, orders_to_redact: list })).status).toBe(200);
      return [reports.flatMap((r) => (r.kind === "order_list_unreadable" ? [r.entries] : [])), await status(mine), await status(theirs)];
    };
    for (const [list, unread] of [[[], []], [[1, theirs.orderId], []], [null, [1]], [undefined, [1]], ["880001", [1]],
      [[{ id: mine.orderId }, `gid://shopify/Customer/${mine.orderId}`], [2]], [[-1, 1.5, "\u0000", "9".repeat(30), 7], [4]]] as const)
      expect(await ask(list)).toEqual([unread, "draft", "draft"]);
    // Shopify's own ID form, then the buyer's address alone, as the store wrote it.
    expect(await ask([`gid://shopify/Order/${mine.orderId}`])).toEqual([[], "discarded", "draft"]);
    const second = await drafted();
    expect([await ask([], { id: 5, email: ` ${second.email.toUpperCase()} ` }), await holding([mine, second])]).toEqual([[[], "discarded", "draft"], []]);
    // The other store asks about its own order, and one whose ID arrives as text.
    const third = await drafted(), raw = { shop_id: 9002, shop_domain: SHOP_B, customer: { id: 1 }, orders_to_redact: [String(theirs.orderId), third.orderId] };
    expect([(await send("customers/redact", raw, { shop: SHOP_B })).status, await status(third), await status(theirs)]).toEqual([200, "draft", "discarded"]);
  });

  it("covers every business the store was connected to, and says so for each", async () => {
    const first = await drafted();
    await disconnect(env.a); await disconnect(env.b); await connect(env.b, SHOP, SHOP_GID);
    const second = await drafted(env.b, SHOP), id = randomUUID();
    await send("customers/redact", customer([first, second]), { id });
    expect(await holding([first, second])).toEqual([]);
    expect(reports.flatMap((r) => (r.kind === "order_data_erased" ? [[r.tenantId, r.replies, r.webhookId]] : [])).sort())
      .toEqual([[env.a, 1, id], [env.b, 1, id]].sort());
  });

  it("takes as many statements for many replies as for one", async () => {
    const works = env.service, count = async (n: number) => {
      const orders: Order[] = [];
      for (let i = 0; i < n; i += 1) { const o = await drafted(); await approve(o); orders[i] = o; }
      let asked = 0;
      env.service = (work) => works((tx) => work({ ...tx, query: ((sql: string, p?: unknown[]) => { asked += 1; return tx.query(sql, p); }) as typeof tx.query }));
      try { await send("customers/redact", customer(orders)); } finally { env.service = works; }
      expect(await holding(orders)).toEqual([]);
      return asked;
    };
    expect(await count(4)).toBe(await count(1));
  });

  it("finds a reply drafted while the store was connected before, and records nothing when the erasure fails", async () => {
    const o = await drafted(), id = randomUUID();
    await disconnect(env.a);
    const works = env.service;
    env.service = (work) => works((tx) => work({ ...tx, query: (async (sql: string, p?: unknown[]) => {
      if (sql.startsWith("DELETE FROM inbox_replies")) throw new Error("lost connection");
      return tx.query(sql, p);
    }) as typeof tx.query }));
    try { await expect(send("customers/redact", customer([o]), { id })).rejects.toThrow("lost connection"); } finally { env.service = works; }
    expect([await status(o), await env.count("SELECT 1 FROM shopify_webhook_events"),
      (await env.one("SELECT status FROM approvals WHERE target_id=$1", [o.replyId])).status]).toEqual(["draft", 0, "pending"]);
    expect([(await send("customers/redact", customer([o]), { id })).status, await holding([o])]).toEqual([200, []]);
  });

  it("waits for a step that is being saved, and erases what it saved", async () => {
    const steps: Record<string, (o: Order, as: ReturnType<typeof s>) => Promise<unknown>> = {
      propose, other: (o, as) => propose(o, as, "inbox.reply.discard"),
      decide: async (o, as) => as.rejectApproval(await pending(o), {}, randomUUID()),
      discard: (o, as) => as.discardReply(o.replyId, {}, randomUUID()),
      send: async (o, as) => { await approveOnly(o); return as.approveReply(o.replyId, {}, randomUUID()); },
    };
    for (const [name, step] of Object.entries(steps)) {
      // The last thing every action writes is its event: for a send, the send's own and not the one of the resume before it.
      const o = await drafted(), hold = gate(name === "send" ? /UPDATE inbox_replies SET status='approved'/ : /record_action_and_event/);
      const running = step(o, s(env.a, hold.db)).catch((e: Error) => e.name);
      await hold.reached;
      const redacted = send("customers/redact", customer([o]));
      expect([name, await waiting()]).toEqual([name, true]);
      hold.open();
      await running;
      expect([name, (await redacted).status, await holding([o]), await texts([o])]).toEqual([name, 200, [], ["[erased]"]]);
      expect(await env.count("SELECT 1 FROM approvals WHERE target_id=$1 AND status IN ('pending','approved')", [o.replyId])).toBe(0);
      expect(["discarded", "failed"]).toContain(await status(o));
    }
    const calls = provider.calls.length;
    await deliver();
    expect(provider.calls.length).toBe(calls);
  });

  /** Starts an erasure that stops at a statement, lets a step begin, and answers with what the step came to. */
  async function meanwhile<T>(o: Order, at: RegExp, step: () => Promise<T>, waits = true) {
    const hold = gate(at), works = env.service;
    env.service = (work) => works((tx) => work(hold.wrap(tx)));
    const redacted = send("customers/redact", customer([o]));
    await hold.reached; env.service = works;
    const done = step().then((value) => ({ value }), (e: { details?: unknown }) => ({ refused: e.details ?? e }));
    if (waits) expect(await waiting()).toBe(true);
    hold.open();
    const [answer, { status: code }] = await Promise.all([done, redacted]);
    expect([code, await holding([o]), await texts([o])]).toEqual([200, [], ["[erased]"]]);
    return answer;
  }
  it("makes a step that comes during the erasure wait, and it then finds the reply erased", async () => {
    // A new proposal comes too late, whatever it asks for, then and at any time after. So its words are never kept.
    for (const type of ["inbox.reply.send", "inbox.reply.discard"]) {
      const late = await drafted();
      expect(await meanwhile(late, /^DELETE FROM inbox_replies/, () => propose(late, s(), type))).toMatchObject({ refused: { reason: "not_draft", status: "discarded" } });
      await expectErr(propose(late, s(), type), "Conflict", { reason: "not_draft", status: "discarded" });
      expect([await status(late), await holding([late])]).toEqual(["discarded", []]);
    }
    // Any other reply is as it was: a proposal is taken, and the send itself refuses.
    const { contactId } = await drafted(), plain = (await s().draftReply({ contactId, subject: null, body: "Hello" }, randomUUID())).result.id;
    await s().discardReply(plain, {}, randomUUID());
    expect((await propose({ replyId: plain, number: "", track: "" })).result.status).toBe("pending");
    // The row that a step waits for goes and comes back. It is there, so nobody is told that it is not theirs.
    const [dropped, resumed, noted] = [await drafted(), await drafted(), await drafted()];
    expect(await meanwhile(dropped, /^INSERT INTO inbox_replies/, () => s().discardReply(dropped.replyId, {}, randomUUID())))
      .toMatchObject({ refused: { reason: "not_draft", status: "discarded" } });
    await approveOnly(resumed);
    expect(await meanwhile(resumed, /^INSERT INTO inbox_replies/, () => approve(resumed))).toMatchObject({ refused: { reason: "not_draft" } });
    const id = await approveOnly(noted, "Fine");
    expect(await meanwhile(noted, /^INSERT INTO approvals/, () => s().revokeApproval(id, {}, randomUUID()))).toMatchObject({ refused: { reason: "approval_not_revocable" } });
    // The first proposal's row goes and comes back too when it has a note. A new proposal still finds it there.
    const locked = await drafted();
    await approveOnly(locked, "Fine");
    expect(await meanwhile(locked, /^INSERT INTO approvals/, () => propose(locked))).toMatchObject({ refused: { reason: "not_draft" } });
    // A discard that the erasure had not reached yet stands, although its proposal was withdrawn by then.
    const early = await drafted();
    expect(await meanwhile(early, /^DELETE FROM inbox_replies/, () => s().discardReply(early.replyId, {}, randomUUID()))).toMatchObject({ value: { result: { status: "discarded" } } });
  });

  it("holds a proposal that was being saved when the erasure began, before anyone can approve it", async () => {
    const o = await drafted(), saving = gate(/record_action_and_event/), revoking = gate(/^UPDATE approvals SET status='revoked'/);
    const proposed = propose(o, s(env.a, saving.db));
    await saving.reached;
    const works = env.service;
    env.service = (work) => works((tx) => work(revoking.wrap(tx)));
    const redacted = send("customers/redact", customer([o]));
    expect(await waiting()).toBe(true);
    saving.open();
    const { id } = (await proposed).result;
    await revoking.reached; env.service = works;
    // The new proposal is there for everyone to see now, and the erasure has not withdrawn it yet.
    const late = s().approveApproval(id, {}, randomUUID()).catch((e: { details?: unknown }) => e.details);
    const waits = await waiting();
    revoking.open();
    expect([waits, await late, (await redacted).status, await status(o)]).toMatchObject([true, { reason: "approval_not_pending" }, 200, "discarded"]);
    expect(await holding([o])).toEqual([]);
  });

  it("locks a store's connections in one order, so two webhooks at once cannot block each other", async () => {
    await disconnect(env.a); await disconnect(env.b);
    const [low, high] = [randomUUID(), randomUUID()].sort() as [string, string];
    // The later one in the order is the first one in the table.
    await connect(env.a, SHOP, SHOP_GID, high); await disconnect(env.a); await connect(env.a, SHOP, SHOP_GID, low);
    let redacted: ReturnType<typeof send> | null = null;
    await env.service(async (tx) => {
      await tx.query("SELECT 1 FROM connections WHERE id=$1 FOR UPDATE", [high]);
      redacted = send("customers/redact", customer([]));
      expect(await waiting()).toBe(true);
      expect((await tx.query("SELECT 1 FROM connections WHERE id=$1 FOR UPDATE SKIP LOCKED", [low])).rowCount).toBe(0);
    });
    expect(await redacted).toEqual({ status: 200 });
  });

  it("refuses a draft whose lookup was answered before the erasure, and waits for one that is being saved", async () => {
    const o = await drafted(), before = await env.count("SELECT 1 FROM inbox_replies");
    during = () => send("customers/redact", customer([o]));
    await expectErr(s().draftOrderReply({ contactId: o.contactId, orderNumber: o.number }, randomUUID()), "Conflict", { reason: "concurrent_update" });
    expect([await holding([o]), await env.count("SELECT 1 FROM inbox_replies")]).toEqual([[], before]);

    const hold = gate(/record_action_and_event/), saving = s(env.a, hold.db).draftOrderReply({ contactId: o.contactId, orderNumber: o.number }, randomUUID());
    await hold.reached;
    const redacted = send("customers/redact", customer([o]));
    expect(await waiting()).toBe(true);
    hold.open();
    expect([(await saving).result.matched, (await redacted).status, await holding([o])]).toEqual([true, 200, []]);
  });

  it("leaves an unknown outcome to the operator when the provider cannot say what happened", async () => {
    provider = createFakeProvider({ clock: env.clock, lookup: false });
    const o = await drafted();
    provider.queue("timeout"); await approve(o); await deliver(0);
    // One more, stored but never tried: it has no request to blank.
    const fresh = await drafted();
    provider.queue("fail"); await approve(fresh); await deliver(0);
    await env.rows("UPDATE message_deliveries SET request=NULL WHERE message_id=$1", [fresh.replyId]);
    await send("customers/redact", customer([o, fresh]));
    expect((await delivery(fresh)).request).toBeNull();
    const calls = provider.calls.length, holds = await held();
    for (let i = 0; i < 4; i += 1) await deliver();
    expect([provider.calls.length, (await delivery(o)).final_reason, [holds, await held()], await holding([o, fresh])]).toEqual([calls, "outcome_unknown", [1, 1], []]);
  });

  it("holds when an approval, a send or a discard runs at the same moment", async () => {
    for (let i = 0; i < 6; i += 1) {
      const [a, b, c] = [await drafted(), await drafted(), await drafted()];
      await approve(b); env.advance(3_600_000);
      const run = makeDeliveryWorker(env, provider, { settle: true, report: () => undefined });
      const done = await Promise.allSettled([send("customers/redact", customer([a, b, c])), approve(a), run.runOnce(), s().discardReply(c.replyId, {}, randomUUID())]);
      expect(done[0]).toEqual({ status: "fulfilled", value: { status: 200 } });
      await run.runOnce();
      expect(await holding([a, b, c])).toEqual([]);
    }
  });
});

describe("customers/data_request and shop/redact (C-34)", () => {
  it("waits on shop/redact for a draft that is being saved, and erases it", async () => {
    const o = await drafted(), hold = gate(/record_action_and_event/);
    const saving = s(env.a, hold.db).draftOrderReply({ contactId: o.contactId, orderNumber: o.number }, randomUUID());
    await hold.reached;
    fake.uninstalled = true;
    const redacted = send("shop/redact", { shop_id: 9001, shop_domain: SHOP });
    expect(await waiting()).toBe(true);
    hold.open();
    expect([(await saving).result.matched, (await redacted).status, await holding([o])]).toEqual([true, 200, []]);
  });

  it("counts the replies held for the listed orders and changes nothing", async () => {
    const [a, b] = [await drafted(), await drafted()];
    await drafted();
    // Shopify may send one event twice; the operator is told once.
    const id = randomUUID(), ask = () => send("customers/data_request", customer([a, b], "orders_requested"), { id });
    expect([...await Promise.all([ask(), ask()]), await ask(), await status(a)]).toEqual([...Array(3).fill({ status: 200 }), "draft"]);
    expect(reports.filter((r) => r.kind === "order_data_request"))
      .toEqual([{ kind: "order_data_request", shop: SHOP, tenantId: env.a, replies: 2, webhookId: id, requestId: "9999" }]);
    const count = async (orders: readonly Order[]) => { reports = []; await send("customers/data_request", customer(orders, "orders_requested"));
      return reports.flatMap((r) => (r.kind === "order_data_request" ? [r.replies] : [])); };
    await send("customers/redact", customer([a]));
    // One is erased; the warning also comes when nothing is held, so that the merchant can be told that.
    expect([await count([a, b]), await count([])]).toEqual([[1], [0]]);
  });

  it("erases every order reply of the store on shop/redact, and only that store's", async () => {
    const orders = Object.values(await everyState()), theirs = await drafted(env.b);
    fake.uninstalled = true;
    const id = randomUUID();
    expect((await send("shop/redact", { shop_id: 9001, shop_domain: SHOP }, { id })).status).toBe(200);
    expect([await holding(orders), await status(theirs)]).toEqual([[], "draft"]);
    expect(reports.filter((r) => r.kind === "redacted" || r.kind === "order_data_erased"))
      .toEqual([{ kind: "redacted", shop: SHOP }, { kind: "order_data_erased", shop: SHOP, tenantId: env.a, replies: 9, webhookId: id, requestId: null }]);
  });
});
