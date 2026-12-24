import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import {
  CONNECTOR_SIGNATURE_HEADERS, createHttpShopifyPort, createLocalShopifyPort, createLocalStubSessionCheck,
  createShopifyClient, createShopifyNativeWorker, parseSealKeys, signConnectorRequest,
  type ConnectionLimiter, type HubPort, type ShopifyPort,
} from "@zs/core";
import {
  SHOPIFY_EMBEDDED_ADDRESS_HEADER as ADDR_HDR, SHOPIFY_EMBEDDED_ADDRESS_SIGNATURE_HEADER as SIG_HDR,
  shopifyEmbeddedAddressMessage, shopifyOpenResponseSchema,
} from "@zs/contracts";
import { asService } from "@zs/db";
import { createApp, createHs256Verifier, type App } from "../src/app.js";
import type { ClientIpConfig } from "../src/public/client-ip.js";
import { parseConnectionsEnv, parseShopifyNativeEnv } from "../src/connections/config.js";
import { connectionsInternalRoutes } from "../src/connections/internal.js";
import { shopifyWebhookRoutes } from "../src/connections/shopify-webhook.js";
import { shopifyNativeReporter, startConnectionsWorker } from "../src/connections/start.js";
import {
  call, catchMessage, clock, oc, ORIGIN, SECRET, signedInMember, sm, useHarness, type MemberSetup,
} from "./setup/t11-helpers.js";
import {
  CLIENT_ID, CLIENT_SECRET, FakeShopify, mintIdToken, SHOP, SHOP_GID, signWebhook,
} from "../../../packages/core/test/shopify/fake-shopify.js";
import { addMember, makeClock, T0 } from "../../../packages/core/test/connections/harness.js";

const [OWNER_EMAIL, KEY_A, PROJECT_REF] = ["merchant@example.com", Buffer.alloc(32, 7).toString("base64"), "abcdefghijklmnopqrst"];
const [HOST, SERVICE_KEY] = ["worker.haldenrowe.example", `sb_secret_${"k".repeat(24)}`];
const INTERNAL = ["conn", "internal", "f".repeat(32)].join("-");
const WORKER_ENV = {
  COMPOSIO_API_KEY: ["test", "composio", "k".repeat(20)].join("-"), CONNECTIONS_ENV: "preview",
  CONNECTIONS_INTERNAL_SECRET: INTERNAL, CONNECTIONS_DATABASE_URL: "postgres://zs_connections@127.0.0.1:55432/zs_dev",
  CONNECTIONS_SHOPIFY_AUTH_CONFIG_ID: "ac_shopify", CONNECTIONS_CALLBACK_URL: "https://app.haldenrowe.example/api/connections/callback",
  CRON_SECRET: ["test", "cron", "c".repeat(32)].join("-"),
};
const NATIVE_ENV = {
  SHOPIFY_CLIENT_ID: "a".repeat(32), SHOPIFY_CLIENT_SECRET: ["test", "client", "s".repeat(24)].join("-"),
  SHOPIFY_TOKEN_SEAL_KEY: KEY_A, SHOPIFY_TOKEN_SEAL_KEY_ID: "k1", ZS_TARGET_REF: PROJECT_REF,
  SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY, HUB_SIGN_IN_URL: "https://app.haldenrowe.example/auth/confirm",
};
const envError = (v: Record<string, string | undefined>) => catchMessage(() => parseConnectionsEnv(v));

describe("parseShopifyNativeEnv (C-22)", () => {
  it("stays off when unset, parses full set with defaults, requires CONNECTIONS_, and rejects missing/invalid vars", async () => {
    expect([parseShopifyNativeEnv({}), parseShopifyNativeEnv({ SHOPIFY_BILLING_APP_HANDLE: "zs" }),
      parseConnectionsEnv(WORKER_ENV).worker?.shopify]).toEqual([null, null, null]);
    expect(parseConnectionsEnv({ ...WORKER_ENV, ...NATIVE_ENV }).worker?.shopify).toMatchObject({
      clientId: "a".repeat(32), apiVersion: "2026-10", graceDays: 7, projectRef: PROJECT_REF,
      signInUrl: NATIVE_ENV.HUB_SIGN_IN_URL, secrets: { current: NATIVE_ENV.SHOPIFY_CLIENT_SECRET }, sealKeys: { current: { id: "k1" } },
    });
    expect(() => parseConnectionsEnv({ ...NATIVE_ENV })).toThrow(/CONNECTIONS_/);
    // C-32: off unless it says exactly `on`, and never a reason to start the tier.
    const replies = (v: Record<string, string>) => parseShopifyNativeEnv({ ...NATIVE_ENV, ...v })?.orderReplies;
    expect([replies({}), replies({ ORDER_REPLIES: "" }), replies({ ORDER_REPLIES: "off" }), replies({ ORDER_REPLIES: "on" }),
      parseShopifyNativeEnv({ ORDER_REPLIES: "on" }), parseConnectionsEnv({ ...WORKER_ENV, ORDER_REPLIES: "on" }).worker?.shopify])
      .toEqual([false, false, false, true, null, null]);
    expect(envError({ ...WORKER_ENV, ...NATIVE_ENV, ORDER_REPLIES: "true" })).toContain("ORDER_REPLIES");
    // The started worker keeps the switch: off answers at once, on goes to the database (none listens here).
    const started = async (v: Record<string, string>) => {
      const env = parseConnectionsEnv({ ...WORKER_ENV, ...NATIVE_ENV, CONNECTIONS_DATABASE_URL: "postgres://zs@127.0.0.1:1/none", ...v }).worker!;
      const app = startConnectionsWorker(env, { clock: { now: () => new Date(T0) } });
      try {
        return await app.native!.orderLookup({ tenantId: randomUUID(), orderNumber: "1", replyEmail: "ada@example.com" })
          .then((a) => a.outcome, (e: Error) => [e.message, (e.cause as { code?: string }).code]);
      } finally { await app.pool.end(); }
    };
    expect([await started({}), await started({ ORDER_REPLIES: "off" }), await started({ ORDER_REPLIES: "on" })])
      .toEqual(["off", "off", ["Database unavailable (connect)", "ECONNREFUSED"]]);
    // A lookup that the database broke is a warning; every other one is an ordinary line.
    const lines: unknown[] = [], note = (level: string) => (_m: string, e: unknown) => { lines[lines.length] = [level, (e as { code: string }).code]; };
    const log = shopifyNativeReporter({ info: note("info"), warn: note("warn") });
    for (const code of ["failed", "answered", "unavailable"]) log({ kind: "order_lookup", tenantId: randomUUID(), connectionId: null, code, ms: 1 });
    expect(lines).toEqual([["warn", "failed"], ["info", "answered"], ["info", "unavailable"]]);
    // A customer's privacy request needs a person; an erasure that ran does not (C-34).
    const kinds: unknown[] = [], seen = (level: string) => (_m: string, e: unknown) => { kinds[kinds.length] = [level, (e as { kind: string }).kind]; };
    const privacy = shopifyNativeReporter({ info: seen("info"), warn: seen("warn") }), about = { shop: "x.myshopify.com", webhookId: "w" };
    for (const kind of ["order_data_request", "order_data_erased"] as const) privacy({ ...about, kind, tenantId: randomUUID(), replies: 0, requestId: null });
    privacy({ ...about, kind: "order_list_unreadable", entries: 1 });
    expect(kinds).toEqual([["warn", "order_data_request"], ["info", "order_data_erased"], ["warn", "order_list_unreadable"]]);
    for (const name of Object.keys(NATIVE_ENV)) {
      const rest = Object.fromEntries(Object.entries(NATIVE_ENV).filter(([k]) => k !== name));
      const msg = envError({ ...WORKER_ENV, ...rest, SHOPIFY_API_VERSION: "2026-10" });
      expect(msg).toContain(name);
      for (const val of [NATIVE_ENV.SHOPIFY_CLIENT_SECRET, SERVICE_KEY, KEY_A]) expect(msg).not.toContain(val);
    }
    for (const [over, exp] of [
      [{ SHOPIFY_TOKEN_SEAL_KEY: "short" }, "SHOPIFY_TOKEN_SEAL_KEY"],
      [{ SHOPIFY_TOKEN_SEAL_KEY_PREVIOUS: Buffer.alloc(32, 9).toString("base64") }, "SHOPIFY_TOKEN_SEAL_KEY_PREVIOUS_ID"],
      [{ SHOPIFY_TOKEN_SEAL_KEY_PREVIOUS: KEY_A, SHOPIFY_TOKEN_SEAL_KEY_PREVIOUS_ID: "k0" }, /previous seal key must differ/],
      [{ SHOPIFY_CLIENT_SECRET_PREVIOUS: NATIVE_ENV.SHOPIFY_CLIENT_SECRET }, "SHOPIFY_CLIENT_SECRET_PREVIOUS"],
      [{ SHOPIFY_API_VERSION: "2026-11" }, "SHOPIFY_API_VERSION"],
      [{ SUPABASE_SERVICE_ROLE_KEY: "not-a-key" }, "SUPABASE_SERVICE_ROLE_KEY"],
      [{ HUB_SIGN_IN_URL: "http://app.example.com/x" }, "HUB_SIGN_IN_URL"],
    ] as [Record<string, string>, string | RegExp][]) {
      const msg = envError({ ...WORKER_ENV, ...NATIVE_ENV, ...over });
      if (typeof exp === "string") expect(msg).toContain(exp); else expect(msg).toMatch(exp);
    }
  });
});

let staffA: MemberSetup, fake: FakeShopify, nativeClock: ReturnType<typeof makeClock>;
let native: ReturnType<typeof makeNative>, hubKeys: string[], limiterRefuses = false, on: App, off: App;
let charged: Parameters<ConnectionLimiter["take"]>[0][] = [];
const getH = useHarness({ clock, activepieces: {} }, async (h) => {
  staffA = await signedInMember(h.database, h.fixture, h.a.tenantId, "staff");
  await addMember(h.fixture, h.b.tenantId, "owner");
}, 120_000);
const q = (sql: string, p: unknown[] = []) => getH().database.pool.query(sql, p);
const limiter: ConnectionLimiter = {
  async take(c) { charged.push(c); return limiterRefuses ? { ok: false, retryAfterSeconds: 31 } : { ok: true }; },
};
const fakeHub = (): HubPort => ({
  async createHub(input) {
    hubKeys.push(input.key);
    const ex = await q("SELECT tenant_id FROM tenant_members WHERE lower(email)=$1", [input.ownerEmail]);
    const tid = createHash("sha256").update(input.key).digest("hex").replace(/^(.{8})(.{4}).(.{3}).(.{3})(.{12}).*$/, "$1-$2-4$3-8$4-$5");
    if (ex.rows[0] && ex.rows[0].tenant_id !== tid) return { kind: "email_has_hub" };
    await q("INSERT INTO tenants (tenant_id,name) VALUES ($1,$2) ON CONFLICT DO NOTHING", [tid, input.name]);
    await q(`INSERT INTO tenant_members (tenant_id,id,email,role,created_at,updated_at) SELECT $1,$2,$3,'owner',$4,$4
      WHERE NOT EXISTS (SELECT 1 FROM tenant_members WHERE tenant_id=$1 AND lower(email)=$3)`,
    [tid, randomUUID(), input.ownerEmail, new Date(T0)]);
    return { kind: "ok", tenantId: tid };
  },
  signInLink: async (email) => `https://hub.example.test/sign-in?e=${encodeURIComponent(email)}`,
});
const makeNative = () => createShopifyNativeWorker({
  service: (w) => asService(getH().database.servicePool, w), clock: nativeClock, hub: fakeHub(), newId: randomUUID,
  client: createShopifyClient({
    clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, apiVersion: "2026-10", fetch: fake.fetch, timeoutMs: 1000,
  }),
  config: {
    clientId: CLIENT_ID, secrets: { current: CLIENT_SECRET },
    sealKeys: parseSealKeys({ current: KEY_A, currentId: "k1" }), graceDays: 7, orderReplies: false,
  },
});
const build = (shopify: ShopifyPort | null, shopifyAppHandle?: string,
  edge: { clientIp?: ClientIpConfig; embeddedAddressSecret?: string } = {}) =>
  createApp({
    ...(shopifyAppHandle ? { shopifyAppHandle } : {}), verifier: createHs256Verifier(SECRET, { clock }),
    sessionCheck: createLocalStubSessionCheck(getH().database.db, clock), clock, db: getH().database.db, generateId: randomUUID,
    config: { allowedOrigins: [ORIGIN] },
    ...(shopify === null ? {} : { connections: {
      connector: {} as never, stateSecrets: { current: ["conn", "state", "e".repeat(32)].join("-") },
      returnUrl: "https://app.haldenrowe.example/account/connections", limiter, shopify, orderReplies: false, ...edge } }),
  });

beforeEach(async () => {
  for (const t of ["connections", "shopify_claims", "shopify_installs", "shopify_locks", "shopify_webhook_events",
    "tenant_plans", "connector_request_nonces"]) await q(`DELETE FROM ${t}`);
  await q("DELETE FROM tenant_members WHERE lower(email)=$1", [OWNER_EMAIL]);
  [fake, nativeClock, hubKeys, charged, limiterRefuses] = [new FakeShopify(), makeClock(), [], [], false];
  fake.now = () => nativeClock.now();
  fake.email = OWNER_EMAIL;
  native = makeNative();
  [on, off] = [build(createLocalShopifyPort(native)), build(null)];
});

const tok = (over: Record<string, unknown> = {}) => mintIdToken(nativeClock.now(), over);
const emb = (app: App, op: string, t: string | null, body?: unknown) => app.request(`${ORIGIN}/public/v1/shopify/embedded/${op}`, {
  method: "POST", headers: { "content-type": "application/json", ...(t === null ? {} : { authorization: `Bearer ${t}` }) },
  body: JSON.stringify(body ?? {}),
});
const json = async (r: Response) => (await r.json()) as Record<string, unknown>;
const embJ = async (op: string, body?: unknown, app = on) => json(await emb(app, op, tok(), body));
const claimsApi = (m: string, path: string, token?: string, body?: unknown) =>
  call(on, m, `/v1/shopify/claims${path}`, { ...(token ? { token } : {}), ...(body === undefined ? {} : { body }) });
const deadPort = () => createHttpShopifyPort({
  workerUrl: `https://${HOST}`, env: "preview", secrets: { current: INTERNAL }, clock: nativeClock,
  fetch: async () => { throw new Error("down"); },
});

describe("embedded routes, claims, internal routes, and webhooks (C-21..C-24, C-29, C-30)", () => {
  it("handles off/401, open/orders/create-hub/sign-in/redeem-claim, deploy-overlap, limits, busy, no PII", async () => {
    const h = getH();
    for (const op of ["open", "orders", "create-hub", "sign-in", "redeem-claim"]) expect((await emb(off, op, tok())).status, op).toBe(404);
    expect([(await call(off, "POST", "/v1/shopify/claims", { token: h.a.token, body: {} })).status,
      (await call(off, "GET", "/v1/shopify/claims/current", { token: h.a.token })).status]).toEqual([404, 404]);
    const forged = mintIdToken(nativeClock.now(), {}, "z".repeat(48));
    for (const op of ["open", "orders"]) for (const t of [null, "not-a-token", forged]) expect((await emb(on, op, t)).status).toBe(401);
    expect(fake.calls).toHaveLength(0);

    const res = await emb(on, "open", tok());
    expect([res.status, res.headers.get("cache-control"), res.headers.get("set-cookie"), await json(res)]).toEqual([200, "no-store", null,
      { outcome: "ok", shop: { domain: SHOP, name: "ZS Test Store" }, plan: { state: "none" }, planUrl: null, link: { state: "none" } }]);
    const wantUrl = `https://admin.shopify.com/store/${SHOP.replace(".myshopify.com", "")}/charges/zs-business-connections/pricing_plans`;
    const older: ShopifyPort = { ...createLocalShopifyPort(native),
      open: async () => ({ outcome: "ok", shop: { domain: SHOP, name: "ZS Test Store" }, link: { state: "none" } }) };
    const oldBody = await embJ("open", undefined, build(older, "zs-business-connections"));
    const newer = { outcome: "ok", shop: { domain: SHOP, name: "x" }, plan: { state: "none" }, link: { state: "none" }, future: { a: 1 } };
    expect([(await embJ("open", undefined, build(createLocalShopifyPort(native), "zs-business-connections"))).planUrl,
      oldBody.planUrl, "plan" in oldBody, "future" in (shopifyOpenResponseSchema.safeParse(newer).data ?? {}),
      shopifyOpenResponseSchema.safeParse({ ...newer, plan: { state: "active", name: "Solo", extra: 1 } }).success,
      shopifyOpenResponseSchema.safeParse({ ...newer, link: { state: "none", extra: 1 } }).success])
      .toEqual([wantUrl, wantUrl, false, false, false, false]);
    expect([await embJ("orders"), await embJ("sign-in")]).toEqual([{ outcome: "not_linked" }, { outcome: "not_available" }]);
    expect(await embJ("create-hub")).toMatchObject({ outcome: "created", ownerEmail: OWNER_EMAIL });
    expect([hubKeys, await embJ("open"), await embJ("create-hub"),
      (await q("SELECT billing_provider FROM tenant_plans WHERE shopify_shop_id=$1", [SHOP_GID])).rows[0].billing_provider]).toEqual([
      ["shopify-9001"], oc({ link: oc({ state: "linked", connection: "active" }) }), { outcome: "already_linked" }, "shopify"]);

    fake.orders = [{ id: 1, name: "#1", created_at: new Date(nativeClock.now().getTime() - 86_400_000).toISOString() }];
    const ord = await emb(on, "orders", tok());
    const ordBody = await json(ord);
    expect([ord.status, ord.headers.get("cache-control"), ord.headers.get("set-cookie"), /customer|email/i.test(JSON.stringify(ordBody))])
      .toEqual([200, "no-store", null, false]);
    expect(ordBody).toMatchObject({ outcome: "ok", summary: { count: 1, total: { amount: "30.00", currency: "USD" } } });
    charged = [];
    await emb(on, "open", tok());
    await emb(on, "orders", tok());
    const busyApp = build({ ...createLocalShopifyPort(native), orders: async () => ({ outcome: "busy" }) });
    expect([charged[1], await embJ("orders", undefined, busyApp), await embJ("sign-in")]).toEqual([
      charged[0], { outcome: "busy" }, { outcome: "ok", url: sm(/^https:\/\/hub\.example\.test\/sign-in/) }]);
    expect(charged[1]).toEqual([{ key: sm(/^shopify-embedded:.+/), rule: { limit: 240, windowMs: 600_000 } }]);
    fake.accountOwner = false;
    expect([await embJ("sign-in"), await embJ("redeem-claim", { code: "short" }), await embJ("redeem-claim", {})])
      .toEqual([{ outcome: "not_owner" }, { outcome: "invalid_code" }, { outcome: "invalid_code" }]);
  });

  it("rates browsers by signed address note (else host), enforces 429 and non-leaking 503", async () => {
    const secret = "v".repeat(32);
    const behind = build(createLocalShopifyPort(native), undefined,
      { clientIp: { header: "x-vercel-forwarded-for" }, embeddedAddressSecret: secret });
    const sign = (ip: string, t: string, k = secret) =>
      createHmac("sha256", k).update(shopifyEmbeddedAddressMessage(ip, t)).digest("base64url");
    expect(sign("203.0.113.5", "aaaa.bbbb.cccc")).toBe("pyAmXzMBfL5iUyDdYwm13m7UwxccPS8MFUPMJX5Q1Y0");
    const keyOf = async (app: App, t: string, hdrs: Record<string, string>) => {
      charged = [];
      await app.request(`${ORIGIN}/public/v1/shopify/embedded/orders`, { method: "POST", body: "{}",
        headers: { "content-type": "application/json", authorization: `Bearer ${t}`, "x-vercel-forwarded-for": "10.0.0.9", ...hdrs } });
      return charged[0]?.[0]?.key;
    };
    const [t1, t2] = [tok(), tok()];
    const note = (ip: string, t: string, k?: string) => ({ [ADDR_HDR]: ip, [SIG_HDR]: sign(ip, t, k) });
    expect([await keyOf(behind, t1, note("203.0.113.5", t1)), await keyOf(behind, t2, note("198.51.100.7", t2)),
      await keyOf(behind, t1, note("2001:db8:1:2:3:4:5:6", t1))])
      .toEqual(["shopify-embedded:203.0.113.5", "shopify-embedded:198.51.100.7", "shopify-embedded:2001:db8:1:2::/64"]);
    for (const hdrs of [note("203.0.113.5", t2), note("203.0.113.5", t1, "w".repeat(32)), { [ADDR_HDR]: "203.0.113.5" },
      note("not-an-ip", t1), {}]) expect(await keyOf(behind, t1, hdrs)).toBe("shopify-embedded:10.0.0.9");
    expect(await keyOf(build(createLocalShopifyPort(native), undefined, { clientIp: { header: "x-vercel-forwarded-for" } }),
      t1, note("203.0.113.5", t1))).toBe("shopify-embedded:10.0.0.9");
    for (const op of ["open", "orders"]) {
      const seen = fake.calls.length;
      limiterRefuses = true;
      const lim = await emb(on, op, tok());
      limiterRefuses = false;
      const down = await emb(build(deadPort()), op, tok());
      const dJson = JSON.stringify(await down.json());
      expect([lim.status, lim.headers.get("retry-after"), fake.calls.length, down.status, dJson.includes("down")])
        .toEqual([429, "31", seen, 503, false]);
    }
  });

  it("runs claim lifecycle, two-tenant denial, cancel conflict, and 5-attempt lockout", async () => {
    const h = getH();
    const start = async (t = h.a.token) => {
      const res = await claimsApi("POST", "", t, {});
      return { res, code: String(res.body.code ?? ""), id: String(res.body.claimId ?? "") };
    };
    expect([(await start(staffA.token)).res.status, (await claimsApi("GET", "/current", staffA.token)).status,
      (await claimsApi("POST", "", undefined, {})).status, (await claimsApi("POST", "/not-a-uuid/confirm", h.a.token, {})).status])
      .toEqual([403, 403, 401, 404]);
    await emb(on, "open", tok());
    const { res, code, id } = await start();
    const st = await claimsApi("GET", "/current", h.a.token);
    expect([res.status, res.headers.get("cache-control"), /^[A-Z2-9]{10}$/.test(code), JSON.stringify(st.body).includes(code), st.body])
      .toEqual([201, "no-store", true, false, oc({ claim: oc({ id, status: "open" }) })]);
    expect(await embJ("redeem-claim", { code: code.toLowerCase() })).toMatchObject({ outcome: "redeemed" });
    expect((await claimsApi("GET", "/current", h.a.token)).body).toMatchObject({ claim: { status: "redeemed", shop: { domain: SHOP } } });
    const asB = await signedInMember(h.database, h.fixture, h.b.tenantId, "owner");
    expect([(await claimsApi("POST", `/${id}/confirm`, asB.token, {})).status, (await claimsApi("DELETE", `/${id}`, asB.token)).status,
      (await claimsApi("GET", "/current", asB.token)).body, (await q("SELECT 1 FROM connections")).rowCount])
      .toEqual([404, 404, { claim: null }, 0]);
    expect([(await claimsApi("POST", `/${id}/confirm`, h.a.token, {})).status,
      (await call(on, "GET", "/v1/connections", { token: h.a.token })).body.items,
      (await q("SELECT billing_provider FROM tenant_plans WHERE tenant_id=$1", [h.a.tenantId])).rows[0].billing_provider])
      .toEqual([200, [oc({ toolkit: "shopify", tier: "native", status: "active" })], "shopify"]);
    for (const t of ["connections", "shopify_claims"]) await q(`DELETE FROM ${t}`);
    const c2 = await start();
    await embJ("redeem-claim", { code: c2.code });
    expect([(await claimsApi("DELETE", `/${c2.id}`, h.a.token)).status,
      (await claimsApi("POST", `/${c2.id}/confirm`, h.a.token, {})).status,
      (await claimsApi("DELETE", `/${c2.id}`, h.a.token)).status]).toEqual([200, 409, 404]);
    await start();
    for (let i = 0; i < 5; i += 1) expect(await embJ("redeem-claim", { code: "ABCDEFGH23" })).toEqual({ outcome: "invalid_code" });
    expect(await embJ("redeem-claim", { code: "ABCDEFGH23" })).toMatchObject({ outcome: "locked" });
  });

  it("verifies /internal/shopify/* signatures/nonces/schemas and /webhooks/shopify hmac/uninstall/413/500", async () => {
    const [h, nonces] = [getH(), new Set<string>()];
    const make = (enabled: boolean) => connectionsInternalRoutes({
      worker: { takeNonce: async (j: string) => !nonces.has(j) && (nonces.add(j), true) } as never,
      native: enabled ? native : null, env: "preview", secrets: { current: INTERNAL }, clock: nativeClock,
    });
    const send = (a: ReturnType<typeof make>, path: string, body: unknown, opts: { sign?: boolean; secret?: string } = {}) => {
      const text = JSON.stringify(body);
      const headers: Record<string, string> = { "content-type": "application/json", ...(opts.sign === false ? {} :
        signConnectorRequest({ secret: opts.secret ?? INTERNAL, env: "preview", host: HOST, path, body: text, now: nativeClock.now() })) };
      return a.request(`https://${HOST}${path}`, { method: "POST", headers, body: text });
    };
    const [a, body] = [make(true), { idToken: tok() }];
    expect([(await send(a, "/internal/shopify/open", body, { sign: false })).status,
      (await send(a, "/internal/shopify/open", body, { secret: "x".repeat(40) })).status, fake.calls.length]).toEqual([401, 401, 0]);
    const text = JSON.stringify(body);
    const hdrs: Record<string, string> = { "content-type": "application/json", ...signConnectorRequest({
      secret: INTERNAL, env: "preview", host: HOST, path: "/internal/shopify/open", body: text,
      now: nativeClock.now(), jti: randomBytes(16).toString("base64url") }) };
    const [once, twice] = [await a.request(`https://${HOST}/internal/shopify/open`, { method: "POST", headers: hdrs, body: text }),
      await a.request(`https://${HOST}/internal/shopify/open`, { method: "POST", headers: hdrs, body: text })];
    const out = JSON.stringify(await once.json());
    expect([once.status, twice.status, once.headers.get("cache-control"), Boolean(hdrs[CONNECTOR_SIGNATURE_HEADERS.signature]),
      out.includes(SHOP), [...fake.currentAccess].some((s) => out.includes(s))]).toEqual([200, 401, "no-store", true, true, false]);
    expect([(await a.request(`https://${HOST}/internal/shopify/sign_in`, { method: "POST", headers: hdrs, body: text })).status,
      (await send(a, "/internal/shopify/export", {})).status, (await send(make(false), "/internal/shopify/open", body)).status])
      .toEqual([401, 404, 404]);
    for (const [p, b] of [["/internal/shopify/open", { idToken: "x" }], ["/internal/shopify/open", { ...body, extra: 1 }],
      ["/internal/shopify/orders", { ...body, extra: 1 }], ["/internal/shopify/claim_start", { tenantId: "no", memberId: "no" }],
      ["/internal/shopify/order_lookup", { tenantId: h.a.tenantId, orderNumber: "1 OR 2", replyEmail: "ada@example.com" }],
      ["/internal/shopify/order_lookup", { tenantId: h.a.tenantId, orderNumber: "1001", replyEmail: "ada@example.com", verified: true }]] as const)
      expect((await send(a, p, b)).status, p).toBe(400);
    // This worker has order replies off (the default), so the lookup answers before it reads anything.
    const lookup = { tenantId: h.a.tenantId, orderNumber: "#1001", replyEmail: "ada@example.com" }, before = fake.calls.length;
    expect([await json(await send(a, "/internal/shopify/order_lookup", lookup)), fake.calls.length,
      (await send(a, "/internal/shopify/order_lookup", lookup, { sign: false })).status,
      (await send(make(false), "/internal/shopify/order_lookup", lookup)).status]).toEqual([{ outcome: "off" }, before, 401, 404]);
    expect([await json(await send(a, "/internal/shopify/orders", body)),
      await json(await send(a, "/internal/shopify/claim_start", { tenantId: h.a.tenantId, memberId: h.a.memberId }))])
      .toEqual([{ outcome: "not_linked" }, oc({ outcome: "started" })]);

    const hook = (b: string, headers: Record<string, string>) =>
      shopifyWebhookRoutes({ native }).request(`https://${HOST}/webhooks/shopify`, { method: "POST", headers, body: b });
    const signed = (b: string, topic: string) => ({ "x-shopify-hmac-sha256": signWebhook(b), "x-shopify-topic": topic,
      "x-shopify-shop-domain": SHOP, "x-shopify-webhook-id": randomUUID() });
    const reqBody = JSON.stringify({ shop_id: 9001, shop_domain: SHOP, customer: { id: 1 }, orders_requested: [] });
    expect([(await hook(reqBody, signed(reqBody, "customers/data_request"))).status,
      (await hook(reqBody, { ...signed(reqBody, "customers/data_request"), "x-shopify-hmac-sha256": "AAAA" })).status,
      (await hook(reqBody, { "x-shopify-topic": "customers/redact" })).status]).toEqual([200, 401, 401]);
    await emb(on, "create-hub", tok());
    const un = JSON.stringify({ id: 9001, myshopify_domain: SHOP });
    fake.uninstalled = true;
    const uRes = await hook(un, signed(un, "app/uninstalled"));
    const big = "x".repeat(256 * 1024 + 1);
    const [offHook, errors] = [shopifyWebhookRoutes({ native: null }), [] as unknown[]];
    const r500 = await shopifyWebhookRoutes({ native: { webhook: async () => { throw new Error("secret detail"); } },
      onError: (e) => errors.push(e) }).request(`https://${HOST}/webhooks/shopify`, { method: "POST", body: "{}" });
    expect([uRes.status, await uRes.text(), (await q("SELECT status FROM shopify_installs")).rows[0].status,
      (await hook(big, { "content-length": String(big.length), ...signed(big, "customers/redact") })).status,
      (await offHook.request(`https://${HOST}/webhooks/shopify`, { method: "POST", body: "{}" })).status,
      (await offHook.request(`https://${HOST}/webhooks/shopify`, { method: "GET" })).status, r500.status, await r500.text(), errors.length])
      .toEqual([200, "", "uninstalled", 413, 404, 404, 500, "", 1]);
  });
});
