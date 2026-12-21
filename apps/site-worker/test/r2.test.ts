import { describe, expect, it } from "vitest";
import { SITE_OBJECT_FORMAT, siteObjectKeys as K } from "@zs/contracts";
import { r2Reader, type R2BucketLike } from "../src/r2.js";
import worker from "../src/worker.js";

const bucket = (objs: Record<string, { body: string; contentType?: string; etag?: string; httpEtag?: string }>): R2BucketLike => ({
  async get(key) {
    const o = objs[key];
    if (!o) return null;
    const b = new TextEncoder().encode(o.body);
    return { arrayBuffer: async () => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength),
      ...(o.contentType ? { httpMetadata: { contentType: o.contentType } } : {}),
      ...(o.etag ? { etag: o.etag } : {}), ...(o.httpEtag ? { httpEtag: o.httpEtag } : {}) };
  },
});

describe("r2Reader and worker", () => {
  it("maps R2 objects, tolerates missing keys/metadata, serves FNV-1a etag, and returns fixed 500 on throw", async () => {
    const host = "site.example.com", tenantId = "11111111-1111-4111-8111-111111111111";
    const siteId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", releaseId = "00000000-0000-4000-8000-000000000001";
    const sha = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    const r = r2Reader(bucket({
      k: { body: "hello", contentType: "text/plain", etag: "abc", httpEtag: '"abc"' }, q: { body: "x", httpEtag: '"q"' },
    }));
    const full = (await r.get("k"))!, min = (await r.get("q"))!;
    expect([new TextDecoder().decode(full.body), full.contentType, full.etag, await r.get("missing"), min.contentType, min.etag])
      .toEqual(["hello", "text/plain", "abc", null, null, '"q"']);
    const ptr = { format: SITE_OBJECT_FORMAT, host, assignment: 1, tenantId, siteId, releaseId, version: 1 };
    const mf = { format: SITE_OBJECT_FORMAT, tenantId, siteId, releaseId, entry: "index.html", digest: "0".repeat(64),
      files: [{ path: "index.html", mediaType: "text/html", sha256: sha, bytes: 0 }] };
    const SITES = bucket({ [K.host(host)]: { body: JSON.stringify(ptr) },
      [K.manifest(tenantId, releaseId)]: { body: JSON.stringify(mf) }, [K.blob(tenantId, sha)]: { body: "" } });
    const res = await worker.fetch(new Request(`https://${host}/`), { SITES });
    expect([res.status, res.headers.get("etag")]).toEqual([200, `"${sha}-75d8656e"`]);
    const errors: unknown[] = [], orig = console.error;
    console.error = (...args: unknown[]) => void errors.push(args);
    try {
      const S = { get: async () => { throw new Error("secret detail"); } };
      const fail = await worker.fetch(new Request(`https://${host}/`), { SITES: S });
      expect([fail.status, await fail.text()]).toEqual([500, "Internal error"]);
    } finally { console.error = orig; }
    expect(errors).toHaveLength(1);
  });
});
