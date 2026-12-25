import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

const SOURCE = readFileSync(path.join(import.meta.dirname, "../public/sw.js"), "utf8");
const ORIGIN = "https://dash.example";
type Listener = (event: unknown) => void;
type Reply = { body?: string; type?: string; status?: number; responseType?: ResponseType; headers?: Record<string, string> };
function reply({ body = "", type = "text/html", status = 200, responseType = "basic", headers = {} }: Reply, url: string): Response {
  const res = new Response(body, { status, headers: { "content-type": type, ...headers } });
  return Object.defineProperties(res, { type: { value: responseType }, url: { value: url },
    clone: { value: () => reply({ body, type, status, responseType, headers }, url) }, });
}
const shown: { title: string; options: { data: { path: string } } }[] = [], opened: string[] = [];
function loadWorker(routes: Record<string, Reply>, existing: string[] = []) {
  const listeners = new Map<string, Listener>();
  const stores = new Map<string, Map<string, Response>>(existing.map((n) => [n, new Map()]));
  const fetched: string[] = [];
  const keyOf = (i: Request | string) => new URL(typeof i === "string" ? i : i.url, ORIGIN).href;
  const cache = (name: string) => { const s = stores.get(name) ?? (stores.set(name, new Map()), stores.get(name)!);
    return { put: async (i: Request | string, r: Response) => { s.set(keyOf(i), r); },
      match: async (i: Request | string) => s.get(keyOf(i))?.clone(), keys: async () => [...s.keys()], };
  };
  vm.runInContext(SOURCE, vm.createContext({ self: {
      location: new URL(`${ORIGIN}/sw.js?v=build-42`), addEventListener: (t: string, l: Listener) => listeners.set(t, l),
      skipWaiting: async () => undefined, clients: { claim: async () => undefined, openWindow: async (path: string) => { opened.push(path); } },
      registration: { showNotification: async (title: string, options: { data: { path: string } }) => { shown.push({ title, options }); } }, }, URL, Set, Promise, Error,
    caches: { open: async (n: string) => cache(n), keys: async () => [...stores.keys()], delete: async (n: string) => stores.delete(n) },
    fetch: async (i: Request | string) => {
      const url = keyOf(i); fetched.push(url); const route = routes[new URL(url).pathname];
      if (!route) throw new TypeError("network down"); return reply(route, url);
    }, }));
  const dispatch = async (type: string, extra: Record<string, unknown> = {}) => {
    const waits: Promise<unknown>[] = []; let out: Promise<Response> | null = null;
    listeners.get(type)!({
      ...extra, waitUntil: (p: Promise<unknown>) => waits.push(p), respondWith: (p: Promise<Response>) => { out = p; }, });
    await Promise.all(waits); return out as Promise<Response> | null;
  };
  const cached = (n = "zs-shell-build-42") => [...(stores.get(n)?.keys() ?? [])].map((u) => new URL(u).pathname).sort();
  const req = (p: string, { mode, ...init }: RequestInit & { mode?: RequestMode } = {}) => {
    const v = new Request(new URL(p, ORIGIN), init); if (mode) Object.defineProperty(v, "mode", { value: mode }); return v;
  };
  return { dispatch, cached, stores, fetched, req, settle: () => new Promise((r) => setTimeout(r, 10)) };
}
const PAGE = '<link rel="stylesheet" href="/_next/static/css/app.css"><script src="/_next/static/chunks/main.js"></script>'
  + '<link rel="preload" href="/_next/static/media/font.woff2"><img src="/_next/static/media/logo.png">';
const CSS = "@font-face{src:url(/_next/static/media/font.woff2)} .a{background:url(/_next/static/chunks/extra.js)}";
const SHELL: Record<string, Reply> = { "/": { body: PAGE }, "/calendar": { body: PAGE },
  "/_next/static/css/app.css": { type: "text/css; charset=utf-8", body: CSS },
  "/_next/static/chunks/main.js": { type: "application/javascript; charset=utf-8" },
  "/_next/static/chunks/extra.js": { type: "text/javascript" },
  "/_next/static/media/font.woff2": { type: "font/woff2" }, "/_next/static/media/logo.png": { type: "image/png" }, };
describe("service worker", () => {
  it("shows an alert with its own words only, and opens the approval it names or the queue (approvals.md A-19, A-20)", async () => {
    const w = loadWorker(SHELL), id = "a1b2c3d4-1a3f-4b5c-9d7e-000000000001", one = "An approval is waiting for you";
    const push = async (data: unknown) => { await w.dispatch("push", { data }); return shown.splice(0).map((s) => [s.title, s.options.data.path]); };
    const says = (message: unknown) => push({ json: () => message });
    expect(await says({ count: 1, approvalId: id })).toEqual([[one, `/approvals?approval=${id}`]]);
    expect(await says({ count: 3, approvalId: null })).toEqual([["3 approvals are waiting for you", "/approvals"]]);
    for (const odd of [{ count: 1, approvalId: "../x?y=Mara", title: "Mara Quill", body: "14 Bell Street" }, { count: "Mara", approvalId: null }, null, "text"])
      expect(await says(odd)).toEqual([[one, "/approvals"]]);
    expect([await push(null), await push({ json: () => { throw new SyntaxError("not JSON"); } })]).toEqual([[[one, "/approvals"]], [[one, "/approvals"]]]);
    let closed = 0;
    await w.dispatch("notificationclick", { notification: { close: () => { closed += 1; }, data: { path: `/approvals?approval=${id}` } } });
    expect([closed, opened]).toEqual([1, [`/approvals?approval=${id}`]]);
  });
  it("names cache, cleans old shells, precaches HTML/JS/CSS only, rejects unsafe responses", async () => {
    const w = loadWorker({...SHELL, "/inbox": { body: PAGE, responseType: "cors" }, "/site": { body: PAGE, status: 500 },
      "/agents": { body: "{}", type: "application/json" }, "/account/plan": { body: PAGE, headers: { "cache-control": "no-store" } },
      "/account/settings": { body: PAGE, headers: { "cache-control": "private, max-age=60" } },
    }, ["zs-shell-build-41", "zs-shell-dev", "someone-elses-cache"]);
    await w.dispatch("install"); await w.dispatch("activate");
    expect([...w.stores.keys()].sort()).toEqual(["someone-elses-cache", "zs-shell-build-42"]);
    expect(w.cached()).toEqual([
      "/", "/_next/static/chunks/extra.js", "/_next/static/chunks/main.js", "/_next/static/css/app.css", "/calendar", ]);
    expect(w.fetched.map((u) => new URL(u).pathname)).not.toContain("/_next/static/media/logo.png");
    for (const p of ["/inbox", "/site", "/agents", "/account/plan", "/account/settings"]) expect(w.cached()).not.toContain(p);
  });
  it("passes API/auth/non-GET/cross-origin through; skips json/no-store nav; serves cache-first and offline", async () => {
    const w = loadWorker({
      ...SHELL, "/customers": { body: "{}", type: "application/json" }, "/inbox": { body: PAGE, headers: { "cache-control": "no-store" } },
    });
    await w.dispatch("install");
    for (const request of [ w.req("/api/v1/booking/resources"), w.req("/api/session"), w.req("/v1/crm/contacts"),
      w.req("/_next/static/chunks/main.js", { headers: { Authorization: "Bearer x" } }),
      w.req("/calendar", { method: "POST", body: "{}" }), new Request("https://cdn.example/_next/static/chunks/main.js"),
    ]) expect(await w.dispatch("fetch", { request }), request.url).toBeNull();
    const hit = (p: string, mode?: RequestMode) => w.dispatch("fetch", { request: w.req(p, mode ? { mode } : {}) });
    for (const p of ["/customers", "/inbox"]) expect((await hit(p, "navigate"))!.status).toBe(200);
    await w.settle(); for (const p of ["/customers", "/inbox"]) expect(w.cached()).not.toContain(p);
    const before = w.fetched.length;
    expect((await hit("/_next/static/chunks/main.js"))!.headers.get("content-type")).toContain("javascript");
    expect([w.fetched.length, await (await hit("/not-cached", "navigate"))!.text()]).toEqual([before, PAGE]);
  });
});
