import {
  siteHostPointerSchema, siteHostSchema, siteObjectKeys, siteReleaseManifestSchema,
  type SiteFile, type SiteHostLivePointer, type SiteObjectReader, type SiteReleaseManifest,
} from "@zs/contracts";
import type { z } from "zod";

export interface CachedManifest { readonly manifest: SiteReleaseManifest; readonly files: ReadonlyMap<string, SiteFile> }
export interface ManifestCache { get(key: string): CachedManifest | undefined; set(key: string, value: CachedManifest): void }
export interface ServeSiteOptions { readonly manifestCache?: ManifestCache }

export function createManifestCache(limit = 64): ManifestCache {
  const entries = new Map<string, CachedManifest>();
  return {
    get: (key) => { const v = entries.get(key); if (v) { entries.delete(key); entries.set(key, v); } return v; },
    set: (key, v) => { entries.delete(key); entries.set(key, v); while (entries.size > limit) entries.delete(entries.keys().next().value!); },
  };
}

const SEC = { "x-content-type-options": "nosniff", "referrer-policy": "strict-origin-when-cross-origin" } as const;
const plain = (status: number, text: string, extra: Record<string, string> = {}) =>
  new Response(text, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", ...SEC, ...extra } });
const notFound = () => plain(404, "Not found"), badGateway = () => plain(502, "Bad gateway");
const fnv1a = (text: string) => {
  let h = 0x811c9dc5;
  for (const b of new TextEncoder().encode(text)) h = Math.imul(h ^ b, 0x01000193);
  return (h >>> 0).toString(16).padStart(8, "0");
};
const parseJson = <T>(body: Uint8Array, schema: z.ZodType<T>): T | null => {
  try { const p = schema.safeParse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body))); return p.success ? p.data : null; }
  catch { return null; }
};
const parsePath = (pathname: string): { segments: string[]; directory: boolean } | "invalid" | "malformed" => {
  if (pathname === "/" || pathname === "") return { segments: [], directory: true };
  const directory = pathname.endsWith("/"), segments: string[] = [];
  for (const part of pathname.slice(1, directory ? -1 : undefined).split("/")) {
    let seg: string;
    try { seg = decodeURIComponent(part); } catch { return "malformed"; }
    if (!seg || seg === "." || seg === ".." || /[/\\\0]/.test(seg)) return "invalid";
    segments.push(seg);
  }
  return { segments, directory };
};

async function loadManifest(store: SiteObjectReader, ptr: SiteHostLivePointer, cache?: ManifestCache): Promise<CachedManifest | null> {
  const key = siteObjectKeys.manifest(ptr.tenantId, ptr.releaseId);
  let release = cache?.get(key);
  if (!release) {
    const obj = await store.get(key), manifest = obj ? parseJson(obj.body, siteReleaseManifestSchema) : null;
    if (!manifest) return null;
    const files = new Map(manifest.files.map((f) => [f.path, f] as const));
    if (files.size !== manifest.files.length) return null;
    release = { manifest, files };
  }
  const m = release.manifest;
  if (m.tenantId !== ptr.tenantId || m.siteId !== ptr.siteId || m.releaseId !== ptr.releaseId) return null;
  cache?.set(key, release);
  return release;
}
async function serveFile(req: Request, store: SiteObjectReader, ptr: SiteHostLivePointer, file: SiteFile, status: 200 | 404) {
  const etag = `"${file.sha256}-${fnv1a(file.mediaType)}"`;
  const headers: Record<string, string> = { "cache-control": "public, max-age=0, must-revalidate", "content-type": file.mediaType, ...SEC };
  const inm = req.headers.get("if-none-match");
  if (status === 200) {
    headers.etag = etag;
    if (inm?.split(",").some((t) => { const v = t.trim(); return v === "*" || v.replace(/^W\//, "") === etag; }))
      return new Response(null, { status: 304, headers });
  }
  const blob = await store.get(siteObjectKeys.blob(ptr.tenantId, file.sha256));
  if (!blob || blob.body.byteLength !== file.bytes) return badGateway();
  headers["content-length"] = String(file.bytes);
  return new Response(req.method === "HEAD" ? null : new Uint8Array(blob.body), { status, headers });
}

export async function serveSite(request: Request, store: SiteObjectReader, options: ServeSiteOptions = {}): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") return plain(405, "Method not allowed", { allow: "GET, HEAD" });
  const url = new URL(request.url);
  const host = siteHostSchema.safeParse((request.headers.get("host") ?? url.host).trim().replace(/:\d*$/, ""));
  if (!host.success) return notFound();
  const route = parsePath(url.pathname);
  if (route === "malformed") return plain(400, "Bad request");
  const ptrObj = await store.get(siteObjectKeys.host(host.data));
  if (!ptrObj) return notFound();
  const ptr = parseJson(ptrObj.body, siteHostPointerSchema);
  if (!ptr || ptr.host !== host.data) return badGateway();
  if ("retired" in ptr) return notFound();
  const rel = await loadManifest(store, ptr, options.manifestCache);
  if (!rel) return badGateway();
  const path = route === "invalid" ? "" : route.segments.join("/");
  const file = route === "invalid" ? undefined
    : !route.segments.length ? rel.files.get(rel.manifest.entry)
    : route.directory ? rel.files.get(`${path}/index.html`)
    : rel.files.get(path) ?? rel.files.get(`${path}.html`) ?? (rel.files.has(`${path}/index.html`) ? "add-slash" : undefined);
  if (file === "add-slash")
    return new Response(null, { status: 308, headers: { location: `${url.pathname}/${url.search}`, "cache-control": "no-store", ...SEC } });
  if (file) return serveFile(request, store, ptr, file, 200);
  const page = rel.files.get("404.html");
  return page ? serveFile(request, store, ptr, page, 404) : notFound();
}
