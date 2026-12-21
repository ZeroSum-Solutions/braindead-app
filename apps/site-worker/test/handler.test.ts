import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { SITE_OBJECT_FORMAT, siteObjectKeys as K, type SiteObjectReader, type SiteObjectStore } from "@zs/contracts";
import { createMemorySiteStore } from "@zs/core";
import { createManifestCache, serveSite } from "../src/handler.js";

const TA = "11111111-1111-4111-8111-111111111111", TB = "22222222-2222-4222-8222-222222222222";
const SA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", SB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const R1 = "00000000-0000-4000-8000-000000000001", R2 = "00000000-0000-4000-8000-000000000002";
const R3 = "00000000-0000-4000-8000-000000000003", HA = "a.example.com", HB = "b.example.org";
const HTML = "text/html; charset=utf-8", TEXT = "text/plain; charset=utf-8", enc = new TextEncoder();
const json = (v: unknown) => enc.encode(JSON.stringify(v));
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const etagOf = (d: string) => new RegExp(`^"${d}-[0-9a-f]{8}"$`);
const putJ = (s: SiteObjectStore, k: string, v: unknown) => s.put(k, json(v), { contentType: "application/json" });
const req = (path: string, host = HA, init: RequestInit = {}) =>
  new Request(`https://worker.invalid${path}`, { ...init, headers: { host, ...(init.headers as Record<string, string>) } });
const get = (s: SiteObjectReader, path: string, host = HA, init: RequestInit = {}) => serveSite(req(path, host, init), s);
const point = (s: SiteObjectStore, host = HA, rel = R1, version = 1, tenantId = TA, siteId = SA) =>
  putJ(s, K.host(host), { format: SITE_OBJECT_FORMAT, host, assignment: 1, tenantId, siteId, releaseId: rel, version });
const rec = (s: SiteObjectReader, keys: string[] = []) => ({ keys, r: { get: (k: string) => (keys.push(k), s.get(k)) } });
const badGw = async (res: Response) => expect([res.status, await res.text()]).toEqual([502, "Bad gateway"]);
const expRes = async (s: SiteObjectReader, p: string, st: number, body?: string, h = HA) => {
  const r = await get(s, p, h);
  expect(body === undefined ? r.status : [r.status, await r.text()], p).toEqual(body === undefined ? st : [st, body]);
  return r;
};
type Files = Record<string, string | { body: string; mediaType: string }>;
async function pub(s: SiteObjectStore, files: Files, o: {
  t?: string; s?: string; r?: string; entry?: string; manifest?: Record<string, unknown>; mt?: string;
} = {}) {
  const t = o.t ?? TA, siteId = o.s ?? SA, releaseId = o.r ?? R1, digests: Record<string, string> = {}, list = [];
  for (const path of Object.keys(files).sort()) {
    const v = files[path]!, { body, mediaType } = typeof v === "string" ? { body: v, mediaType: HTML } : v;
    const bytes = enc.encode(body), d = sha(bytes);
    digests[path] = d;
    await s.put(K.blob(t, d), bytes, { contentType: mediaType });
    list.push({ path, mediaType, sha256: d, bytes: bytes.byteLength });
  }
  await putJ(s, K.manifest(o.mt ?? t, releaseId), { format: SITE_OBJECT_FORMAT, tenantId: t, siteId, releaseId,
    entry: o.entry ?? "index.html", digest: "0".repeat(64), files: list, ...o.manifest });
  return digests;
}
async function siteA() {
  const store = createMemorySiteStore();
  const d = await pub(store, { "index.html": "<h1>home v1</h1>", "about.html": "<h1>about</h1>", "docs/index.html": "<h1>docs</h1>",
    "docs/guide/index.html": "<h1>guide</h1>", "style.css": { body: "body{}", mediaType: "text/css; charset=utf-8" },
    "robots.txt": { body: "User-agent: *", mediaType: TEXT }, "404.html": "<h1>nothing here</h1>" });
  return (await point(store), { store, d });
}
const mkSite = async (files: Files, o = {}) => {
  const s = createMemorySiteStore();
  return (await pub(s, files, o), await point(s), s);
};

describe("site worker handler", () => {
  it("handles host lookup, normalization, URL fallback, and bad pointers", async () => {
    const { store } = await siteA();
    const miss = await get(store, "/", "unknown.example.com");
    expect([miss.status, miss.headers.get("cache-control"), miss.headers.get("content-type")]).toEqual([404, "no-store", TEXT]);
    await putJ(store, K.host(HA), { format: SITE_OBJECT_FORMAT, host: HA, assignment: 2, retired: true });
    const gone = await get(store, "/");
    expect([gone.status, gone.headers.get("cache-control")]).toEqual([404, "no-store"]);
    await point(store);
    for (const h of ["localhost", "127.0.0.1", "[::1]:8080", "bad_host.example.com", "a..example.com", ""]) {
      const x = rec(store);
      expect([(await get(x.r, "/", h)).status, x.keys], h).toEqual([404, []]);
    }
    for (const h of ["A.Example.COM", "a.example.com:8443", "a.example.com.", "A.EXAMPLE.com.:80"]) {
      await expRes(store, "/", 200, "<h1>home v1</h1>", h);
    }
    const noHost = new Request("https://a.example.com/about");
    noHost.headers.delete("host");
    const fb = await serveSite(noHost, store);
    expect([fb.status, await fb.text()]).toEqual([200, "<h1>about</h1>"]);
    for (const body of ["{not json", JSON.stringify({ format: 1, host: HA }), "ÿ"]) {
      await store.put(K.host(HA), enc.encode(body), { contentType: "application/json" });
      await badGw(await get(store, "/"));
    }
    await putJ(store, K.host(HA), { format: SITE_OBJECT_FORMAT, host: HB, assignment: 1,
      tenantId: TA, siteId: SA, releaseId: R1, version: 1 });
    expect((await get(store, "/")).status).toBe(502);
  });
  it("serves entries, clean URLs, 308 redirects, 404s, HEAD, 405, 304, and blocks traversal", async () => {
    const { store, d } = await siteA();
    const res = await expRes(store, "/", 200, "<h1>home v1</h1>");
    const hdrs = ["content-type", "cache-control", "x-content-type-options", "referrer-policy", "content-length"];
    expect(hdrs.map((h) => res.headers.get(h))).toEqual([HTML, "public, max-age=0, must-revalidate", "nosniff",
      "strict-origin-when-cross-origin", String("<h1>home v1</h1>".length)]);
    expect(res.headers.get("etag")).toMatch(etagOf(d["index.html"]!));
    await expRes(await mkSite({ "home.html": "home" }, { entry: "home.html" }), "/", 200, "home");
    for (const [p, b] of [["/about", "<h1>about</h1>"], ["/about.html", "<h1>about</h1>"], ["/docs/", "<h1>docs</h1>"],
      ["/docs/guide/", "<h1>guide</h1>"], ["/docs/index.html", "<h1>docs</h1>"], ["/style.css", "body{}"],
      ["/robots.txt", "User-agent: *"], ["/st%79le.css", "body{}"]] as const) await expRes(store, p, 200, b);
    expect([(await get(store, "/style.css")).headers.get("content-type"), (await get(store, "/about/")).status])
      .toEqual(["text/css; charset=utf-8", 404]);
    for (const [p, loc] of [["/docs", "/docs/"], ["/docs/guide", "/docs/guide/"], ["/d%6Fcs", "/d%6Fcs/"]] as const) {
      for (const method of ["GET", "HEAD"]) {
        const x = rec(store), r = await get(x.r, p, HA, { method });
        expect([r.status, r.headers.get("location"), r.headers.get("cache-control"), r.headers.get("etag"), r.body], `${method} ${p}`)
          .toEqual([308, loc, "no-store", null, null]);
        expect(x.keys.some((k) => k.includes("/blobs/"))).toBe(false);
      }
    }
    expect([(await get(store, "/docs/guide?tab=api&x=%20y")).headers.get("location"),
      (await get(store, "/docs?")).headers.get("location")]).toEqual(["/docs/guide/?tab=api&x=%20y", "/docs/"]);
    await expRes(await mkSite({ "docs.html": "docs page", "docs/index.html": "docs dir" }), "/docs", 200, "docs page");
    const nf = await expRes(store, "/nope", 404, "<h1>nothing here</h1>");
    expect([nf.headers.get("content-type"), nf.headers.get("etag"), nf.headers.get("x-content-type-options")])
      .toEqual([HTML, null, "nosniff"]);
    expect((await expRes(await mkSite({ "index.html": "home" }), "/nope", 404, "Not found")).headers.get("cache-control"))
      .toBe("no-store");
    const hd = await get(store, "/about", HA, { method: "HEAD" });
    expect([hd.status, hd.headers.get("content-length"), hd.headers.get("content-type"), hd.body])
      .toEqual([200, String("<h1>about</h1>".length), HTML, null]);
    expect(hd.headers.get("etag")).toMatch(etagOf(d["about.html"]!));
    for (const method of ["POST", "PUT", "DELETE", "OPTIONS", "PATCH"]) {
      const r = await get(store, "/", HA, { method });
      expect([r.status, r.headers.get("allow")], method).toEqual([405, "GET, HEAD"]);
    }
    const etag = res.headers.get("etag")!;
    for (const inm of [etag, `W/${etag}`, `"other", ${etag}`, "*"]) {
      const x = rec(store), r = await get(x.r, "/", HA, { headers: { "if-none-match": inm } });
      expect([r.status, r.headers.get("etag"), r.headers.get("content-type"), r.body], inm).toEqual([304, etag, HTML, null]);
      expect(x.keys.some((k) => k.includes("/blobs/"))).toBe(false);
    }
    for (const inm of ['"stale"', `"${d["index.html"]}"`]) {
      expect((await get(store, "/", HA, { headers: { "if-none-match": inm } })).status, inm).toBe(200);
    }
    const bad = rec(store);
    expect([(await get(bad.r, "/%E0%A4%A")).status, bad.keys]).toEqual([400, []]);
    await pub(store, { x: "tenant b secret", "index.html": "b" }, { t: TB, s: SB, r: R2 });
    await store.put("x", enc.encode("root secret"), { contentType: "text/plain" });
    for (const p of ["/../x", "/%2e%2e/x", "//x", "/docs/../../x", "/docs/%2e%2e/%2e%2e/x",
      "/a%2fb", "/a%5cb", "/./about", "/docs//guide", "/%00"]) {
      const x = rec(store), r = await get(x.r, p);
      expect(await r.text(), p).not.toContain("secret");
      for (const k of x.keys) expect(k === K.host(HA) || k.startsWith(`t/${TA}/`), `${p} read ${k}`).toBe(true);
      expect([200, 404], p).toContain(r.status);
    }
    expect([(await get(store, "//x")).status, (await get(store, "/docs//guide")).status]).toEqual([404, 404]);
  });
  it("pins release on flip, hashes media type, rolls back, caches manifests, and enforces 502s", async () => {
    const store = await mkSite({ "index.html": "home v1", "about.html": "about v1" });
    const v1 = await pub(store, { "index.html": "home v1", "about.html": "about v1" });
    await pub(store, { "index.html": "home v2", "about.html": "about v2" }, { r: R2 });
    let reads = 0;
    const flip: SiteObjectReader = { async get(k) {
      const obj = await store.get(k);
      if (k === K.host(HA)) { reads += 1; await point(store, HA, R2, 2); }
      return obj;
    } };
    const r1 = await expRes(flip, "/about", 200, "about v1");
    expect([reads, r1.headers.get("etag")]).toEqual([1, expect.stringMatching(etagOf(v1["about.html"]!))]);
    await expRes(store, "/about", 200, "about v2");
    const ms = await mkSite({ page: { body: "<b>hi</b>", mediaType: TEXT } });
    const m1 = await pub(ms, { page: { body: "<b>hi</b>", mediaType: TEXT } });
    const m2 = await pub(ms, { page: { body: "<b>hi</b>", mediaType: HTML } }, { r: R2 });
    expect(m2.page).toBe(m1.page);
    const old = await get(ms, "/page"), oldTag = old.headers.get("etag")!;
    expect([old.headers.get("content-type"), oldTag]).toEqual([TEXT, expect.stringMatching(etagOf(m1.page!))]);
    await point(ms, HA, R2, 2);
    const nw = await get(ms, "/page", HA, { headers: { "if-none-match": oldTag } }), newTag = nw.headers.get("etag")!;
    expect([nw.status, nw.headers.get("content-type"), await nw.text()]).toEqual([200, HTML, "<b>hi</b>"]);
    expect(newTag).toMatch(etagOf(m2.page!));
    expect(newTag).not.toBe(oldTag);
    const rv = await get(ms, "/page", HA, { headers: { "if-none-match": newTag } });
    expect([rv.status, rv.headers.get("content-type")]).toEqual([304, HTML]);
    const cache = createManifestCache();
    for (const [rel, ver, want] of [[R1, 1, "home v1"], [R2, 2, "home v2"], [R1, 3, "home v1"]] as const) {
      await point(store, HA, rel, ver);
      expect(await (await serveSite(req("/"), store, { manifestCache: cache })).text()).toBe(want);
    }
    const c2 = createManifestCache(), x = rec(store);
    await serveSite(req("/"), x.r, { manifestCache: c2 });
    await serveSite(req("/about"), x.r, { manifestCache: c2 });
    expect([x.keys.filter((k) => k === K.manifest(TA, R1)).length, x.keys.filter((k) => k === K.host(HA)).length]).toEqual([1, 2]);
    const b = createManifestCache(2), e = { manifest: {} as never, files: new Map() };
    b.set("a", e); b.set("b", e); b.get("a"); b.set("c", e);
    expect([b.get("b"), b.get("a"), b.get("c")]).toEqual([undefined, e, e]);
    const bad = createMemorySiteStore();
    await point(bad);
    expect((await get(bad, "/")).status).toBe(502);
    await bad.put(K.manifest(TA, R1), enc.encode("{"), { contentType: "application/json" });
    expect((await get(bad, "/")).status).toBe(502);
    const dup = { path: "index.html", mediaType: HTML, sha256: "a".repeat(64), bytes: 1 };
    for (const manifest of [{ files: [dup, dup] }, { siteId: SB }, { releaseId: R3 }]) {
      await pub(bad, { "index.html": "x" }, { manifest });
      await badGw(await get(bad, "/"));
    }
    const { store: s, d } = await siteA();
    await s.delete(K.blob(TA, d["about.html"]!));
    await badGw(await get(s, "/about"));
    expect((await get(s, "/about", HA, { method: "HEAD" })).status).toBe(502);
    await s.put(K.blob(TA, d["about.html"]!), enc.encode("<h1>about!</h1>"), { contentType: HTML });
    expect((await get(s, "/about")).status).toBe(502);
  });
  it("isolates hosts, manifests, and blobs strictly by the pointer's tenant", async () => {
    const { store } = await siteA();
    await pub(store, { "index.html": "tenant b home", "only-b.html": "b only" }, { t: TB, s: SB, r: R2 });
    await point(store, HB, R2, 1, TB, SB);
    await expRes(store, "/", 200, "<h1>home v1</h1>");
    await expRes(store, "/", 200, "tenant b home", HB);
    await expRes(store, "/only-b", 200, "b only", HB);
    await expRes(store, "/only-b", 404, "<h1>nothing here</h1>");
    const s1 = createMemorySiteStore();
    await pub(s1, { "index.html": "tenant b home" }, { t: TB, s: SB, r: R2 });
    await point(s1, HA, R2, 1, TA, SB);
    const x1 = rec(s1);
    expect([(await get(x1.r, "/")).status, x1.keys.every((k) => !k.startsWith(`t/${TB}/`))]).toEqual([502, true]);
    const s2 = createMemorySiteStore();
    await pub(s2, { "index.html": "x" }, { t: TB, s: SA, mt: TA });
    await point(s2);
    await badGw(await get(s2, "/"));
    const s3 = createMemorySiteStore();
    const db = await pub(s3, { "index.html": "tenant b home" }, { t: TB, s: SB, r: R2 });
    const file = { path: "index.html", mediaType: HTML, sha256: db["index.html"]!, bytes: "tenant b home".length };
    await pub(s3, { "other.html": "a" }, { manifest: { files: [file] } });
    await point(s3);
    const x3 = rec(s3);
    expect([(await get(x3.r, "/")).status, x3.keys.includes(K.blob(TA, db["index.html"]!)),
      x3.keys.every((k) => !k.startsWith(`t/${TB}/`))]).toEqual([502, true, true]);
  });
});
