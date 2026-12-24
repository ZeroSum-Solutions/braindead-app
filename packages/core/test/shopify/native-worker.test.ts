// Native Shopify tier (C-21..C-24, C-26..C-30) against Postgres and FakeShopify.
import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { asService } from "@zs/db";
import { createTestDatabase, createTwoTenantFixture, type TestDatabase, type TwoTenantFixture } from "@zs/db/testing";
import { shopifyOrdersResponseSchema } from "@zs/contracts";
import { createComposioClient, createConnectionsWorker, createLocalShopifyPort, createShopifyClient,
  createShopifyNativeWorker, handleShopifyOperation, parseSealKeys,
  type HubPort, type ShopifyNativeDeps, type ShopifyNativeReport, type ShopifyWorkerOps } from "../../src/index.js";
import { addMember, makeClock, T0, type TestClock } from "../connections/harness.js";
import { FakeComposio } from "../connections/fake-composio.js";
import { CLIENT_ID, CLIENT_SECRET, FakeShopify, mintIdToken, SHOP, SHOP_GID, signWebhook } from "./fake-shopify.js";

const KEY_A = Buffer.alloc(32, 7).toString("base64"); const OWNER_EMAIL = "owner@example.com"; const DAY = 86_400_000;
const UNINSTALL_SQL = "UPDATE shopify_installs SET status='uninstalled', access_sealed=NULL, access_key_id=NULL, " +
  "refresh_sealed=NULL, refresh_key_id=NULL, access_expires_at=NULL, refresh_expires_at=NULL, uninstalled_at=now(), " +
  "generation=generation+1";

let db: TestDatabase; let fx: TwoTenantFixture; let fake: FakeShopify; let clock: TestClock;
let reports: ShopifyNativeReport[]; let hubCalls: string[]; let hubFails: boolean;
let worker: ReturnType<typeof makeNative>;
let a: { tenantId: string; memberId: string; userId: string }; let b: { tenantId: string; memberId: string; userId: string };

const q = (sql: string, p?: unknown[]) => db.pool.query(sql, p);
const tok = (over: Record<string, unknown> = {}, secret = CLIENT_SECRET, shop = SHOP) => mintIdToken(clock.now(), over, secret, shop);
const open = (t = tok()) => worker.open({ idToken: t });
const hub = (t = tok()) => worker.createHub({ idToken: t });
const ord = (t = tok(), s?: AbortSignal) => worker.orders({ idToken: t }, s);
const runL = (args: Record<string, unknown> = {}, r = runRow(), w = worker) =>
  w.run({ row: r, tool: "shopify_list_orders", arguments: args });
const cc = (who: typeof a, claimId: string) => worker.claimConfirm({ tenantId: who.tenantId, claimId, memberId: who.memberId });
const disconn = () => q("UPDATE connections SET status='disconnected', account_label=NULL");
const clrC = () => q("DELETE FROM connections");
const clrCP = async () => { await clrC(); await q("DELETE FROM tenant_plans"); };
const openAndLink = async () => { await open(); return hub(); };
const inst = async (shop = SHOP) => (await q("SELECT * FROM shopify_installs WHERE shop_domain=$1", [shop])).rows[0];
const conns = async () => (await q("SELECT tenant_id, id, tier, status, reauthorize_reason, external_account_id, " +
  "account_domain, account_label, revoke_outcome FROM connections ORDER BY created_at")).rows;
const plan = async (tId: string) =>
  (await q("SELECT billing_provider, shopify_shop_id FROM tenant_plans WHERE tenant_id=$1", [tId])).rows[0];
const locks = async () => (await q("SELECT 1 FROM shopify_locks")).rowCount;
const exch = () => fake.calls.filter((c) => c.body?.grant_type === "urn:ietf:params:oauth:grant-type:token-exchange"
  && String(c.body.requested_token_type).includes("offline"));
const gql = () => fake.calls.filter((c) => c.url.endsWith("/graphql.json"));
const runRow = (tId = a.tenantId, id = randomUUID()) => ({ tenant_id: tId, id, external_account_id: SHOP_GID,
  account_domain: SHOP, status: "active", last_error_code: null, revoke_outcome: null });
const bumpGen = () => q("UPDATE shopify_installs SET generation=generation+1").then(() => undefined);
const startClaim = async (who = a) => { const s = await worker.claimStart({ tenantId: who.tenantId, memberId: who.memberId });
  if (s.outcome !== "started") throw new Error("claim"); return s;
};
const afterGql = (hook: () => Promise<void>): typeof fetch => { let armed = true;
  return async (i, init) => { const r = await fake.fetch(i, init);
    if (armed && String(i).endsWith("/graphql.json")) { armed = false; await hook(); } return r; };
};
const holdToken = (match: (b: Record<string, unknown>) => boolean) => {
  let release!: () => void; let entered!: () => void; let armed = true;
  const gate = new Promise<void>((r) => { release = r; }); const inside = new Promise<void>((r) => { entered = r; });
  const held: typeof fetch = async (i, init) => {
    if (armed && String(i).endsWith("/oauth/access_token") && match(JSON.parse(String(init?.body)))) {
      armed = false; entered(); await gate;
    }
    return fake.fetch(i, init);
  };
  return { held, release, inside };
};
const faultOnce = (sql: RegExp): { service: ShopifyNativeDeps["service"]; fired: () => boolean } => { let armed = true;
  return { fired: () => !armed, service: (work) => asService(db.servicePool, (tx) => work(new Proxy(tx, { get(target, prop, recv) {
      const val = Reflect.get(target, prop, recv); if (prop !== "query") return val;
      return (text: unknown, ...rest: unknown[]) => {
        if (armed && typeof text === "string" && sql.test(text)) { armed = false; throw new Error("injected fault"); }
        return (val as (...args: unknown[]) => unknown).call(target, text, ...rest);
      };
    }, }))) };
};
const fakeHub = (): HubPort => ({ async createHub(input) { hubCalls.push(input.key); if (hubFails) return { kind: "failed" };
    const existing = await q("SELECT tenant_id FROM tenant_members WHERE lower(email)=$1", [input.ownerEmail]);
    const tId = createHash("sha256").update(input.key).digest("hex").replace(/^(.{8})(.{4}).(.{3}).(.{3})(.{12}).*$/, "$1-$2-4$3-8$4-$5");
    if (existing.rows[0] && existing.rows[0].tenant_id !== tId) return { kind: "email_has_hub" };
    await q("INSERT INTO tenants (tenant_id,name) VALUES ($1,$2) ON CONFLICT DO NOTHING", [tId, input.name]);
    await q("INSERT INTO tenant_members (tenant_id,id,email,role,created_at,updated_at) SELECT $1,$2,$3,'owner',$4,$4 " +
      "WHERE NOT EXISTS (SELECT 1 FROM tenant_members WHERE tenant_id=$1 AND lower(email)=$3)",
      [tId, randomUUID(), input.ownerEmail, new Date(T0)]);
    return { kind: "ok", tenantId: tId };
  }, async signInLink(email) { return `https://hub.example.test/sign-in?e=${encodeURIComponent(email)}`; },
});
const makeNative = (o: { fetch?: typeof fetch; hub?: HubPort; service?: ShopifyNativeDeps["service"]; timeoutMs?: number } = {}) =>
  createShopifyNativeWorker({ service: o.service ?? ((w) => asService(db.servicePool, w)),
    client: createShopifyClient({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, apiVersion: "2026-10",
      fetch: o.fetch ?? fake.fetch, timeoutMs: o.timeoutMs ?? 1000 }),
    clock, config: { clientId: CLIENT_ID, secrets: { current: CLIENT_SECRET },
      sealKeys: parseSealKeys({ current: KEY_A, currentId: "k1" }), graceDays: 7, orderReplies: false },
    hub: o.hub ?? fakeHub(), newId: randomUUID, report: (e) => reports.push(e), });

beforeAll(async () => { db = await createTestDatabase(); fx = await createTwoTenantFixture(db);
  a = { tenantId: fx.a.tenantId, ...(await addMember(fx, fx.a.tenantId, "owner")) };
  b = { tenantId: fx.b.tenantId, ...(await addMember(fx, fx.b.tenantId, "owner")) };
}, 120_000);
afterAll(async () => { await db?.close(); });
beforeEach(async () => { for (const t of ["outbox", "actions", "connections", "shopify_claims", "shopify_installs",
    "shopify_locks", "shopify_webhook_events", "tenant_plans"]) await q(`DELETE FROM ${t}`);
  await q("DELETE FROM tenant_members WHERE lower(email)=$1", [OWNER_EMAIL]);
  fake = new FakeShopify(); clock = makeClock(); fake.now = () => clock.now();
  reports = []; hubCalls = []; hubFails = false; worker = makeNative();
});

describe("shopify_open (C-21, C-22, C-29)", () => {
  it("reports plan/link states, rejects bad/non-expiring tokens, leases concurrent opens, blocks raced uninstall", async () => {
    expect([await open(), await hub(), await open()]).toMatchObject([
      { plan: { state: "none" }, link: { state: "none" } }, { outcome: "created" },
      { plan: { state: "none" }, link: { state: "linked" } },]);
    for (const [p, status, exp] of [["studio", "active", { state: "active", name: "Studio" }],
      ["solo", "trialing", { state: "trial", name: "Solo" }], ["pro", "past_due", { state: "active", name: "Pro" }],
      ["pro", "canceled", { state: "none" }]] as const) {
      await q("UPDATE tenant_plans SET plan=$1, plan_interval='month', status=$2 WHERE shopify_shop_id=$3", [p, status, SHOP_GID]);
      expect(await open()).toMatchObject({ plan: exp });
    }
    await q("UPDATE tenant_plans SET plan='studio', status='active' WHERE shopify_shop_id=$1", [SHOP_GID]);
    await disconn();
    expect(await open()).toMatchObject({ plan: { state: "none" }, link: { state: "none" } });
    await clrC(); await q("DELETE FROM shopify_installs"); fake.calls.length = 0;

    for (const bad of [tok({}, "x".repeat(48)), tok({ aud: "other" }), tok({ exp: Math.floor(T0 / 1000) - 100 }), "not-a-jwt"]) {
      expect(await open(bad )).toEqual({ outcome: "invalid_token" });
    }
    expect([fake.calls.length, await inst()]).toEqual([0, undefined]);
    reports.length = 0; fake.failNextToken = { status: 200, body: { access_token: "shpat_x", scope: "read_orders" } };
    expect([await open(), await inst(), reports])
      .toEqual([{ outcome: "not_supported" }, undefined, [{ kind: "non_expiring_refused", shop: SHOP }]]);
    const e0 = exch().length;
    const race = await Promise.all([open(), open()]);
    const row = await inst(); const e1 = exch().length;
    expect([e1 - e0 <= 1, race.some((r) => r.outcome === "ok") && race.every((r) => r.outcome === "ok" || r.outcome === "busy"),
      await locks(), exch().at(-1)!.body, row, Math.round((row.refresh_expires_at.getTime() - T0) / DAY),
      Math.round((row.access_expires_at.getTime() - T0) / 60_000), JSON.stringify(row).includes([...fake.currentAccess][0]!),
      /^zss1\./.test(row.access_sealed), await open(), exch().length - e1]).toMatchObject([
      true, true, 0, { expiring: 1 }, { shop_id: SHOP_GID, shop_domain: SHOP, status: "live", generation: "1" },
      90, 60, false, true, { shop: { domain: SHOP, name: "ZS Test Store" } }, 0,]);
    await q(UNINSTALL_SQL);
    expect([await makeNative({ fetch: afterGql(bumpGen) }).open({ idToken: tok() }), await inst(),
      await open(), (await inst()).status]).toMatchObject([
      { outcome: "unavailable" }, { status: "uninstalled", access_sealed: null }, { outcome: "ok" }, "live",]);
  });
});

describe("refresh and recovery (C-9, C-22, C-27)", () => {
  const isRef = (b: Record<string, unknown>) => b["grant_type"] === "refresh_token";
  const isOff = (b: Record<string, unknown>) => String(b["requested_token_type"] ?? "").includes("offline");

  it("handles lost refresh, invalid refresh + reopen, refresh/exchange mutual exclusion, stale writes, and cron deadline", async () => {
    await open(); const before = await inst(); clock.ms += 56 * 60_000; let lose = true;
    const flaky = makeNative({ fetch: async (i, init) => { const r = await fake.fetch(i, init);
      if (lose && String(i).endsWith("/oauth/access_token") && isRef(JSON.parse(String(init?.body)))) {
        lose = false; throw new Error("lost");
      } return r; } });
    expect([await flaky.run({ row: runRow(), tool: "shopify_list_orders", arguments: {} }), (await inst()).refresh_sealed,
      (await flaky.run({ row: runRow(), tool: "shopify_list_orders", arguments: {} })).kind])
      .toEqual([{ kind: "error", code: "provider_unavailable" }, before.refresh_sealed, "ok"]);
    const after = await inst();
    expect([after.refresh_sealed !== before.refresh_sealed, after.access_sealed !== before.access_sealed,
      after.refresh_expires_at.getTime() > before.refresh_expires_at.getTime(), fake.lastRefreshWithTokens.length,
      fake.lastRefreshWithTokens[0] === fake.lastRefreshWithTokens[1]]).toEqual([true, true, true, 2, true]);
    await hub(); const [c] = await conns(); fake.currentRefresh.clear(); clock.ms += 56 * 60_000;
    expect([await runL({}, runRow(c.tenant_id, c.id)),
      (await inst()).status, (await conns())[0].status, (await conns())[0].reauthorize_reason,
      await open(), (await inst()).status, (await conns())[0].status, (await conns())[0].reauthorize_reason]).toMatchObject([
      { kind: "error", code: "connection_needs_reconnect" }, "needs_reauth", "reauthorize", "auth_error",
      { outcome: "ok", link: { state: "linked", connection: "active" } }, "live", "active", null,]);

    fake.lastRefreshWithTokens = []; clock.ms += 56 * 60_000; const prev = await inst();
    const r1 = holdToken(isRef); const racing = makeNative({ fetch: r1.held });
    const first = racing.run({ row: runRow(), tool: "shopify_list_orders", arguments: {} }); await r1.inside;
    expect([await racing.run({ row: runRow(), tool: "shopify_list_orders", arguments: {} }), fake.lastRefreshWithTokens.length])
      .toEqual([{ kind: "error", code: "provider_unavailable" }, 0]);
    r1.release();
    expect([(await first).kind, fake.lastRefreshWithTokens.length, await locks(), (await inst()).refresh_sealed !== prev.refresh_sealed,
      (await racing.run({ row: runRow(), tool: "shopify_list_orders", arguments: {} })).kind, fake.lastRefreshWithTokens.length])
      .toEqual(["ok", 1, 0, true, "ok", 1]);

    const mid = await inst(); clock.ms += 56 * 60_000; const r2 = holdToken(isRef);
    const p2 = makeNative({ fetch: r2.held }).run({ row: runRow(), tool: "shopify_list_orders", arguments: {} }); await r2.inside;
    await q("UPDATE shopify_installs SET status='needs_reauth'"); const ex0 = exch().length;
    expect([await open(), exch().length]).toEqual([{ outcome: "busy" }, ex0]); r2.release();
    expect([await p2, await inst(), await locks()]).toMatchObject([{ kind: "error", code: "connection_needs_reconnect" },
      { status: "needs_reauth", refresh_sealed: mid.refresh_sealed, access_sealed: mid.access_sealed }, 0]);
    const r3 = holdToken(isOff); const opening = makeNative({ fetch: r3.held }).open({ idToken: tok() }); await r3.inside;
    await q("UPDATE shopify_installs SET status='live', access_expires_at=$1", [new Date(clock.ms + 60_000)]);
    const refN = () => fake.calls.filter((x) => isRef(x.body ?? {})).length;
    const ref0 = refN();
    expect([await worker.pass({ deadline: clock.ms + 20_000 }), await runL(), refN()])
      .toEqual([{ refreshed: 0 }, { kind: "error", code: "provider_unavailable" }, ref0]);
    r3.release();
    expect([await opening, refN(), await locks()]).toMatchObject([{ outcome: "ok" }, ref0, 0]);

    const onRef = (fn: () => Promise<unknown>): typeof fetch => async (i, init) => { const r = await fake.fetch(i, init);
      if (String(i).endsWith("/oauth/access_token") && isRef(JSON.parse(String(init?.body)))) await fn(); return r; };
    clock.ms += 56 * 60_000;
    expect([await makeNative({ fetch: onRef(() => q(UNINSTALL_SQL)) }).run({ row: runRow(), tool: "shopify_list_orders", arguments: {} })
      .then((x) => x.kind), await inst()]).toMatchObject(["error", { status: "uninstalled", access_sealed: null, refresh_sealed: null }]);
    await open(); clock.ms += 56 * 60_000;
    const succ = ["successor-access".padEnd(48, "-"), "successor-refresh".padEnd(48, "-")] as const;
    const overwrite = onRef(() => q("UPDATE shopify_installs SET access_sealed=$1, refresh_sealed=$2", [succ[0], succ[1]]));
    expect([await makeNative({ fetch: overwrite }).run({ row: runRow(), tool: "shopify_list_orders", arguments: {} }), await inst()])
      .toMatchObject([{ kind: "error", code: "provider_unavailable" },
        { status: "live", access_sealed: succ[0], refresh_sealed: succ[1] }]);

    await q("DELETE FROM shopify_installs"); await open(); const b4 = await inst(); clock.ms += 2 * DAY;
    expect([b4.refresh_expires_at.getTime() - clock.ms > 30 * DAY, (await worker.pass({ deadline: clock.ms + 20_000 })).refreshed,
      (await inst()).refresh_sealed !== b4.refresh_sealed]).toEqual([true, 1, true]);
    await q("UPDATE shopify_installs SET access_expires_at=$1", [new Date(clock.ms - 3_600_000)]);
    expect((await worker.pass({ deadline: clock.ms + 20_000 })).refreshed).toBe(0);
    clock.ms += 61 * DAY; const c0 = fake.calls.length;
    expect([await worker.pass({ deadline: clock.ms }), fake.calls.length]).toEqual([{ refreshed: 0 }, c0]);
    const hang: typeof fetch = async (i, init) => String(i).endsWith("/oauth/access_token")
      ? new Promise<Response>((_, rej) => { if (init?.signal?.aborted) rej(init.signal.reason);
        init?.signal?.addEventListener("abort", () => rej(init.signal!.reason), { once: true }); }) : fake.fetch(i, init);
    const began = Date.now();
    expect([await makeNative({ fetch: hang }).pass({ deadline: clock.ms + 250 }), Date.now() - began < 700,
      (await inst()).status, await locks(), (await worker.pass({ deadline: clock.ms + 20_000 })).refreshed])
      .toEqual([{ refreshed: 0 }, true, "live", 0, 1]);
  });
});

describe("shopify_create_hub, sign-in, relink, and claims (C-21, C-27)", () => {
  it("gates hub creation to verified owner, recovers failures, signs in, relinks, guards uninstall/faults/email_has_hub", async () => {
    await open();
    fake.accountOwner = false; expect(await hub()).toEqual({ outcome: "not_owner" });
    fake.accountOwner = true; fake.emailVerified = false;
    expect([await hub(), hubCalls.length]).toEqual([{ outcome: "not_owner" }, 0]);
    fake.emailVerified = true; hubFails = true;
    expect([await hub(), (await conns()).length]).toEqual([{ outcome: "unavailable" }, 0]);
    hubFails = false;
    expect([await hub(), hubCalls]).toEqual([
      { outcome: "created", businessName: "ZS Test Store", ownerEmail: OWNER_EMAIL }, ["shopify-9001", "shopify-9001"],]);
    const [row] = await conns();
    expect([row, await plan(row.tenant_id), await hub(), await open()])
      .toMatchObject([{ tier: "native", status: "active", external_account_id: SHOP_GID, account_domain: SHOP,
        account_label: "ZS Test Store" }, { billing_provider: "shopify", shopify_shop_id: SHOP_GID },
      { outcome: "already_linked" }, { link: { state: "linked", connection: "active" } }]);
    expect(await worker.signIn({ idToken: tok() }))
      .toEqual({ outcome: "ok", url: `https://hub.example.test/sign-in?e=${encodeURIComponent(OWNER_EMAIL)}` });
    await q("UPDATE connections SET status='reauthorize', reauthorize_reason='auth_error'");
    expect(await worker.signIn({ idToken: tok() })).toMatchObject({ outcome: "ok" });
    fake.accountOwner = false; expect(await worker.signIn({ idToken: tok() })).toEqual({ outcome: "not_owner" });
    fake.accountOwner = true; fake.email = "someone-else@example.com";
    expect(await worker.signIn({ idToken: tok() })).toEqual({ outcome: "not_available" });
    fake.email = OWNER_EMAIL; await disconn();
    expect(await hub()).toMatchObject({ outcome: "relinked" });
    expect(await plan((await conns()).find((c) => c.status === "active")!.tenant_id))
      .toEqual({ billing_provider: "shopify", shopify_shop_id: SHOP_GID });
    await disconn();
    const afterOnline: typeof fetch = async (i, init) => { const r = await fake.fetch(i, init);
      if (String(i).endsWith("/oauth/access_token") && String(JSON.parse(String(init?.body)).requested_token_type).includes("online")) {
        await q(UNINSTALL_SQL);
      } return r; };
    expect([await makeNative({ fetch: afterOnline }).createHub({ idToken: tok() }),
      (await conns()).filter((c) => c.status === "active").length]).toEqual([{ outcome: "not_installed" }, 0]);

    await clrCP(); await open();
    const base = fakeHub();
    const racing = makeNative({
      hub: { ...base, async createHub(i) { const m = await base.createHub(i); await q(UNINSTALL_SQL); return m; } }, });
    expect([await racing.createHub({ idToken: tok() }), (await conns()).length,
      (await q("SELECT 1 FROM tenant_plans WHERE shopify_shop_id=$1", [SHOP_GID])).rowCount]).toEqual([{ outcome: "not_installed" }, 0, 0]);
    await open();
    for (const stmt of [/INSERT INTO connections/, /INSERT INTO tenant_plans/]) { await clrCP(); const fault = faultOnce(stmt);
      await expect(makeNative({ service: fault.service }).createHub({ idToken: tok() })).rejects.toThrow("injected fault");
      expect([fault.fired(), (await conns()).length,
        (await q("SELECT 1 FROM tenant_plans WHERE shopify_shop_id=$1", [SHOP_GID])).rowCount]).toEqual([true, 0, 0]);
      expect(await hub()).toMatchObject({ outcome: "created" });
      const [r, ...rest] = await conns();
      expect([rest.length, await plan(r.tenant_id)]).toEqual([0, { billing_provider: "shopify", shopify_shop_id: SHOP_GID }]);
    }
    expect([new Set(hubCalls), (await q("SELECT count(*)::int AS n FROM tenants WHERE name='ZS Test Store'")).rows[0].n])
      .toEqual([new Set(["shopify-9001"]), 1]);
  });

  it("answers email_has_hub when owner email already owns a hub", async () => {
    await q("INSERT INTO tenant_members (tenant_id,id,email,role,created_at,updated_at) VALUES ($1,$2,$3,'owner',$4,$4)",
      [a.tenantId, randomUUID(), OWNER_EMAIL, new Date(T0)]);
    await open();
    expect([await hub(), (await conns()).length]).toEqual([{ outcome: "email_has_hub" }, 0]);
  });

  it("runs 3-step claims with replay, lockout (seq & concurrent), expiry, cross-tenant confirm race, billing conflict", async () => {
    await open(); const redeem = (code: string, t = tok()) => worker.redeemClaim({ idToken: t, code });
    const s = await startClaim();
    expect([/^[A-HJ-NP-Z2-9]{10}$/.test(s.code), (await q("SELECT code_hash FROM shopify_claims")).rows[0].code_hash.includes(s.code),
      await redeem(s.code)]).toMatchObject([true, false, { outcome: "redeemed" }]);
    const first = (await q("SELECT status, redeemed_at, shop_id, updated_at FROM shopify_claims")).rows[0];
    for (let i = 0; i < 6; i++) expect(await redeem(s.code)).toEqual({ outcome: "redeemed", businessName: expect.any(String) });
    const other = "other-store.myshopify.com"; fake.otherShops[other] = { gid: "gid://shopify/Shop/9002", name: "Other Store" };
    const savedRefresh = new Set(fake.currentRefresh);
    const ot = tok({}, CLIENT_SECRET, other); await open(ot );
    savedRefresh.forEach((t) => fake.currentRefresh.add(t));
    expect([await inst(), (await q("SELECT status, redeemed_at, shop_id, updated_at FROM shopify_claims")).rows[0],
      (await conns()).length, await worker.claimStatus({ tenantId: a.tenantId }), await redeem(s.code, ot),
      (await q("SELECT claim_failures FROM shopify_installs WHERE shop_domain=$1", [other])).rows[0].claim_failures,
      await cc(b, s.claimId),
      await worker.claimCancel({ tenantId: b.tenantId, claimId: s.claimId }), await worker.claimStatus({ tenantId: b.tenantId }),
      await cc(a, s.claimId),
      (await conns())[0], await plan(a.tenantId), await worker.claimStatus({ tenantId: a.tenantId })]).toMatchObject([
      { claim_failures: 0, claim_locked_until: null }, first, 0,
      { id: s.claimId, status: "redeemed", shop: { domain: SHOP, name: "ZS Test Store" } }, { outcome: "invalid_code" }, 1,
      { outcome: "not_found" }, { outcome: "not_found" }, null, { outcome: "confirmed" },
      { tenant_id: a.tenantId, tier: "native", status: "active" }, { billing_provider: "shopify", shopify_shop_id: SHOP_GID }, null,]);
    await clrCP();
    const c1 = await startClaim(); fake.accountOwner = false;
    expect(await redeem(c1.code)).toEqual({ outcome: "not_owner" }); fake.accountOwner = true;
    const c2 = await startClaim();
    expect([(await q("SELECT id FROM shopify_claims WHERE status IN ('open','redeemed')")).rowCount, await redeem(c1.code)])
      .toEqual([1, { outcome: "invalid_code" }]);
    for (let i = 0; i < 4; i++) expect(await redeem(`WRONGCODE${i}`)).toEqual({ outcome: "invalid_code" });
    expect(await redeem(c2.code)).toMatchObject({ outcome: "locked" });
    clock.ms += 61 * 60_000; expect(await redeem(c2.code)).toEqual({ outcome: "invalid_code" });
    await q("UPDATE shopify_installs SET claim_failures=0, claim_locked_until=NULL"); const c3 = await startClaim();
    const wrong = await Promise.all(Array.from({ length: 5 }, (_, i) => redeem(`CONCURRENT${i}`)));
    expect([wrong.every((r) => r.outcome === "invalid_code" || r.outcome === "locked"),
      (await inst()).claim_locked_until !== null, (await redeem(c3.code)).outcome]).toEqual([true, true, "locked"]);
    await q("UPDATE shopify_installs SET claim_failures=0, claim_locked_until=NULL");
    expect(await redeem(c3.code)).toMatchObject({ outcome: "redeemed" }); clock.ms += 16 * 60_000;
    expect([await cc(a, c3.claimId), (await conns()).length]) .toEqual([{ outcome: "expired" }, 0]);
    const one = await startClaim(a); const two = await startClaim(b); await redeem(one.code); await redeem(two.code);
    const race = await Promise.all([cc(a, one.claimId), cc(b, two.claimId)]);
    expect([race.filter((r) => r.outcome === "confirmed").length, race.filter((r) => r.outcome === "store_in_use").length,
      (await conns()).filter((c) => c.status === "active").length]).toEqual([1, 1, 1]);
    await clrCP();
    await q("INSERT INTO plan_checkouts (tenant_id,id,plan,plan_interval,status,created_by,created_at,updated_at) " +
      "VALUES ($1,$2,'solo','month','pending',$3,$4,$4)", [a.tenantId, randomUUID(), a.memberId, new Date(T0)]);
    const bc = await startClaim(a); await redeem(bc.code);
    expect([await cc(a, bc.claimId),
      (await conns()).length, await plan(a.tenantId), await worker.claimStatus({ tenantId: a.tenantId })]).toMatchObject([
      { outcome: "billing_conflict", reason: "stripe_plan_active" }, 0, undefined, { status: "redeemed" },]);
    await q("UPDATE plan_checkouts SET status='expired'");
    expect(await cc(a, bc.claimId)) .toMatchObject({ outcome: "confirmed" });
    await q("DELETE FROM plan_checkouts");
  });
});

describe("webhooks (C-24, C-28)", () => {
  const send = (topic: string, body: object, over: { hmac?: string | null; shop?: string | null; id?: string | null } = {}) => {
    const raw = JSON.stringify(body);
    return worker.webhook({ rawBody: Buffer.from(raw), hmac: over.hmac === undefined ? signWebhook(raw) : over.hmac, topic,
      shopDomain: over.shop === undefined ? SHOP : over.shop, webhookId: over.id === undefined ? randomUUID() : over.id });
  };
  const unin = { id: 9001, myshopify_domain: SHOP, domain: "shop.example.com" }; const red = { shop_id: 9001, shop_domain: SHOP };
  beforeEach(async () => { await openAndLink(); });

  it("handles 401 auth/cap/customer/id checks, uninstall/403/503/dedupe/report/compliance/unknown/5s timeout", async () => {
    for (const [topic, body, over] of [["app/uninstalled", unin, { hmac: signWebhook("{}") }],
      ["app/uninstalled", unin, { hmac: null }], ["app/uninstalled", unin, { id: null }],
      ["app/uninstalled", { ...unin, myshopify_domain: "other.myshopify.com" }],
      ["shop/redact", { shop_id: 1, shop_domain: "other.myshopify.com" }],
      ["app/uninstalled", unin, { hmac: null, shop: "not a shop\nforged-line" }],
      ["shop/redact", { ...red, customer: { id: 1 }, orders_to_redact: [1] }], ["shop/redact", { shop_domain: SHOP }],
      ["shop/redact", { shop_id: "abc", shop_domain: SHOP }], ["customers/redact", { shop_id: 1234, shop_domain: SHOP }],
      ["app/uninstalled", { ...unin, padding: "x".repeat(256 * 1024) }]] as
      [string, object, { hmac?: string | null; shop?: string | null; id?: string | null }?][]) {
      expect((await send(topic, body, over)).status).toBe(401);
    }
    const logs = reports.filter((r) => r.kind === "webhook").map(({ topic, shop, status }) => ({ topic, shop, status }));
    expect([logs[0], logs[5], logs.at(-1), (await conns())[0]!.status, (await inst()).status]).toEqual([
      { topic: "app/uninstalled", shop: SHOP, status: 401 }, { topic: "app/uninstalled", shop: "unknown", status: 401 },
      { topic: "app/uninstalled", shop: SHOP, status: 401 }, "active", "live",]);
    expect([(await send("orders/create", { id: 1 })).status,
      (await send("customers/data_request", { shop_id: 9001, shop_domain: SHOP, customer: { id: 1 } })).status,
      (await send("customers/redact", { shop_id: 9001, shop_domain: SHOP, customer: { id: 1 } })).status,
      (await q("SELECT topic FROM shopify_webhook_events ORDER BY topic")).rows.map((r) => r.topic)])
      .toEqual([200, 200, 200, ["customers/data_request", "customers/redact"]]);
    for (const fail of [{ status: 403 }, null]) { fake.failGraphql = fail;
      expect([(await send("app/uninstalled", unin)).status, (await send("shop/redact", red)).status,
        (await inst()).status, (await conns())[0]!.status]).toEqual([200, 200, "live", "active"]); }
    fake.failGraphql = { status: 503 };
    expect([reports.some((r) => r.kind === "delayed_uninstall_dropped" && r.shop === SHOP),
      (await send("app/uninstalled", unin)).status, (await inst()).status]).toEqual([true, 500, "live"]);
    fake.failGraphql = null; reports.length = 0;
    worker = makeNative({ fetch: async (i, init) => { clock.ms += 250; return fake.fetch(i, init); } });
    expect([(await send("app/uninstalled", unin)).status, reports.find((r) => r.kind === "webhook")])
      .toEqual([200, { kind: "webhook", topic: "app/uninstalled", shop: SHOP, status: 200, ms: 250 }]);
    const slow: typeof fetch = async (i, init) => !String(i).endsWith("/graphql.json") ? fake.fetch(i, init)
      : new Promise((_, rej) => { const t = setTimeout(() => rej(new Error("never")), 30_000);
        init?.signal?.addEventListener("abort", () => { clearTimeout(t); rej(new Error("aborted")); }); });
    worker = makeNative({ fetch: slow, timeoutMs: 6000 }); const started = Date.now();
    expect([(await send("app/uninstalled", unin)).status, Date.now() - started < 4800, (await inst()).status]).toEqual([500, true, "live"]);
    fake.uninstalled = true; reports.length = 0; worker = makeNative({ fetch: afterGql(bumpGen) });
    expect([(await send("app/uninstalled", unin)).status, (await inst()).status, (await conns())[0]!.status,
      reports.some((r) => r.kind === "uninstalled")]).toEqual([200, "live", "active", false]);
    worker = makeNative(); const id = randomUUID();
    expect((await send("app/uninstalled", unin, { id })).status).toBe(200); const c0 = fake.calls.length;
    expect([await inst(), (await conns())[0], (await send("app/uninstalled", unin, { id })).status, fake.calls.length]).toMatchObject([
      { status: "uninstalled", access_sealed: null, refresh_sealed: null, access_key_id: null, refresh_key_id: null },
      { status: "disconnected", account_label: null, revoke_outcome: "revoked" }, 200, c0,]);
  }, 15_000);

  it("shop/redact anonymizes history across tables, skips live/reinstall races, leaves tenant B intact", async () => {
    const OTHER_SHOP = "other-store.myshopify.com"; const OTHER_GID = "gid://shopify/Shop/777"; const NAME = "ZS Test Store";
    const cObj = (domain: string, label: string | null, id: string) => ({ id, toolkit: "shopify", accountLabel: label,
      accountDomain: domain, status: "active", reauthorizeReason: null, revokeFailed: false, readBlocked: false,
      lastCheckedAt: "2026-11-07T00:00:00.000Z", createdAt: "2026-11-07T00:00:00.000Z" });
    const seedAct = async (tId: string, actorId: string, cid: string, type: string, payload: object, res: object, ev: object | null) => {
      const aid = randomUUID();
      await asService(db.servicePool, async (tx) => {
        await tx.query("INSERT INTO actions (tenant_id,id,actor_id,action_type,target,payload,idempotency_key,result,created_at) " +
          "VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)", [tId, aid, actorId, type, JSON.stringify({ tenantId: tId, type: "connection", id: cid }),
          JSON.stringify(payload), `k-${aid}`, JSON.stringify(res), new Date(T0)]);
        if (ev) await tx.query("INSERT INTO outbox (tenant_id,id,action_id,event_type,payload,created_at) VALUES ($1,$2,$3,$4,$5,$6)",
          [tId, randomUUID(), aid, "connection.disconnect_requested", JSON.stringify(ev), new Date(T0)]);
      });
      return aid;
    };
    const leaks = async (needles: string[]) => { const found: string[] = [];
      for (const t of ["actions", "outbox", "connections", "shopify_installs", "shopify_claims", "shopify_webhook_events",
        "shopify_locks"]) for (const n of needles) {
        if ((await q(`SELECT 1 FROM ${t} x WHERE row_to_json(x)::text LIKE $1`, [`%${n}%`])).rowCount) found.push(`${t}:${n}`);
      } return found;
    };
    const [bound] = await conns(); const cid = bound.id;
    await asService(db.servicePool, (tx) => tx.query(
      "INSERT INTO connections (tenant_id,id,tier,toolkit,external_account_id,account_domain,account_label,status,connected_by," +
      "last_checked_at,created_at,updated_at) VALUES ($1,$2,'native','shopify',$3,$4,'Other Store','active',$5,$6,$6,$6)",
      [b.tenantId, cid, OTHER_GID, OTHER_SHOP, b.memberId, new Date(T0)]));
    const connect = await seedAct(bound.tenant_id, a.userId, cid, "connection.connect",
      { connectionId: cid, toolkit: "shopify", externalAccountId: SHOP_GID, accountDomain: SHOP, accountLabel: NAME },
      cObj(SHOP, NAME, cid), null);
    const disc = await seedAct(bound.tenant_id, a.userId, cid, "connection.disconnect", { connectionId: cid },
      { ...cObj(SHOP, NAME, cid), status: "disconnecting",
        extra: { accountDomain: SHOP, accountLabel: NAME, externalAccountId: SHOP_GID, note: `store ${SHOP} (${SHOP_GID})`, value: 1 } },
      { connectionId: cid, toolkit: "shopify", store: SHOP, name: NAME });
    await q("UPDATE actions SET idempotency_key=$2 WHERE id=$1", [disc, `disconnect:${SHOP}`]);
    await q("INSERT INTO shopify_locks (shop_domain, held_until, holder) VALUES ($1,$2,$3)", [SHOP, new Date(T0 - 1000), randomUUID()]);
    const bAct = await seedAct(b.tenantId, b.userId, cid, "connection.disconnect", { connectionId: cid },
      cObj(OTHER_SHOP, "Other Store", cid), { connectionId: cid, toolkit: "shopify" });
    const bBefore = (await q("SELECT payload, result FROM actions WHERE id=$1", [bAct])).rows[0];
    expect([await leaks([SHOP, NAME, SHOP_GID, "9001"]), (await send("shop/redact", red)).status,
      (await q("SELECT payload FROM actions WHERE id=$1", [connect])).rows[0].payload.accountDomain])
      .toEqual([expect.arrayContaining([`actions:${SHOP}`, `outbox:${SHOP}`]), 200, SHOP]);
    fake.uninstalled = true;
    for (const sql of ["UPDATE shopify_installs SET generation=generation+1",
      "UPDATE shopify_installs SET created_at=created_at + interval '1 minute'"]) {
      reports.length = 0; worker = makeNative({ fetch: afterGql(() => q(sql).then(() => undefined)) });
      expect([(await send("shop/redact", red)).status, (await inst()).shop_id,
        (await q("SELECT payload FROM actions WHERE id=$1", [connect])).rows[0].payload.accountDomain,
        reports.some((r) => r.kind === "redact_skipped_reinstall" && r.shop === SHOP)]).toEqual([200, SHOP_GID, SHOP, true]);
    }
    worker = makeNative(); const id = randomUUID();
    expect([(await send("shop/redact", red, { id })).status, await inst(), await leaks([SHOP, NAME, SHOP_GID, "Shop/9001"]),
      (await q("SELECT webhook_id, shop_domain FROM shopify_webhook_events")).rows])
      .toEqual([200, undefined, [], [{ webhook_id: id, shop_domain: "redacted.myshopify.com" }]]);
    const byId = Object.fromEntries((await q("SELECT id, payload, result, idempotency_key FROM actions WHERE tenant_id=$1",
      [bound.tenant_id])).rows.map((r) => [r.id, r]));
    expect([Object.keys(byId).sort(), byId[connect].payload, byId[connect].idempotency_key, byId[disc].idempotency_key,
      byId[disc].result.extra.note, (await q("SELECT payload FROM outbox WHERE action_id=$1", [disc])).rows[0].payload,
      (await q("SELECT payload, result FROM actions WHERE id=$1", [bAct])).rows[0],
      (await q("SELECT payload FROM outbox WHERE action_id=$1", [bAct])).rows[0].payload,
      (await q("SELECT account_domain, account_label, external_account_id FROM connections WHERE tenant_id=$1", [b.tenantId])).rows[0],
      (await send("shop/redact", red, { id })).status]).toMatchObject([
      [connect, disc].sort(), { connectionId: cid, accountDomain: "redacted.invalid", externalAccountId: "redacted", accountLabel: null },
      `k-${connect}`, `redacted:${disc}`, "store redacted.invalid (redacted)",
      { connectionId: cid, toolkit: "shopify", store: "redacted.invalid", name: "redacted" }, bBefore,
      { connectionId: cid, toolkit: "shopify" },
      { account_domain: OTHER_SHOP, account_label: "Other Store", external_account_id: OTHER_GID }, 200,]);
  });
});

describe("native reads, disconnect, embedded orders, pass sweep, Composio delegation (C-13, C-23, C-24, C-26, C-30)", () => {
  const iso = (daysAgo: number) => new Date(clock.ms - daysAgo * DAY).toISOString();
  const lastQ = () => gql().at(-1)!.body as { query: string; variables: { first: number; query: string } };

  it("reads within cost limit without customer data, maps 403/429/401/stale-401, disconnects", async () => {
    await openAndLink(); const [c] = await conns(); const row = runRow(c.tenant_id, c.id);
    fake.orders = [{ id: 1001, name: "#1001", created_at: "2026-11-01T10:00:00Z", customerId: 55, lineItems: 8 }];
    const fifty = await runL({ limit: 50 }, row);
    expect([fifty, (fifty as { projected: { orders: { line_items: unknown[] }[] } }).projected.orders[0]!.line_items.length,
      /customer|email|firstName|lastName/i.test(String(gql().at(-1)!.body?.query)), ((await runL({ limit: 5 }, row)) as
        { projected: { orders: { line_items: unknown[] }[] } }).projected.orders[0]!.line_items.length,
      ((await worker.run({ row, tool: "shopify_get_order", arguments: { orderId: "1001" } })) as
        { projected: { line_items: unknown[] } }).projected.line_items.length,
      fake.costs.every((x) => x <= 1000)]).toMatchObject([{ kind: "ok", projected: { orders: [{ id: "1001" }] } }, 3, false, 8, 8, true]);
    fake.failGraphql = { status: 403 };
    expect(await runL({}, row)) .toEqual({ kind: "error", code: "provider_permission_denied" });
    fake.failGraphql = { status: 429 };
    expect(await runL({}, row)) .toMatchObject({ kind: "error", code: "provider_rate_limited" });
    fake.failGraphql = { status: 401 };
    expect([await makeNative({ fetch: afterGql(bumpGen) }).run({ row, tool: "shopify_list_orders", arguments: {} }),
      (await conns())[0]!.status, (await inst()).status]).toEqual([{ kind: "error", code: "provider_unavailable" }, "active", "live"]);
    fake.failGraphql = null; fake.uninstalled = true;
    expect([await runL({}, row), (await conns())[0]])
      .toMatchObject([{ kind: "error", code: "connection_needs_reconnect" }, { status: "reauthorize", reauthorize_reason: "auth_error" }]);
    fake.uninstalled = false; await open(); await q("UPDATE connections SET status='disconnecting'");
    fake.failGraphql = { status: 503 }; expect(await worker.finishDisconnect(row)).toBe("pending");
    fake.failGraphql = null;
    expect([await worker.finishDisconnect(row), fake.uninstalled, await inst(), (await conns())[0]]).toMatchObject([
      "disconnected", true, { status: "uninstalled", access_sealed: null },
      { status: "disconnected", account_label: null, revoke_outcome: "revoked" },]);
  });

  it("orders enforces not_linked, abort forwarding, isolation, cost 152, 60d window, caps, sums, skip/offset", async () => {
    for (const bad of [tok({}, "x".repeat(48)), tok({ aud: "other" }), "not-a-jwt"]) {
      expect(await ord(bad )).toEqual({ outcome: "invalid_token" });
    }
    expect([await ord(), fake.calls.length, await inst()]).toEqual([{ outcome: "not_linked" }, 0, undefined]);
    await open(); const before = await inst(); clock.ms += 56 * 60_000; const c0 = fake.calls.length;
    expect([await ord(), fake.calls.length, (await inst()).access_sealed])
      .toEqual([{ outcome: "not_linked" }, c0, before.access_sealed]);
    await hub(); fake.orders = [{ id: 1, name: "#1", created_at: iso(1) }];
    const raced = makeNative({
      fetch: afterGql(() => q("UPDATE connections SET status='disconnected', account_label=NULL").then(() => undefined)), });
    expect(await raced.orders({ idToken: tok() })).toEqual({ outcome: "not_linked" });
    await clrC(); await hub(); const [c2] = await conns();
    await q("UPDATE connections SET status='disconnecting' WHERE id=$1", [c2.id]);
    expect(await worker.finishDisconnect(runRow(c2.tenant_id, c2.id))).toBe("disconnected");
    const c1 = fake.calls.length; expect(await ord()).toEqual({ outcome: "not_linked" });
    clock.ms += 56 * 60_000;
    expect([await ord(), fake.calls.length, await inst()]).toMatchObject([
      { outcome: "not_linked" }, c1, { status: "uninstalled", access_sealed: null, refresh_sealed: null },]);

    const seen: Array<AbortSignal | undefined> = [];
    const stub = { orders: async (_i: { idToken: string }, s?: AbortSignal) =>
      { seen.push(s); return { outcome: "not_linked" as const }; } };
    const ac = new AbortController(); const ops = stub as unknown as ShopifyWorkerOps;
    const op = await handleShopifyOperation(ops, "orders", JSON.stringify({ idToken: "aaaa.bbbb.cccc" }), ac.signal);
    expect([op, await createLocalShopifyPort(ops).orders({ idToken: "aaaa.bbbb.cccc" }, ac.signal), seen])
      .toEqual([{ status: 200, body: { outcome: "not_linked" } }, { outcome: "not_linked" }, [ac.signal, ac.signal]]);

    fake.uninstalled = false; await openAndLink();
    const OTHER = "other-store.myshopify.com"; const THIRD = "third-store.myshopify.com";
    fake.otherShops = { [OTHER]: { gid: "gid://shopify/Shop/9002", name: "Other" },
      [THIRD]: { gid: "gid://shopify/Shop/9003", name: "Third" } };
    fake.orders = [{ id: 1, name: "#A-1", created_at: iso(1), lineItems: 3, customerId: 55 }];
    fake.ordersByShop = { [OTHER]: [{ id: 2, name: "#B-1", created_at: iso(1) }], [THIRD]: [{ id: 3, name: "#C-1", created_at: iso(1) }] };
    try { const ca = fake.calls.length; const mine = await ord();
      expect([fake.calls.slice(ca).map((c) => c.url.split("/").at(-1)), fake.costs.at(-1),
        /lineItems|title|legacyResourceId|\bid\b|customer|email|firstName|lastName|phone|address/i.test(lastQ().query),
        /customer|email|55/i.test(JSON.stringify(mine))]).toEqual([["graphql.json"], 152, false, false]);
      if (mine.outcome !== "ok") throw new Error("unreachable");
      expect([mine.orders.map((o) => o.name), Object.keys(mine.orders[0]!).sort()])
        .toEqual([["#A-1"], ["createdAt", "displayFinancialStatus", "displayFulfillmentStatus", "name", "total"]]);
      fake.email = "owner-b@example.com";
      const savedRef = new Set(fake.currentRefresh);
      const oTok = tok({}, CLIENT_SECRET, OTHER); const tTok = tok({}, CLIENT_SECRET, THIRD);
      await open(oTok); await hub(oTok); await open(tTok);
      savedRef.forEach((t) => fake.currentRefresh.add(t));
      const cb0 = fake.calls.length;
      expect([await ord(oTok), await ord(tTok), fake.calls.length]).toMatchObject([
        { outcome: "ok", orders: [{ name: "#B-1" }], summary: { count: 1 } }, { outcome: "not_linked" }, cb0 + 1,]);
    } finally { fake.email = OWNER_EMAIL; await clrC();
      await q("DELETE FROM tenant_members WHERE lower(email)='owner-b@example.com'");
    }
    fake.uninstalled = false; await openAndLink(); fake.hangGraphql = true;
    const ac2 = new AbortController(); const pend = ord(tok(), ac2.signal);
    const g0 = gql().length; for (let i = 0; i < 200 && gql().length === g0; i++) await new Promise((r) => setTimeout(r, 5));
    ac2.abort(); expect(await pend).toEqual({ outcome: "unavailable" });
    clock.ms += 56 * 60_000;
    expect([await ord(), reports.some((r) => r.kind === "refreshed")]).toMatchObject([{ outcome: "ok" }, true]);
    clock.ms += 56 * 60_000;
    await q("INSERT INTO shopify_locks (shop_domain, held_until, holder) VALUES ($1,$2,$3)",
      [SHOP, new Date(clock.ms + 30_000), randomUUID()]);
    expect(await ord()).toEqual({ outcome: "busy" }); await q("DELETE FROM shopify_locks");
    for (const status of [403, 429]) { fake.failGraphql = { status }; expect(await ord()).toEqual({ outcome: "unavailable" });
    }
    expect((await conns())[0]!.status).toBe("active"); fake.failGraphql = { status: 401 };
    expect([await ord(), (await conns())[0]])
      .toMatchObject([{ outcome: "unavailable" }, { status: "reauthorize", reauthorize_reason: "auth_error" }]);

    fake.failGraphql = null; await open(); fake.orders = [];
    expect(await ord()).toEqual({ outcome: "ok", orders: [], summary: { count: 0, total: null } });
    clock.ms += 3 * DAY;
    fake.orders = Array.from({ length: 12 }, (_, i) => ({ id: 2000 + i, name: `#${2000 + i}`, created_at: iso(12 - i), total: "10.50" }));
    const o12 = await ord();
    expect([lastQ().variables, o12]).toMatchObject([{ first: 50, query: `created_at:>='${iso(60)}' created_at:<='${iso(0)}'` },
      { outcome: "ok", summary: { count: 12, total: { amount: "126.00", currency: "USD" } } },]);
    if (o12.outcome === "ok") expect([o12.orders.map((o) => o.name), o12.orders[0]]).toEqual([
      Array.from({ length: 10 }, (_, i) => `#${2011 - i}`),
      { name: "#2011", createdAt: iso(1), displayFinancialStatus: "paid", displayFulfillmentStatus: "unfulfilled",
        total: { amount: "10.50", currency: "USD" } },]);
    fake.orders = [{ id: 1, name: "#1", created_at: iso(1) }, { id: 2, name: "#2", created_at: iso(2), currency: "CAD" }];
    expect(await ord()).toMatchObject({ outcome: "ok", summary: { count: 2, total: null } });
    fake.orders = Array.from({ length: 60 }, (_, i) =>
      ({ id: 5000 + i, name: `#${5000 + i}`, created_at: iso(59 - i * 0.9), total: "1.00" }));
    expect(await ord()).toMatchObject({ outcome: "ok",
      orders: [expect.objectContaining({ name: "#5059" }), ...Array(9).fill(expect.any(Object))],
      summary: { count: 50, total: { amount: "50.00", currency: "USD" } } });
    fake.orders = Array.from({ length: 50 }, (_, i) => ({ id: 3000 + i, name: `#${3000 + i}`, created_at: iso(1 + i / 100),
      total: "999999999999999.99" }));
    const big = await ord();
    expect([shopifyOrdersResponseSchema.safeParse(big).success, big]).toMatchObject([true,
      { outcome: "ok", summary: { count: 50, total: { amount: "49999999999999999.50", currency: "USD" } } }]);
    fake.orders = [{ id: 1, name: "#1", created_at: iso(1) }, { id: 2, name: "x".repeat(101), created_at: iso(2) },
      { id: 3, name: "#3", created_at: "+010000-01-01T00:00:00.000Z" }, { id: 4, name: "#4", created_at: iso(3), currency: "usd" },
      { id: 5, name: "#5", created_at: iso(4), total: "1234567890123456.00" },
      { id: 6, name: "#6", created_at: iso(5), financialStatus: "P".repeat(61) },
      { id: 7, name: "#7", created_at: iso(5), fulfillmentStatus: 7 }, { id: 8, name: "#8", created_at: "1" },
      { id: 9, name: "#9", created_at: "March 5" }, { id: 10, name: "#10", created_at: "2026-02-30T00:00:00Z" },
      { id: 11, name: "#11", created_at: iso(6), fulfillmentStatus: null }];
    const clean = await ord();
    expect([shopifyOrdersResponseSchema.safeParse(clean).success, clean]).toMatchObject([true, { outcome: "ok", summary: { count: 2 },
      orders: [expect.objectContaining({ name: "#1" }), expect.objectContaining({ name: "#11", displayFulfillmentStatus: null })] }]);
    fake.ignoreSearch = true; const inside = new Date(clock.ms - DAY);
    const offset = `${new Date(inside.getTime() - 5 * 3_600_000).toISOString().slice(0, 19)}-05:00`;
    fake.orders = [{ id: 1, name: "#1", created_at: offset }, { id: 2, name: "#2", created_at: iso(61) },
      { id: 3, name: "#3", created_at: new Date(clock.ms + DAY).toISOString() }];
    const off = await ord();
    if (off.outcome !== "ok") throw new Error("unreachable");
    expect([off.orders.map((o) => [o.name, o.createdAt]), off.summary.count])
      .toEqual([[["#1", inside.toISOString().replace(/\.\d{3}Z$/, ".000Z")]], 1]);
  });

  it("sweeps >30d webhooks, stale locks, lapsed claims; delegates native rows from Composio worker", async () => {
    const seed = (tId: string, status: string, exp: number, h: string) => q(
      "INSERT INTO shopify_claims (tenant_id,id,code_hash,status,shop_id,shop_domain,shop_name,expires_at," +
      "redeemed_at,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,'Store',$7,$8,$9,$9)", [tId, randomUUID(), h.repeat(64), status,
        SHOP_GID, SHOP, new Date(exp), status === "open" ? null : new Date(T0 - 1000), new Date(T0 - 3_600_000)]);
    await q("INSERT INTO shopify_webhook_events (webhook_id, topic, shop_domain, received_at) VALUES " +
      "('old','app/uninstalled',$1,$2), ('fresh','app/uninstalled',$1,$3)",
      [SHOP, new Date(T0 - 30 * DAY - 1000), new Date(T0 - 29 * DAY)]);
    await q("INSERT INTO shopify_locks (shop_domain, held_until, holder) VALUES ($1,$2,$3), ($4,$5,$3)",
      [SHOP, new Date(T0 - 1000), randomUUID(), "other.myshopify.com", new Date(T0 + 30_000)]);
    await seed(a.tenantId, "redeemed", T0 - 1000, "a"); await seed(a.tenantId, "confirmed", T0 - 1000, "c");
    await seed(b.tenantId, "open", T0 + 60_000, "b");
    await worker.pass({ deadline: clock.ms + 20_000 });
    expect([(await q("SELECT webhook_id FROM shopify_webhook_events")).rows.map((r) => r.webhook_id),
      (await q("SELECT shop_domain FROM shopify_locks")).rows.map((r) => r.shop_domain),
      (await q("SELECT tenant_id, status FROM shopify_claims ORDER BY status")).rows
        .map((r) => `${r.tenant_id === a.tenantId ? "a" : "b"}:${r.status}`)])
      .toEqual([["fresh"], ["other.myshopify.com"], ["a:confirmed", "a:expired", "b:open"]]);
    await openAndLink(); const composio = new FakeComposio();
    const cw = createConnectionsWorker({ service: (w) => asService(db.servicePool, w),
      composio: createComposioClient({ apiKey: "test-key", baseUrl: "https://composio.test/api/v3.1",
        fetch: composio.fetch, timeoutMs: 1500 }),
      clock, config: { env: "preview", callbackUrl: "https://dashboard.example.test/api/connections/callback",
        authConfigIds: { shopify: "ac_shopify" } }, native: worker });
    const [c] = await conns(); fake.orders = [{ id: 7, name: "#7", created_at: "2026-11-01T10:00:00Z" }];
    expect(await cw.run({ tenantId: c.tenant_id, connectionId: c.id, tool: "shopify_list_orders", arguments: {} }))
      .toMatchObject({ outcome: "ok" });
    await q("UPDATE connections SET status='disconnecting'");
    expect([await cw.disconnect({ tenantId: c.tenant_id, connectionId: c.id }), (await cw.pass()).stopped, composio.calls.length])
      .toEqual([{ outcome: "disconnected" }, null, 0]);
  });
});
