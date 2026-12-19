// Embedded Shopify app (connections.md C-20..C-22, C-29, C-30, S6).
import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SHOPIFY_EMBEDDED_ADDRESS_HEADER as AH, SHOPIFY_EMBEDDED_ADDRESS_SIGNATURE_HEADER as SH,
  shopifyEmbeddedAddressMessage, } from "@zs/contracts";
import nextConfig from "../next.config";
import { GET as embeddedGet } from "../src/app/shopify/app/route";
import { proxyApiRequest } from "../src/lib/server/api-proxy";
import { EMBEDDED_CLIENT_PARAMS, EMBEDDED_CLIENT_SOURCE } from "../src/lib/server/shopify-embedded-client";
import {
  APP_BRIDGE_URL, embeddedPolicy, frameAncestors, renderEmbeddedPage, shopFromQuery, } from "../src/lib/server/shopify-embedded-page";
import { embeddedConfigFrom, proxyEmbedded, type EmbeddedConfig } from "../src/lib/server/shopify-embedded";
import { settle } from "./helpers/streams";

const CID = "a".repeat(32);
const NONCE = "n".repeat(24);
// HMAC-SHA256 under "v" x 32 for 203.0.113.5 & token aaaa.bbbb.cccc (shared with apps/api).
const ADDRESS_VECTOR = "pyAmXzMBfL5iUyDdYwm13m7UwxccPS8MFUPMJX5Q1Y0";
const b64 = (s: string) => Buffer.from(s).toString("base64url");
const TOKEN = [b64('{"alg":"HS256","typ":"JWT"}'), b64('{"dest":"https://halden-rowe.myshopify.com"}'), b64("sig-bytes")].join(".");
const DOM = "halden-rowe.myshopify.com";
const SHOP = { domain: DOM, name: "Halden & Rowe" };
const API = "https://api.example.test";
const HUB = "https://hub.example.test";
const PLAN_URL = "https://admin.shopify.com/store/halden-rowe/charges/zs-business-connections/pricing_plans";
const LINKED = { state: "linked", businessName: "Halden", connection: "active" };
const NONE = { state: "none" };
const WELCOME = `?embedded=1&host=abc&plan=welcome&plan_handle=hub-solo&shop=${DOM}`;
const CREATED = { status: 200, body: { outcome: "created", businessName: SHOP.name, ownerEmail: "owner@example.com" } };
const SIGN_IN = { status: 200, body: { outcome: "ok", url: `${HUB}/sign-in` } };
const E503: Ans = { status: 503, body: {} };
const E401: Ans = { status: 401, body: {} };
const ok = (plan: unknown = { state: "active", name: "Solo" }, planUrl?: string | null, link: unknown = LINKED) => ({ status: 200,
  body: { outcome: "ok", shop: SHOP, ...(plan === null ? {} : { plan }), ...(planUrl === undefined ? {} : { planUrl }), link }, });
const NO_PLAN = ok(NONE, PLAN_URL);
const UNLINKED = ok(NONE, PLAN_URL, NONE);
const BARE = ok(null, undefined, NONE);
const PRO = ok({ state: "active", name: "Pro" }, PLAN_URL);
const order = (name: string, over: Record<string, unknown> = {}) => ({
  name, createdAt: "2026-11-05T14:30:00.000Z", displayFinancialStatus: "partially_refunded",
  displayFulfillmentStatus: "unfulfilled", total: { amount: "30.00", currency: "USD" }, ...over, });
const okOrd = (orders: unknown[], summary: unknown = { count: orders.length, total: { amount: "90.50", currency: "USD" } }) =>
  ({ status: 200, body: { outcome: "ok", orders, summary } });

describe("page, policy, and proxy (C-20..C-22, C-29, C-30)", () => { afterEach(() => vi.unstubAllEnvs());
  const cfg = (f: typeof fetch) => ({ apiUrl: API, trustProxy: false, fetch: f });
  const post = (body: string, headers: Record<string, string> = {}) => new Request(`${HUB}/api/shopify/open`, { method: "POST", body,
    headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}`,
      host: "hub.example.test", "sec-fetch-site": "same-origin", ...headers, }, });
  const okF = () => vi.fn(async () => Response.json({ outcome: "ok" }, { headers: { "retry-after": "12" } }),
  ) as unknown as typeof fetch & ReturnType<typeof vi.fn>;

  it("renders nonce-only App Bridge HTML, legal footer, and CSP frame rules", async () => {
    const html = renderEmbeddedPage({ clientId: CID, nonce: NONCE });
    const head = html.slice(html.indexOf("<head>"), html.indexOf("</head>"));
    const first = head.indexOf("<script");
    expect([head.slice(first, head.indexOf("</script>") + 9), head.indexOf(`<meta name="shopify-api-key" content="${CID}">`) > -1])
      .toEqual([`<script src="${APP_BRIDGE_URL}"></script>`, true]);
    expect(head.indexOf('name="shopify-api-key"')).toBeLessThan(first);
    expect(head).not.toMatch(/\b(async|defer|type="module")\b/);
    expect([html.includes('name="design-source"'), html.match(/<script(?![^>]*src=)[^>]*>/g), html.includes(`<style nonce="${NONCE}">`)])
      .toEqual([true, [`<script nonce="${NONCE}">`], true]);
    expect(() => renderEmbeddedPage({ clientId: "short", nonce: NONCE })).toThrow(/client ID/);
    expect(() => renderEmbeddedPage({ clientId: CID, nonce: 'x"><script>' })).toThrow(/nonce/);
    const foot = ["privacy#shopify", "terms#shopify"].map((p) => `https://zerosumsolutions.com/${p}`);
    for (const u of [...foot, "mailto:support@zerosumsolutions.com"]) expect(html).toContain(`href="${u}"`);
    expect(html.indexOf("</main>")).toBeLessThan(html.indexOf('<footer class="legal">'));
    expect(shopFromQuery("Halden-Rowe.myshopify.com")).toBe(DOM);
    const badShops = [null, "", "evil.example.com", "x.myshopify.com.evil.com", "a b.myshopify.com", `https://${DOM}`, "*.myshopify.com"];
    for (const bad of badShops) { expect(shopFromQuery(bad), String(bad)).toBeNull();
    }
    expect([frameAncestors(DOM), frameAncestors(null)])
      .toEqual([`frame-ancestors https://${DOM} https://admin.shopify.com`, "frame-ancestors 'none'"]);
    const p = embeddedPolicy(DOM, NONCE);
    expect([
      p.includes(`script-src 'nonce-${NONCE}' https://cdn.shopify.com`), p.includes("default-src 'none'"), /unsafe-(inline|eval)/.test(p),
    ]).toEqual([true, true, false]);
    const rules = await nextConfig.headers!();
    const re = new RegExp(`^${rules.find((r) => r.headers.some((h) => h.key === "X-Frame-Options"))!.source}$`);
    const yes = ["/", "/sign-in", "/account/connections", "/api/shopify/open", "/shopify", "/shopify/application", "/shopify/app-two"];
    for (const path of yes) expect(re.test(path), path).toBe(true);
    for (const path of ["/shopify/app", "/shopify/app/", "/shopify/app/extra"]) expect(re.test(path), path).toBe(false);
    const frame = new Set(["content-security-policy", "x-frame-options"]);
    const dup = rules.filter((r) =>
      (r.source.includes("(") ? new RegExp(`^${r.source}$`).test("/shopify/app") : r.source === "/shopify/app")
      && r.headers.some((h) => frame.has(h.key.toLowerCase())), );
    expect(dup).toEqual([]);
  });

  it("proxies bearer/body, signs IP (C-30), aborts, hides 502, enforces claim routes (C-22), serves CSP", async () => {
    expect(embeddedConfigFrom({})).toBeNull();
    const getReq = new Request(`${HUB}/api/shopify/open`, { method: "GET" });
    const badOps = [[post("{}"), "open", null], [post("{}"), "export", cfg(okF())], [getReq, "open", cfg(okF())]] as const;
    for (const [r, op, c] of badOps) expect((await proxyEmbedded(r, op, c)).status).toBe(404);
    const up = okF();
    const res = await proxyEmbedded(
      post('{"code":"ABCDEFGH23"}', { cookie: "session=secret", "x-forwarded-for": "9.9.9.9" }), "redeem-claim", cfg(up), );
    expect([res.status, await res.json(), res.headers.get("cache-control"), res.headers.get("set-cookie"), res.headers.get("retry-after")])
      .toEqual([200, { outcome: "ok" }, "no-store", null, "12"]);
    const [url, init] = up.mock.calls[0]! as unknown as [string, RequestInit];
    const sent = new Headers(init.headers);
    expect([url, sent.get("authorization"), sent.get("cookie"), sent.get("x-forwarded-for")])
      .toEqual([`${API}/public/v1/shopify/embedded/redeem-claim`, `Bearer ${TOKEN}`, null, null]);
    expect(Buffer.from(init.body as Uint8Array).toString()).toBe('{"code":"ABCDEFGH23"}');
    const secret = "s".repeat(40);
    const hdrs = async (xff: string, over: Partial<EmbeddedConfig>) => {
      const f = okF(); await proxyEmbedded(post("{}", { "x-forwarded-for": xff }), "orders", { ...cfg(f), ...over });
      return new Headers((f.mock.calls[0]![1] as RequestInit).headers);
    };
    expect((await hdrs("203.0.113.5", { trustProxy: true })).get("x-forwarded-for")).toBe("203.0.113.5");
    const signed = await hdrs("198.51.100.1, 203.0.113.5", { trustProxy: true, addressSecret: secret });
    const sig = createHmac("sha256", secret).update(shopifyEmbeddedAddressMessage("203.0.113.5", TOKEN)).digest("base64url");
    expect([signed.get(AH), signed.get(SH)]).toEqual(["203.0.113.5", sig]);
    const vec = createHmac("sha256", "v".repeat(32))
      .update(shopifyEmbeddedAddressMessage("203.0.113.5", "aaaa.bbbb.cccc")).digest("base64url");
    expect(vec).toBe(ADDRESS_VECTOR);
    for (const over of [{ trustProxy: false, addressSecret: secret }, { trustProxy: true, addressSecret: null }]) {
      const p = await hdrs("203.0.113.5", over); expect([p.get(AH), p.get(SH)]).toEqual([null, null]);
    }
    expect(embeddedConfigFrom({ ZS_API_URL: API, CONNECTIONS_EMBEDDED_ADDRESS_SECRET: secret })?.addressSecret).toBe(secret);
    expect(embeddedConfigFrom({ ZS_API_URL: API, CONNECTIONS_EMBEDDED_ADDRESS_SECRET: "short" })?.addressSecret).toBeNull();
    let seen: AbortSignal | undefined;
    const hang = (async (_u: unknown, i?: RequestInit) => { seen = i?.signal ?? undefined;
      return new Promise<Response>((_, rej) => i?.signal?.addEventListener("abort", () => rej(new Error("aborted"))));
    }) as unknown as typeof fetch;
    const ac = new AbortController();
    const pend = proxyEmbedded(new Request(post("{}"), { signal: ac.signal }), "orders", cfg(hang));
    for (let i = 0; i < 50 && !seen; i += 1) await new Promise((r) => setTimeout(r, 1));
    expect(seen?.aborted).toBe(false); ac.abort(); expect([(await pend).status, seen?.aborted]).toEqual([502, true]);
    const down = (async () => { throw new Error("connect ECONNREFUSED 10.0.0.1"); }) as unknown as typeof fetch;
    const errRes = await proxyEmbedded(post("{}"), "open", cfg(down));
    expect([errRes.status, JSON.stringify(await errRes.json()).includes("ECONNREFUSED")]).toEqual([502, false]);
    const rej = okF();
    const badReqs = [ ["{}", { authorization: "" }, 401, "1"], ["{}", { authorization: "Bearer not-a-jwt" }, 401, "1"],
      ["{}", { "sec-fetch-site": "cross-site" }, 403, null], ["{}", { origin: "https://evil.example" }, 403, null],
      ["{}", { "content-type": "text/plain" }, 400, null], ["x".repeat(3000), {}, 413, null], ] as const;
    for (const [b, h, s, rt] of badReqs) { const r = await proxyEmbedded(post(b, h), "open", cfg(rej));
      expect(r.status).toBe(s); if (rt) expect(r.headers.get("x-shopify-retry-invalid-session-request")).toBe(rt);
    }
    expect(rej).not.toHaveBeenCalled();
    const setup = { ok: true as const,
      config: { apiUrl: API, supabaseUrl: "https://x.supabase.test", supabaseAnonKey: "k".repeat(30), trustProxy: false }, };
    const id = "11111111-1111-4111-8111-111111111111";
    const hit = (method: string, path: string) => proxyApiRequest(new Request(`${HUB}/api/${path}`, {
      method, headers: { host: "hub.example.test", "content-type": "application/json" }, ...(method === "POST" ? { body: "{}" } : {}),
    }), path.split("/"), setup).then((r) => r.status);
    const allow = [ ["POST", "v1/shopify/claims"], ["GET", "v1/shopify/claims/current"],
      ["POST", `v1/shopify/claims/${id}/confirm`], ["DELETE", `v1/shopify/claims/${id}`], ] as const;
    const deny = [ ["GET", "v1/shopify/claims"], ["POST", "v1/shopify/claims/current"], ["GET", `v1/shopify/claims/${id}`],
      ["POST", "v1/shopify/other"], ["GET", "v1/shopify"], ["POST", `v1/shopify/claims/${id}/cancel`],
      ["DELETE", "v1/shopify/claims/current"], ] as const;
    for (const [m, p] of allow) expect(await hit(m, p)).not.toBe(404);
    for (const [m, p] of deny) expect(await hit(m, p)).toBe(404);
    const get = (q: string) => Promise.resolve(embeddedGet(new Request(`${HUB}/shopify/app${q}`)));
    vi.stubEnv("SHOPIFY_CLIENT_ID", "b".repeat(32));
    const page = await get(`?shop=${DOM}&host=abc`);
    const csp = page.headers.get("content-security-policy")!;
    const nonce = /script-src 'nonce-([A-Za-z0-9_-]{24})' /.exec(csp)?.[1];
    expect([page.status, page.headers.get("x-frame-options"), page.headers.has("set-cookie")]).toEqual([200, null, false]);
    expect(csp).toBe([ "default-src 'none'", `script-src 'nonce-${nonce}' https://cdn.shopify.com`, `style-src 'nonce-${nonce}'`,
      "connect-src 'self' https://*.shopify.com https://*.shopifycloud.com", "img-src 'self' data: https://cdn.shopify.com",
      "font-src 'self'", "base-uri 'none'", "form-action 'none'", "object-src 'none'",
      `frame-ancestors https://${DOM} https://admin.shopify.com`, ].join("; "));
    expect(await page.text()).toContain(`name="shopify-api-key" content="${"b".repeat(32)}"`);
    for (const q of ["", "?shop=evil.example.com", "?shop=x.myshopify.com.evil.com"]) {
      expect((await get(q)).headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    }
    for (const bad of ["", "not-a-client-id"]) {
      vi.stubEnv("SHOPIFY_CLIENT_ID", bad); expect((await get(`?shop=${DOM}`)).status).toBe(404);
    } });
});

class FakeNode { children: FakeNode[] = []; listeners: Record<string, Array<() => void>> = {}; attrs: Record<string, string> = {};
  text = ""; disabled = false; value = ""; focused = false;
  constructor(readonly tag: string) {}
  set textContent(v: string) { this.text = v; this.children = []; }
  get textContent(): string { return this.text + this.children.map((c) => c.textContent).join(" "); }
  setAttribute(k: string, v: string) { this.attrs[k] = v; }
  addEventListener(k: string, fn: () => void) { (this.listeners[k] ??= []).push(fn); }
  appendChild(n: FakeNode) { this.children.push(n); return n; }
  replaceChildren(...ns: FakeNode[]) { this.children = ns; this.text = ""; }
  focus() { this.focused = true; }
  click() { for (const fn of this.listeners.click ?? []) fn(); }
  all(): FakeNode[] { return [this, ...this.children.flatMap((c) => c.all())]; }
  querySelector(sel: string) {
    const fn = (n: FakeNode) => (sel.startsWith(".") ? (n.attrs.class ?? "").split(" ").includes(sel.slice(1)) : n.tag === sel);
    return this.children.flatMap((c) => c.all()).find(fn) ?? null;
  } }

type Ans = { status: number; body: unknown; headers?: Record<string, string>; wait?: Promise<unknown> } | { hang: true };
type Opts = { framed?: boolean; search?: string | undefined; hidden?: boolean;
  gate?: Promise<void>; orders?: Ans[] | undefined; answers: Ans[];
};
const gate = () => { let r!: () => void; return { p: new Promise<void>((res) => { r = res; }), release: () => r() }; };
const txt = (a: FakeNode) => a.all().map((n) => n.text).join(" | ");
const has = (a: FakeNode, ...xs: string[]) => xs.forEach((x) => expect(txt(a)).toContain(x));
const lacks = (a: FakeNode, ...xs: string[]) => xs.forEach((x) => expect(txt(a)).not.toContain(x));
const hasId = (a: FakeNode, id: string) => a.all().some((n) => n.attrs["data-testid"] === id);
const byTag = (a: FakeNode, tag: string) => a.all().find((n) => n.tag === tag)!;
const planHref = (a: FakeNode) => lnk(a, "Choose a plan")!.attrs.href;
const btn = (a: FakeNode, l: string) => a.all().find((n) => n.tag === "button" && n.text === l)!;
const lnk = (a: FakeNode, l: string) => a.all().find((n) => n.tag === "a" && n.text === l);
const cells = (a: FakeNode) => a.all().filter((n) => n.tag === "td" || n.tag === "th").map((n) => n.text);
const urls = (list: { url: string }[]) => list.map((c) => c.url.replace("/api/shopify/", ""));

async function boot(opts: Opts, ...clicks: string[]) { const app = new FakeNode("main");
  const calls: { url: string; init: RequestInit }[] = []; const orderCalls: { url: string; init: RequestInit }[] = [];
  const opened: { href: string | null }[] = []; const timers: { id: number; at: number; ms: number; fn: () => void }[] = [];
  const clock = { ms: 1_000_000 }; let nextId = 0;
  const vis = opts.hidden ? "hidden" : "visible";
  const doc = { getElementById: () => app, createElement: (t: string) => new FakeNode(t), visibilityState: vis };
  const win = { top: opts.framed === false ? undefined : ({} as object), self: undefined as object | undefined,
    location: { reload: vi.fn(), search: opts.search ?? `?shop=${DOM}&host=abc` }, Date: { now: () => clock.ms },
    setTimeout: (fn: () => void, ms: number) => { timers.push({ id: ++nextId, at: clock.ms + ms, ms, fn }); return nextId; },
    clearTimeout: (id: number) => { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1); },
    open: vi.fn(() => { const tab = { opener: {}, location: { href: null as string | null }, close: vi.fn() };
      opened.push(tab.location); return tab;
    }), };
  if (opts.framed === false) win.top = win.self;
  const [q, oq] = [[...opts.answers], [...(opts.orders ?? [])]];
  const f = async (url: string, init: RequestInit) => {
    const isO = url.endsWith("/orders"); (isO ? orderCalls : calls).push({ url, init });
    if (isO && opts.gate) await opts.gate;
    const n: Ans = (isO ? oq : q).shift() ?? E503;
    if ("hang" in n) return new Promise<never>((_, rej) => init.signal?.addEventListener("abort", () => rej(new Error("aborted"))));
    if (n.wait) await n.wait;
    const status = n.status;
    return { status, ok: status >= 200 && status < 300, headers: new Headers(n.headers ?? {}), json: async () => n.body };
  };
  new Function(...EMBEDDED_CLIENT_PARAMS, EMBEDDED_CLIENT_SOURCE)(doc, win, f, { idToken: async () => TOKEN });
  const advance = async (ms: number) => { const target = clock.ms + ms;
    for (;;) { timers.sort((a, b) => a.at - b.at); const d = timers[0]; if (!d || d.at > target) break;
      timers.shift(); clock.ms = d.at; d.fn(); await settle();
    }
    clock.ms = target; await settle();
  };
  await settle(); for (const l of clicks) { btn(app, l).click(); await settle(); }
  return { app, calls, orderCalls, win, opened, advance, polls: () => timers.filter((t) => t.fn.name === "refreshPlan") };
}
const ord = (orders: Ans[], opts: Omit<Opts, "orders" | "answers"> = {}, ...c: string[]) =>
  boot({ answers: [ok()], orders, ...opts }, ...c);
const welcome = (ans: Ans[], opts: Omit<Opts, "answers" | "search"> = {}, ...c: string[]) =>
  boot({ search: WELCOME, answers: [NO_PLAN, ...ans], ...opts }, ...c);
const createF = (third: Ans, search?: string, extra: Ans[] = [], orders?: Ans[], ...c: string[]) =>
  boot({ search, orders, answers: [UNLINKED, CREATED, third, ...extra] }, "Create my ZS Hub", ...c);

describe("embedded page script (C-21, C-29, C-30)", () => { it.each([
    [NONE, "Choose a plan", "Change plan", null], [null, "Choose a plan", "Change plan", null],
    [{ state: "active", name: "Studio" }, "Change plan", "Choose a plan", "Plan: Studio"],
    [{ state: "trial", name: "Solo" }, "Change plan", "Choose a plan", "Plan: Solo (free trial)"],
  ])("shows plan state %#", async (plan, want, absent, label) => {
    const { app } = await boot({ answers: [ok(plan, PLAN_URL)] });
    expect([lnk(app, want)!.attrs.href, lnk(app, absent)]).toEqual([PLAN_URL, undefined]);
    if (want === "Choose a plan") expect(lnk(app, want)!.attrs.target).toBe("_top");
    if (label) has(app, label);
  });

  it("manages invalid URLs, unlinked stores, post-create flows, and welcome polling (C-29)", async () => {
    for (const u of [null, undefined, "https://evil.example/store/x/charges/y/pricing_plans", "javascript:alert(1)"]) {
      expect(hasId((await boot({ answers: [ok(NONE, u)] })).app, "plan-link")).toBe(false);
    }
    for (const search of [undefined, WELCOME]) { const r = await boot({ search, answers: [UNLINKED] });
      has(r.app, "Not linked to a ZS Hub yet"); lacks(r.app, "Confirming your plan");
      expect([hasId(r.app, "plan-state"), r.polls().length]).toEqual([false, 0]);
    }
    const okC = await createF(NO_PLAN, WELCOME);
    expect([urls(okC.calls), planHref(okC.app)]).toEqual([["open", "create-hub", "open"], PLAN_URL]);
    lacks(okC.app, "Confirming your plan");
    const g = gate();
    const busy = await createF({ ...NO_PLAN, wait: g.p }, undefined, [SIGN_IN], undefined, "Open ZS Hub");
    has(busy.app, "Your hub opened in a new tab."); g.release(); await settle();
    expect([urls(busy.calls), planHref(busy.app)]).toEqual([["open", "create-hub", "open", "sign-in"], PLAN_URL]);
    has(busy.app, "Your hub opened in a new tab.");
    const ret = await createF(E503, undefined, [NO_PLAN]);
    has(ret.app, "Your plan could not be loaded just now."); btn(ret.app, "Try again").click(); await settle();
    expect([ret.calls.length, planHref(ret.app)]).toEqual([4, PLAN_URL]);
    const un = await createF(UNLINKED); has(un.app, "Not linked to a ZS Hub yet"); expect(lnk(un.app, "Choose a plan")).toBeUndefined();
    const alr = await boot(
      { search: WELCOME, answers: [UNLINKED, { status: 200, body: { outcome: "already_linked" } }, NO_PLAN] }, "Create my ZS Hub", );
    await settle(); has(alr.app, "Connected"); lacks(alr.app, "Confirming your plan");
    expect([planHref(alr.app), alr.polls().length]).toEqual([PLAN_URL, 0]);
    const ex = await boot({ search: WELCOME, answers: [ok({ state: "active", name: "Solo" }, PLAN_URL)] });
    has(ex.app, "Plan: Solo"); expect(ex.polls()).toHaveLength(0);
    const arr = await welcome([PRO]); has(arr.app, "Confirming your plan");
    expect([lnk(arr.app, "Choose a plan"), arr.polls().map((t) => t.ms)]).toEqual([undefined, [30_000]]);
    await arr.advance(29_999); expect(arr.calls).toHaveLength(1);
    await arr.advance(1); has(arr.app, "Plan: Pro"); expect([arr.calls.length, arr.polls().length]).toEqual([2, 0]);
    const fails = await welcome([E503, E503]); await fails.advance(60_000); has(fails.app, "Confirming your plan");
    expect(fails.calls).toHaveLength(3); await fails.advance(540_000); lacks(fails.app, "Confirming your plan");
    expect([planHref(fails.app), fails.calls.length <= 21]).toEqual([PLAN_URL, true]);
    await fails.advance(120_000); expect(fails.calls.length).toBeLessThanOrEqual(21);
    const hung = await welcome([{ hang: true }]); await hung.advance(599_999); has(hung.app, "Confirming your plan");
    expect(hung.calls).toHaveLength(2); await hung.advance(1); expect(planHref(hung.app)).toBe(PLAN_URL);
    const late = await boot({ search: WELCOME, answers: [E503, NO_PLAN] }); await late.advance(720_000);
    btn(late.app, "Try again").click(); await settle(); has(late.app, "Connected"); lacks(late.app, "Confirming your plan");
    expect(planHref(late.app)).toBe(PLAN_URL);
    const r429 = await welcome([{ status: 429, body: {}, headers: { "retry-after": "90" } }]);
    await r429.advance(30_000); expect([r429.calls.length, r429.polls().map((t) => t.ms)]).toEqual([2, [90_000]]);
    const exp = await welcome([E401, E401]); await exp.advance(30_000); has(exp.app, "Your Shopify session expired");
    expect([exp.calls.length, exp.polls().length]).toEqual([3, 0]); await exp.advance(600_000); expect(exp.calls).toHaveLength(3);
    const hid = await welcome([], { hidden: true }); await hid.advance(90_000);
    expect([hid.calls.length, hid.polls().length]).toEqual([1, 1]);
    const dom = await welcome([NO_PLAN, PRO]);
    const [h1, openB] = [byTag(dom.app, "h1"), btn(dom.app, "Open ZS Hub")];
    const planEl = dom.app.all().find((n) => n.attrs["data-testid"] === "plan-state")!;
    const first = planEl.children[0]; h1.focused = false;
    await dom.advance(30_000); expect(planEl.children[0]).toBe(first);
    await dom.advance(30_000); has(dom.app, "Plan: Pro");
    expect([btn(dom.app, "Open ZS Hub"), byTag(dom.app, "h1"), h1.focused]).toEqual([openB, h1, false]);
    const paused = await welcome([{ hang: true }], {}, "Open ZS Hub"); await paused.advance(30_000);
    expect(urls(paused.calls)).toEqual(["open", "sign-in"]);
    await paused.advance(570_000); expect(planHref(paused.app)).toBe(PLAN_URL);
    const notOwn = { status: 200, body: { outcome: "not_owner" } };
    const res = await welcome([notOwn, ok({ state: "active", name: "Pro" })], {}, "Open ZS Hub");
    has(res.app, "Only the store owner can open the hub"); await res.advance(30_000);
    has(res.app, "Plan: Pro"); expect(urls(res.calls)).toEqual(["open", "sign-in", "open"]);
  });

  it("renders orders, formatting, errors, timeout, abort, races, post-create (C-30), and account actions", async () => {
    const o1 = order("#1001", {
      displayFulfillmentStatus: "fulfilled", displayFinancialStatus: "paid", total: { amount: "60.50", currency: "USD" }, });
    const r = await ord([okOrd([order("#1002"), o1], { count: 2, total: { amount: "90.50", currency: "USD" } })]);
    const hdr = r.orderCalls[0]!.init;
    expect([urls(r.calls), urls(r.orderCalls), (hdr.headers as Record<string, string>).Authorization, hdr.credentials, hdr.referrerPolicy])
      .toEqual([["open"], ["orders"], `Bearer ${TOKEN}`, "omit", "no-referrer"]);
    expect(cells(r.app)).toEqual([ "Order", "Date", "Payment", "Fulfillment", "Total",
      "#1002", "2026-11-05", "Partially refunded", "Unfulfilled", "$30.00", "#1001", "2026-11-05", "Paid", "Fulfilled", "$60.50", ]);
    expect(r.app.all().find((n) => n.attrs["data-testid"] === "orders-summary")!.text).toBe("2 orders in the last 60 days, total $90.50");
    const cases = [ [LINKED, okOrd([order("#1")], { count: 1, total: { amount: "30.00", currency: "USD" } }),
        "1 order in the last 60 days, total $30.00"],
      [LINKED, okOrd([order("#1")], { count: 3, total: null }), "3 orders in the last 60 days, total in more than one currency"],
      [{ ...LINKED, connection: "reauthorize" }, okOrd([order("#7")]), "Reconnect needed"],
      [LINKED, okOrd([], { count: 0, total: null }), "No orders in the last 60 days"], ] as const;
    for (const [link, ordA, want] of cases) has((await boot({ answers: [ok(null, undefined, link)], orders: [ordA] })).app, want);
    const noHub = await boot({ answers: [BARE] }); expect(noHub.orderCalls).toHaveLength(0); lacks(noHub.app, "Recent orders");
    const evil = "<img src=x onerror=alert(1)>";
    const xssO = await ord([okOrd([order(evil, { displayFinancialStatus: "<script>x</script>" })])]);
    expect([cells(xssO.app).includes(evil), xssO.app.all().some((n) => n.tag === "img" || n.tag === "script")]).toEqual([true, false]);
    expect(EMBEDDED_CLIENT_SOURCE).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
    const bigs = [ order("#1", { total: { amount: "999999999999999.99", currency: "USD" } }),
      order("#2", { total: { amount: "1.234567", currency: "USD" } }), order("#3", { total: { amount: "10.5", currency: "USD" } }),
      order("#4", { total: { amount: "1500", currency: "JPY" } }), ];
    const dec = await ord([okOrd(bigs, { count: 4, total: { amount: "1000000000000000.00", currency: "USD" } })]);
    expect(cells(dec.app)).toEqual(expect.arrayContaining(["$999,999,999,999,999.99", "$1.234567", "$10.50", "¥1,500"]));
    has(dec.app, "total $1,000,000,000,000,000.00");
    const errs = [ E503, { status: 429, body: {} }, { status: 200, body: { outcome: "unavailable" } },
      { status: 200, body: { outcome: "not_linked" } }, E401, ];
    for (const ans of errs) { const { app } = await ord([ans, ans]);
      has(app, "Orders are not available right now", "Connected"); expect(btn(app, "Open ZS Hub")).toBeDefined();
    }
    const to = await ord([{ hang: true }]); await to.advance(14_999); has(to.app, "Loading recent orders");
    await to.advance(1); has(to.app, "Orders are not available right now"); expect(to.orderCalls[0]!.init.signal?.aborted).toBe(true);
    const sw = await boot({ search: "?plan=welcome", answers: [ok(NONE), ok(NONE, undefined, NONE)], orders: [{ hang: true }] });
    await sw.advance(30_000); has(sw.app, "Not linked to a ZS Hub yet"); expect(sw.orderCalls[0]!.init.signal?.aborted).toBe(true);
    const g1 = gate(); const keep = await boot({ gate: g1.p, answers: [ok(), SIGN_IN], orders: [okOrd([order("#LATE")])] }, "Open ZS Hub");
    g1.release(); await settle(); expect(cells(keep.app)).toContain("#LATE"); has(keep.app, "Your hub opened in a new tab.");
    const g2 = gate();
    const drop = await boot({
      search: "?plan=welcome", gate: g2.p, answers: [ok(NONE), ok(NONE, undefined, NONE)], orders: [okOrd([order("#LATE")])], });
    await drop.advance(30_000); g2.release(); await settle();
    expect(cells(drop.app)).not.toContain("#LATE"); lacks(drop.app, "Recent orders");
    const made = await createF(ok(), undefined, [], [okOrd([order("#NEW")])]);
    expect([made.calls.length, made.orderCalls.length, cells(made.app).includes("#NEW")]).toEqual([3, 1, true]);
    has(made.app, "Your hub is ready");
    for (const third of [BARE, E503]) { const sk = await createF(third);
      expect([sk.calls.length, sk.orderCalls.length]).toEqual([3, 0]); lacks(sk.app, "Recent orders");
    }
    const unf = await boot({ framed: false, answers: [] });
    has(unf.app, "Open this app from your Shopify admin"); expect(unf.calls).toHaveLength(0);
    const open = await boot({ answers: [BARE] }); const oi = open.calls[0]!.init;
    expect([urls(open.calls), (oi.headers as Record<string, string>).Authorization, oi.credentials, oi.referrerPolicy])
      .toEqual([["open"], `Bearer ${TOKEN}`, "omit", "no-referrer"]);
    expect([btn(open.app, "Create my ZS Hub"), btn(open.app, "I already have a hub")].every(Boolean)).toBe(true);
    const lnkd = await boot({ answers: [ ok(null, undefined, { ...LINKED, businessName: "Halden & Rowe Jewelers" }),
        { status: 200, body: { outcome: "ok", url: `${HUB}/sign-in?x=1` } }, ], }, "Open ZS Hub");
    has(lnkd.app, "Halden & Rowe Jewelers"); expect([urls(lnkd.calls)[1], lnkd.opened[0]!.href]).toEqual(["sign-in", `${HUB}/sign-in?x=1`]);
    const diff = await boot({ answers: [ok(), { status: 200, body: { outcome: "not_available" } }] }, "Open ZS Hub");
    lacks(diff.app, "not linked to a hub yet"); has(diff.app, "owner's email", "Sign in to the hub directly");
    const cr = await boot({ answers: [BARE, CREATED] }, "Create my ZS Hub");
    has(cr.app, "owner@example.com"); expect(urls(cr.calls)[1]).toBe("create-hub"); expect(btn(cr.app, "Open ZS Hub")).toBeDefined();
    const den = await boot({ answers: [BARE, { status: 200, body: { outcome: "not_owner" } }] }, "Create my ZS Hub");
    has(den.app, "Only the store owner can create a hub"); expect(btn(den.app, "Create my ZS Hub").disabled).toBe(false);
    const redBody = { status: 200, body: { outcome: "redeemed", businessName: SHOP.name } };
    const red = await boot({ answers: [BARE, redBody] }, "I already have a hub");
    red.app.all().find((n) => n.tag === "input")!.value = "abcde fghj2";
    btn(red.app, "Link this store").click(); await settle(); has(red.app, "Confirm link");
    expect([urls(red.calls)[1], JSON.parse(red.calls[1]!.init.body as string)]).toEqual(["redeem-claim", { code: "abcde fghj2" }]);
    const g3 = gate();
    const back = await boot({ answers: [BARE, { ...redBody, wait: g3.p }] }, "I already have a hub", "Link this store", "Back");
    g3.release(); await settle(); has(back.app, "Not linked to a ZS Hub yet"); lacks(back.app, "Almost done");
    const lockAns = { status: 200, body: { outcome: "locked", retryAfterSeconds: 1800 } };
    const lock = await boot({ answers: [BARE, lockAns] }, "I already have a hub", "Link this store");
    has(lock.app, "Try again in 30 minutes");
    const exp = await boot({ answers: [E401, E401] }, "Reload");
    has(exp.app, "Your Shopify session expired"); expect([exp.calls.length, exp.win.location.reload.mock.calls.length]).toEqual([2, 1]);
    const dn = await boot({ answers: [{ status: 502, body: {} }] });
    has(dn.app, "not reachable right now"); expect(btn(dn.app, "Try again")).toBeDefined();
    const ret = await boot({ answers: [E401, BARE] });
    lacks(ret.app, "session expired"); has(ret.app, SHOP.name); expect(ret.calls).toHaveLength(2);
    const evilShop = { ...SHOP, name: '<img src=x onerror="alert(1)">' };
    const xss = await boot({ answers: [{ status: 200, body: { outcome: "ok", shop: evilShop, link: NONE } }] });
    expect(xss.app.all().some((n) => n.tag === "img")).toBe(false); has(xss.app, '<img src=x onerror="alert(1)">');
  });
});
