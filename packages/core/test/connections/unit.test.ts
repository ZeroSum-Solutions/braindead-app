// Connections unit tests (C-3, C-5, C-6, C-8, C-9, C-10, C-13, C-14, C-17, A-8): no database.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { CONNECTION_RESULT_MAX_BYTES, connectionToolkit } from "@zs/contracts";
import { COMPOSIO_CATALOG, COMPOSIO_STATUSES, ComposioError, MAX_CONNECT_GRANT_LENGTH, OVERRIDE_KEYS, attemptBrowserMatches,
  browserBindingFor, buildExecuteEnvelope, callbackCharges, callbackStatusCharges, catalogTool, catalogToolkit, checkComposioCatalog,
  classifyExecuteFailure, completeDecision, connectCharges, connectGrantId, connectIdempotencyKey, createComposioClient, liveDecision,
  normalizeStatus, runCharges, signConnectAttempt, signConnectGrant, signConnectorRequest, trimToSize, verifyConnectAttempt,
  verifyConnectGrant, verifyConnectorRequest, } from "../../src/index.js";
import { FakeComposio, fakeOrder } from "./fake-composio.js";

const SECRET = `conn-internal-${"a".repeat(32)}`; const PREV = `conn-internal-${"b".repeat(32)}`;
const STATE = `conn-state-${"c".repeat(32)}`; const NOW = new Date("2026-11-06T12:00:00.000Z");
const HOST = "worker.example.test"; const PATH = "/internal/connections/run"; const BODY = JSON.stringify({ tenantId: "t" });
const DAY = 86_400_000;
const signed = (extra: Partial<Parameters<typeof signConnectorRequest>[0]> = {}) =>
  signConnectorRequest({ secret: SECRET, env: "preview", host: HOST, path: PATH, body: BODY, now: NOW, ...extra });
const verify = (over: Partial<Omit<Parameters<typeof verifyConnectorRequest>[0], "headers">> & { headers: Record<string, string> }) => {
  const { headers, ...rest } = over;
  return verifyConnectorRequest({ secrets: { current: SECRET }, env: "preview", host: HOST, method: "POST", path: PATH,
    body: BODY, now: NOW, headers: { get: (n) => headers[n.toLowerCase()] ?? null }, takeNonce: async () => true, ...rest });
};
const attF = () => ({ tenantId: randomUUID(), actorId: randomUUID(), toolkit: "shopify", attemptId: randomUUID(),
  connectionId: randomUUID(), composioAccountId: "ca_1", authConfigId: "ac_shopify", browserHash: "h".repeat(43),
  expiresAt: NOW.getTime() + 600_000 });
const grF = () => ({ ...attF(), browserHash: "b".repeat(43), accountDomain: "testshop.myshopify.com",
  externalAccountId: "8812345", accountLabel: "Test Shop" });
const mkC = (fake: FakeComposio, extra: { timeoutMs?: number; maxBodyBytes?: number; apiKey?: string } = {}) =>
  createComposioClient({ apiKey: extra.apiKey ?? "test-key", baseUrl: "https://composio.test/api/v3.1", fetch: fake.fetch, ...extra });

describe("internal request signature (C-3, C-15)", () => {
  it("accepts fresh once, rejects replay, rotates, spends no nonce on forged tag", async () => {
    const seen = new Set<string>(); const takeNonce = async (j: string) => !seen.has(j) && Boolean(seen.add(j)); const h = signed();
    expect([await verify({ headers: h, takeNonce }), await verify({ headers: h, takeNonce }),
      await verify({ headers: signed({ secret: PREV }), secrets: { current: SECRET, previous: PREV } })])
      .toEqual([{ ok: true }, { ok: false, reason: "replayed" }, { ok: true }]);
    let taken = 0; await verify({ headers: signed({ secret: PREV }), takeNonce: async () => Boolean(++taken) });
    expect(taken).toBe(0);
  });

  it.each([["unsigned", {}, undefined, "unsigned"], ["stale past", signed({ now: new Date(NOW.getTime() - 61_000) }), undefined, "stale"],
    ["stale future", signed({ now: new Date(NOW.getTime() + 61_000) }), undefined, "stale"],
    ["wrong env", signed({ env: "production" }), undefined, "wrong_env"],
    ["wrong host", signed({ host: "other.example.test" }), undefined, "bad_signature"],
    ["wrong path", signed({ path: "/internal/connections/link" }), undefined, "bad_signature"],
    ["wrong body", signed({ body: "{}" }), undefined, "bad_signature"],
    ["wrong method", signed({ method: "GET" }), undefined, "bad_signature"],
    ["wrong secret", signed({ secret: PREV }), undefined, "bad_signature"],
    ["malformed tag", { ...signed(), "x-zs-conn-signature": `${signed()["x-zs-conn-signature"]}A` }, undefined, "unsigned"],
    ["missing host", signed(), null, "unsigned"]] as const)("refuses %s", async (_n, headers, host, reason) => {
      expect(await verify({ headers, host: host === null ? undefined : HOST })).toEqual({ ok: false, reason });
    });
});

describe("tokens, rate limits, status map (C-4, C-5, C-8, C-12, C-14)", () => {
  it("validates attempt/grant tokens, browser/label/size, rate-limit charges, and status map", () => {
    const att = attF(); const tok = signConnectAttempt(STATE, att); const gr = grF();
    const one = signConnectGrant(STATE, gr)!; const two = signConnectGrant(STATE, grF())!;
    const [h, b, tag] = tok.split(".") as [string, string, string];
    const flip = `${h}.${b}.${tag.slice(0, 42)}${tag.endsWith("A") ? "B" : "A"}`;
    expect([tok.startsWith("zca1."), verifyConnectAttempt({ current: STATE }, tok, NOW),
      verifyConnectAttempt({ current: STATE }, tok, new Date(att.expiresAt)),
      verifyConnectAttempt({ current: PREV, previous: STATE }, tok, NOW), verifyConnectAttempt({ current: PREV }, tok, NOW),
      verifyConnectGrant({ current: STATE }, tok, NOW)]).toEqual([true, att, null, att, null, null]);
    for (const bad of [one, `${tok}x`, flip, undefined]) expect(verifyConnectAttempt({ current: STATE }, bad, NOW)).toBeNull();
    const key = "k".repeat(43); const bh = browserBindingFor(key); const fits = "\u{1F600}".repeat(120);
    const max = signConnectGrant(STATE, { ...gr, accountLabel: "x".repeat(120), externalAccountId: "1".repeat(64),
      composioAccountId: "c".repeat(128) })!;
    expect([attemptBrowserMatches({ browserHash: bh }, key), attemptBrowserMatches({ browserHash: bh }, "j".repeat(43)),
      attemptBrowserMatches({ browserHash: bh }, undefined), connectIdempotencyKey("ABC"), connectGrantId(one),
      connectGrantId(one) === connectGrantId(two), verifyConnectGrant({ current: STATE }, one, NOW),
      verifyConnectGrant({ current: STATE }, signConnectGrant(STATE, { ...gr, browserHash: "short" })!, NOW),
      verifyConnectGrant({ current: STATE }, signConnectGrant(STATE, { ...gr, accountLabel: fits })!, NOW)?.accountLabel,
      verifyConnectGrant({ current: STATE }, signConnectGrant(STATE, { ...gr, accountLabel: `${fits}x` })!, NOW),
      verifyConnectGrant({ current: STATE }, signConnectGrant(STATE, { ...gr, accountLabel: "  two  spaces " })!, NOW),
      max.length <= MAX_CONNECT_GRANT_LENGTH]).toEqual([true, false, false, "connect:abc",
      expect.stringMatching(/^[A-Za-z0-9_-]{43}$/), false, gr, null, fits, null, null, true]);

    const t = randomUUID(); const a = randomUUID();
    expect([connectCharges(t), callbackCharges(t)[0], callbackStatusCharges(t, a).map((c) => [c.key, c.rule.limit]),
      runCharges(t).map((c) => [c.key, c.rule.limit, c.rule.windowMs])]).toEqual([
      [{ key: `conn-connect:${t}`, rule: { limit: 10, windowMs: 3_600_000 } }],
      { key: `conn-callback:${t}`, rule: { limit: 30, windowMs: 3_600_000 } },
      [[`conn-status:${t}`, 120], [`conn-status-attempt:${a}`, 5], [`conn-minute:${t}`, 60], [`conn-day:${t}`, 2000]],
      [[`conn-minute:${t}`, 60, 60_000], [`conn-day:${t}`, 2000, DAY]],]);
    for (const s of COMPOSIO_STATUSES) { expect([completeDecision(s), liveDecision(s)]).toEqual([
        s === "ACTIVE" ? "go" : s === "INITIATED" || s === "INITIALIZING" ? "pending" : "refuse",
        s === "ACTIVE" ? "active" : "reauthorize",]);
    }
    expect(normalizeStatus("active")).toBe("ACTIVE");
    for (const odd of ["PAUSED", "", undefined, 7, null]) {
      expect([normalizeStatus(odd), completeDecision(normalizeStatus(odd)), liveDecision(normalizeStatus(odd))])
        .toEqual(["UNKNOWN", "refuse", "reauthorize"]);
    } });
});

describe("Composio client (C-2, C-3, C-10, C-13, C-14, B-7)", () => {
  it("builds 4-key envelope, checks allowlist/size/timeout/abort/redirect/proxy/link accountId", async () => {
    const e = buildExecuteEnvelope({ slug: "S", version: "v1", userId: "zsb:preview:t", connectedAccountId: "ca_1", arguments: { a: 1 } });
    expect(Object.keys(e).sort()).toEqual(["arguments", "connected_account_id", "user_id", "version"]);
    for (const k of ["custom_auth_params", "custom_connection_data", "text", "instant_account"]) expect(OVERRIDE_KEYS.has(k)).toBe(true);
    for (const k of OVERRIDE_KEYS) expect(() => buildExecuteEnvelope({
      slug: "S", version: "v1", userId: "u", connectedAccountId: "c", arguments: { [k]: "x" } })).toThrow();
    expect(() => buildExecuteEnvelope({ slug: "S", version: "", userId: "u", connectedAccountId: "c", arguments: {} })).toThrow();
    const fake = new FakeComposio(); fake.seed({ id: "ca_9", userId: "zsb:preview:t" }); fake.seed({ id: "ca_1", userId: "u" });
    const client = mkC(fake); const acc = await client.getAccount("ca_9");
    expect([acc, /masked|access_token|leak/.test(JSON.stringify(acc)), fake.calls.every((c) => c.apiKey === "test-key"),
      await client.getAccount("missing")]).toEqual([
      { id: "ca_9", status: "ACTIVE", userId: "zsb:preview:t", toolkit: "shopify", authConfigId: "ac_shopify" }, false, true, null,]);
    fake.override(/tools\/execute/, { status: 200, json: { nonsense: true } });
    await expect(client.execute({ slug: "SHOPIFY_QUERY_SHOP", version: "v", userId: "u", connectedAccountId: "ca_1", arguments: {} }))
      .rejects.toMatchObject({ kind: "unavailable", detail: "malformed" });
    fake.clearOverrides(); fake.override(/GET \/connected_accounts\/ca_1/, { bytes: 2 * 1024 * 1024 });
    await expect(client.getAccount("ca_1")).rejects.toMatchObject({ kind: "unavailable", detail: "too_large" });
    fake.clearOverrides(); fake.override(/GET \/connected_accounts\/ca_1/, { hang: true }); const started = Date.now();
    await expect(mkC(fake, { timeoutMs: 50 }).getAccount("ca_1")).rejects.toMatchObject({ kind: "unavailable", detail: "timeout" });
    expect(Date.now() - started).toBeLessThan(1000);
    const ac = new AbortController(); const pending = client.getAccount("ca_1", ac.signal); ac.abort();
    await expect(pending).rejects.toMatchObject({ kind: "unavailable" });
    let redirect: string | undefined;
    await createComposioClient({ apiKey: "k", fetch: async (_u, i) => { redirect = i?.redirect; return new Response("{}"); } })
      .getAccount("ca_1").catch(() => undefined);
    fake.clearOverrides();
    expect([redirect, await client.proxy({ connectedAccountId: "ca_1", userId: "u",
      request: catalogToolkit("shopify")!.uninstall.request })]).toMatchObject(["error", { status: 200 }]);
    expect(fake.callsTo(/tools\/execute\/proxy$/)[0]!.body).toEqual({ connected_account_id: "ca_1", user_id: "u", method: "POST",
      endpoint: "/graphql.json", body: { query: "mutation { appUninstall { app { id } userErrors { field message } } }" } });
    for (const endpoint of ["https://evil.test/x", "//evil.test/x", "graphql.json", "/a://b", "/\\evil.test", "/admin/../x"]) {
      await expect(client.proxy({ connectedAccountId: "ca_1", userId: "u", request: { method: "POST", endpoint } })).rejects.toThrow(/rel/);
    }
    expect(fake.callsTo(/tools\/execute\/proxy$/)).toHaveLength(1);
    fake.override(/connected_accounts\/link/, { status: 201, json: { connected_account_id: "ca_orphan", redirect_url: "http://bad" } });
    expect(await client.link({ authConfigId: "ac", userId: "u", callbackUrl: "https://x.test/cb" }).catch((e) => e))
      .toMatchObject({ kind: "unavailable", detail: "malformed", accountId: "ca_orphan" });
  });

  it.each([[{ successful: false, error: "Token has expired; please reauthorize" }, "unavailable"],
    [{ successful: false, error: "Forbidden product title", data: { status_code: 401 } }, "auth"],
    [{ successful: false, error: { status_code: 429, message: "slow down" } }, "rate_limited"],
    [{ successful: false, error: "protected customer data", data: { status_code: 403 } }, "forbidden"],
    [{ successful: false, error: { message: "boom" } }, "unavailable"], [{ successful: true, error: null }, "unavailable"]] as const)(
    "maps 200 execute failure %j to %s", async (json, reason) => {
      const fake = new FakeComposio(); fake.seed({ id: "ca_1", userId: "u" }); fake.override(/tools\/execute/, { status: 200, json });
      expect(await mkC(fake).execute({ slug: "SHOPIFY_QUERY_SHOP", version: "v", userId: "u", connectedAccountId: "ca_1", arguments: {} }))
        .toEqual({ kind: "failed", reason });
    });

  it.each([[429, "rate_limited"], [402, "rate_limited"], [401, "key_refused"], [403, "key_refused"], [410, "key_refused"],
    [404, "not_found"], [400, "bad_request"], [500, "unavailable"], [503, "unavailable"]] as const)(
    "maps HTTP %i on proxy to %s without provider words", async (status, kind) => {
      const fake = new FakeComposio(); fake.override(/tools\/execute\/proxy$/, { status, json: { error: { message: "provider words" } } });
      const err = await mkC(fake).proxy({ connectedAccountId: "ca_x", userId: "u",
        request: catalogToolkit("shopify")!.uninstall.request }).catch((e: unknown) => e);
      expect([err instanceof ComposioError, (err as ComposioError).kind, (err as Error).message.includes("provider words")])
        .toEqual([true, kind, false]);
    });

  it.each([[{ error: "Invalid access token" }, "unavailable"], [{ error: { message: "HTTP 429 Too Many Requests" } }, "unavailable"],
    [{ error: "x", data: { status_code: 403 } }, "forbidden"], [{ error: { status: 403 } }, "forbidden"],
    [{ error: { status_code: 403 }, data: { status_code: 401 } }, "auth"],
    [{ error: { status_code: 403 }, data: { status_code: 429 } }, "rate_limited"],
    [{ error: "403 Forbidden" }, "unavailable"], [{ error: { statusCode: 401 } }, "auth"],
    [{ data: { http_status: 429 } }, "rate_limited"], [{ data: { status_code: "401" } }, "unavailable"],
    [{ data: { status_code: 500 } }, "unavailable"], [{}, "unavailable"]] as const)(
    "classifyExecuteFailure(%j) -> %s", (p, exp) => { expect(classifyExecuteFailure(p)).toBe(exp); });
});

describe("catalog, projection, and owner-run catalog check (C-6, C-9, C-10, C-13, C-14, C-17, A-8)", () => {
  const list = catalogTool("shopify", "shopify_list_orders")!; const get = catalogTool("shopify", "shopify_get_order")!;
  const okU = { status: 200, data: { data: { appUninstall: { app: { id: "gid://shopify/App/1" }, userErrors: [] } } } };

  it("checks catalog metadata, uninstall confirms, projections, caps, trim, and owner catalog check", async () => {
    const tk = catalogToolkit("shopify")!;
    expect([connectionToolkit("shopify")!.providerScopes, tk.uninstall.request.method, tk.uninstall.request.endpoint,
      tk.identity.version !== "", tk.tools.map((t) => t.name), tk.tools.every((t) => t.version !== ""),
      catalogTool("shopify", "SHOPIFY_GET_ORDER"), catalogTool("other", "shopify_list_orders")]).toEqual([
      ["read_orders"], "POST", "/graphql.json", true, ["shopify_list_orders", "shopify_get_order"], true, undefined, undefined,]);
    for (const [resp, ok] of [[okU, true], [{ ...okU, status: 401 }, false],
      [{ status: 200, data: { errors: [{ message: "x" }], data: okU.data.data } }, false],
      [{ status: 200, data: { data: { appUninstall: { app: null, userErrors: [{ field: null, message: "x" }] } } } }, false],
      [{ status: 200, data: { data: { appUninstall: { app: { id: "1" } } } } }, false],
      [{ status: 200, data: { data: { appUninstall: null } } }, false],
      [{ status: 200, data: { data: { appUninstall: { app: null, userErrors: [] } } } }, false],
      [{ status: 200, data: "ok" }, false], [{ status: 200, data: undefined }, false]] as [unknown, boolean][]) {
      expect(tk.uninstall.confirms(resp as Parameters<typeof tk.uninstall.confirms>[0])).toBe(ok);
    }
    for (const inp of [{}, { createdAfter: "2026-10-01T00:00:00.000Z" }, { createdBefore: "2026-10-01T00:00:00.000Z" },
      { createdAfter: "2026-08-01T00:00:00.000Z", createdBefore: "2026-10-31T00:00:00.000Z" },
      { createdAfter: "2020-01-01T00:00:00.000Z" }]) {
      const a = list.toArguments(list.input.parse(inp), NOW) as { created_at_min: string; created_at_max: string; limit: number };
      const span = Date.parse(a.created_at_max) - Date.parse(a.created_at_min);
      expect([span > 0 && span <= 92 * DAY, a.limit <= 50]).toEqual([true, true]);
    }
    const proj = list.project({ orders: [fakeOrder(1001)] }) as { orders: Record<string, unknown>[] };
    expect([get.toArguments({ orderId: "42" }, NOW),
      /sku|vendor|should-not-leak|secret|phone|default_address|note_attributes/.test(JSON.stringify(proj)),
      list.project({ orders: "no" }), list.project({ orders: [{ name: "#1" }] }), get.project({ order: fakeOrder(5) }), get.project(null),
      proj.orders[0], get.project(fakeOrder(5))]).toMatchObject([
      { order_id: "42" }, false, undefined, { orders: [] }, undefined, undefined,
      { id: "1001", name: "#1001", financialStatus: "paid", currency: "USD", totalPrice: "59.00",
        lineItems: [{ title: "Mug", quantity: 2, price: "27.00" }],
        customer: { id: "207119551", name: "Ada Lovelace", email: "ada@example.com" } }, { order: { id: "5" } },]);
    const shop = (gid: string) => ({ shop: { id: gid, name: "Test Shop", myshopifyDomain: "TestShop.myshopify.com", email: "x@ex.com" } });
    expect([tk.identity.arguments, tk.identity.project(shop("gid://shopify/Shop/8812345")),
      tk.identity.project({ shop: { id: "gid://shopify/Shop/1", name: "x", myshopify_domain: "x.myshopify.com" } }),
      tk.identity.project(shop("gid://shopify/Shop/1").shop)]).toEqual([
      { fields: "id name myshopifyDomain" },
      { externalAccountId: "8812345", name: "Test Shop", domain: "testshop.myshopify.com" }, undefined, undefined,]);
    for (const bad of ["8812345", "gid://shopify/Order/8812345", "gid://shopify/Shop/", "gid://shopify/Shop/12a"]) {
      expect(tk.identity.project(shop(bad))).toBeUndefined();
    }
    const capped = list.project({ orders: Array.from({ length: 60 }, (_, i) => fakeOrder(2000 + i)) }) as { orders: { id: string }[] };
    const mixed = list.project({ orders: [fakeOrder(1), { name: "no id" }, fakeOrder(3)] }) as { orders: { id: string }[] };
    const many = { ...fakeOrder(7),
      line_items: [...Array.from({ length: 300 }, () => ({ title: "Mug", quantity: 1, price: "1.00" })), { title: 5 }] };
    const bad = { ...fakeOrder(8), line_items: [{ title: 5 }, { title: "Cup", quantity: 1, price: "2.00" }] };
    const items = Array.from({ length: 200 }, (_, i) => ({ id: String(i), note: "x".repeat(1000) }));
    const tr = trimToSize({ orders: items }, ["orders"], CONNECTION_RESULT_MAX_BYTES)!;
    const kept = (tr.data as { orders: { id: string }[] }).orders;
    expect([capped.orders.length, capped.orders[0]!.id, mixed.orders.map((e) => e.id),
      (list.project({ orders: [many] }) as { orders: { lineItems: unknown[] }[] }).orders[0]!.lineItems.length,
      (list.project({ orders: [bad] }) as { orders: { lineItems: unknown[] }[] }).orders[0]!.lineItems,
      trimToSize({ orders: items.slice(0, 3) }, ["orders"], CONNECTION_RESULT_MAX_BYTES)!.truncated, tr.truncated,
      kept.length > 0 && kept.length < 200 && kept[0]!.id === "0",
      Buffer.byteLength(JSON.stringify(tr.data)) <= CONNECTION_RESULT_MAX_BYTES,
      trimToSize({ blob: "x".repeat(100_000) }, ["orders"], CONNECTION_RESULT_MAX_BYTES)]).toEqual([
      50, "2000", ["1", "3"], 250, [{ title: "Cup", quantity: 1, price: "2.00" }], false, true, true, true, null,]);

    const run = async (setup?: (f: FakeComposio) => void) => {
      const f = new FakeComposio(); setup?.(f); return { f, r: await checkComposioCatalog(mkC(f, { apiKey: "ck_test_secret" })) };
    };
    const probs = (r: { results: readonly { slug: string; problem: string | null }[] }) =>
      Object.fromEntries(r.results.map((x) => [x.slug, x.problem]));
    const ok = await run();
    const cap = await run((f) => f.tools.set("SHOPIFY_GET_ORDER",
      { toolkit: "shopify", versions: ["20270101_00", "20261104_00"], listed: ["20270101_00"] }));
    const miss = await run((f) => {
      f.tools.delete("SHOPIFY_GET_ORDER"); f.tools.set("SHOPIFY_QUERY_SHOP", { toolkit: "gmail", versions: ["20261104_00"] });
      f.tools.set("SHOPIFY_GET_ORDERS_WITH_FILTERS", { toolkit: "shopify", versions: ["20261201_00", "20260101_00"] });
    });
    const ref = await run((f) => f.override(/GET \/tools\//, { status: 401 }));
    const dep = await run((f) => f.tools.set("SHOPIFY_QUERY_SHOP", { toolkit: "shopify", versions: ["20261104_00"], deprecated: true }));
    const old = { toolkit: "shopify", versions: ["20270101_00", "20261104_00"], listed: ["20270101_00"] };
    const at = await run((f) => { f.tools.set("SHOPIFY_QUERY_SHOP", { ...old, atVersion: { "20261104_00": { deprecated: true } } });
      f.tools.set("SHOPIFY_GET_ORDERS_WITH_FILTERS", { ...old, atVersion: { "20261104_00": { toolkit: "gmail" } } });
      f.tools.set("SHOPIFY_GET_ORDER", { ...old, atVersion: { "20261104_00": { slug: "SHOPIFY_OTHER" } } });
    });
    expect([ok.r.ok, ok.r.results.map((x) => x.slug), ok.r.results.every((x) => x.problem === null),
      ok.f.calls.every((c) => c.method === "GET" && c.apiKey === "ck_test_secret"), cap.r.ok,
      cap.f.callsTo(/GET \/tools\/SHOPIFY_GET_ORDER$/).map((c) => c.query.get("toolkit_versions")), miss.r.ok, probs(miss.r),
      miss.f.callsTo(/GET \/tools\/SHOPIFY_GET_ORDERS_WITH_FILTERS/).map((c) => c.query.get("toolkit_versions")),
      ref.r.ok, ref.r.results.every((x) => x.problem === "key_refused"), JSON.stringify([miss.r, ref.r]).includes("ck_test_secret"),
      dep.r.ok, probs(dep.r).SHOPIFY_QUERY_SHOP, probs(at.r)]).toEqual([
      true, COMPOSIO_CATALOG.flatMap((t) => [t.identity.slug, ...t.tools.map((x) => x.slug)]), true, true, true,
      [null, "20261104_00"], false, { SHOPIFY_QUERY_SHOP: "wrong_toolkit", SHOPIFY_GET_ORDERS_WITH_FILTERS: "version_missing",
        SHOPIFY_GET_ORDER: "slug_missing" }, [null, "20261104_00"], false, true, false, false, "deprecated",
      { SHOPIFY_QUERY_SHOP: "deprecated", SHOPIFY_GET_ORDERS_WITH_FILTERS: "wrong_toolkit", SHOPIFY_GET_ORDER: "slug_changed" },]);
    for (const is_deprecated of [undefined, null]) {
      const unk = await run((f) => f.override(/GET \/tools\//, { status: 200, json: { slug: "SHOPIFY_QUERY_SHOP",
        toolkit: { slug: "shopify" }, version: "20261104_00", available_versions: ["20261104_00"], is_deprecated } }));
      expect([unk.r.ok, unk.r.results[0]!.problem]).toEqual([false, "unavailable"]);
    } });
});
