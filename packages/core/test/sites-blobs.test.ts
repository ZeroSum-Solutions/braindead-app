// hub-access.md H-16, H-17 and plans.md PL-25: blob store, reader, kind dispatch and publish limit.
import { createHash, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { FREE_SITE_PUBLISHES_PER_DAY, PLAN_SITE_PUBLISHES_PER_DAY, siteObjectKeys, type SiteObjectStore } from "@zs/contracts";
import {
  createBlobReader, createKindSiteCompiler, createMemorySiteStore, noBlobs, plainSiteCompiler, putSiteBlob, sitePublishLimit,
  sniffBlobType, SiteStoreUnavailable, type SiteCompiler,
} from "../src/index.js";

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const enc = (s: string) => new TextEncoder().encode(s);
const png = () => {
  const out = new Uint8Array(40);
  out.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 8, 0, 0, 0, 8]);
  out.set(randomBytes(16), 24);
  return out;
};
const T = "11111111-1111-4111-8111-111111111111", O = "22222222-2222-4222-8222-222222222222";

describe("site blobs, kind compiler and publish limit", () => {
  it("sniffs media types, writes/reads blobs safely, dispatches kinds and computes publish limits", async () => {
    expect([png(), Uint8Array.from([0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, 0, 8, 0, 8, 1, 1, 17, 0, 2, 17, 1]),
      enc("GIF89a\u0001\u0000\u0001\u0000\u0000\u0000\u0000;"), enc("<svg xmlns='http://www.w3.org/2000/svg'/>"), new Uint8Array(0)]
      .map(sniffBlobType)).toEqual(["image/png", "image/jpeg", "image/gif", null, null]);

    const store = createMemorySiteStore(), bytes = png();
    expect(await putSiteBlob(store, T, sha(bytes), bytes))
      .toEqual({ sha256: sha(bytes), bytes: 40, mediaType: "image/png", created: true });
    expect(store.keys()).toEqual([siteObjectKeys.blob(T, sha(bytes))]);
    store.resetLog();
    expect([(await putSiteBlob(store, T, sha(bytes), bytes)).created, store.writes()]).toEqual([false, []]);

    const mem = createMemorySiteStore(), rb = png();
    let raced = false;
    const racing: SiteObjectStore = { ...mem, head: async (n) => (raced ? mem.head(n) : null),
      put: async (n, b, o) => { raced = true; await mem.put(n, b, { contentType: "image/png" }); return mem.put(n, b, o); } };
    expect([(await putSiteBlob(racing, T, sha(rb), rb)).created, mem.keys()]).toEqual([false, [siteObjectKeys.blob(T, sha(rb))]]);

    const calls: string[] = [];
    const spy: SiteObjectStore = { get: async () => (calls.push("g"), null), head: async () => (calls.push("h"), null),
      put: async () => (calls.push("p"), { etag: "x" }), delete: async () => { calls.push("d"); } };
    const txt = enc("plain text");
    for (const [d, b] of [["nope", bytes], [sha(bytes), new Uint8Array(0)], [sha(png()), bytes], [sha(txt), txt]] as const)
      await expect(putSiteBlob(spy, T, d, b)).rejects.toMatchObject({ code: "ValidationFailed" });
    expect(calls).toEqual([]);
    const fail = async () => { throw new Error("R2 500"); };
    await expect(putSiteBlob({ head: fail, put: fail }, T, sha(bytes), bytes))
      .rejects.toBeInstanceOf(SiteStoreUnavailable);

    const mine = png(), theirs = png();
    await putSiteBlob(store, T, sha(mine), mine);
    await putSiteBlob(store, O, sha(theirs), theirs);
    store.resetLog();
    const rdr = createBlobReader(store, T);
    expect(await rdr.read(sha(mine))).toEqual(mine);
    await expect(rdr.read(sha(theirs))).rejects.toMatchObject({ code: "ValidationFailed" });
    expect(store.reads()).toEqual([siteObjectKeys.blob(T, sha(mine)), siteObjectKeys.blob(T, sha(theirs))]);
    store.resetLog();
    for (const bad of ["", "../x", `${O}/blobs/${sha(png())}`, sha(png()).toUpperCase(), "a".repeat(63)])
      await expect(rdr.read(bad)).rejects.toMatchObject({ code: "ValidationFailed" });
    expect(store.reads()).toEqual([]);
    const badD = sha(png());
    await store.put(siteObjectKeys.blob(T, badD), png(), { contentType: "image/png" });
    await expect(rdr.read(badD)).rejects.toThrow(/does not match/);
    await expect(noBlobs.read(sha(png()))).rejects.toMatchObject({ code: "ValidationFailed" });

    const tag = (n: string): SiteCompiler => ({
      compile: async () => ({ entry: "index.html", files: [{ path: "index.html", mediaType: "text/html", bytes: enc(n) }] }) });
    const txtOf = async (c: SiteCompiler, sp: Record<string, unknown>) =>
      new TextDecoder().decode((await c.compile(sp as never, { blobs: noBlobs })).files[0]!.bytes);
    const full = createKindSiteCompiler({ plain: tag("plain"), publisher: tag("publisher"), linkpage: tag("linkpage") });
    expect([await txtOf(full, { recipe: "x" }), await txtOf(full, { kind: "plain" }), await txtOf(full, { kind: "linkpage" })])
      .toEqual(["publisher", "plain", "linkpage"]);
    const only = createKindSiteCompiler({ plain: plainSiteCompiler });
    for (const sp of [{ kind: "linkpage" }, { recipe: "x" }, { kind: "recipe" }, { kind: 3 }, { kind: null }, { kind: "" },
      { kind: "__proto__" }])
      await expect(only.compile(sp as never, { blobs: noBlobs })).rejects.toMatchObject({ code: "ValidationFailed" });

    const base = { plan: null, status: "none", free_tier: false, extra_connections: 0, read_only_after: null,
      granted_plan: null, granted_until: null, grant_note: null, granted_at: null, granted_by: null,
      tester_code_id: null } as const;
    const now = new Date("2026-11-12T00:00:00Z");
    expect([null, { ...base }, { ...base, free_tier: true },
      { ...base, free_tier: true, plan: "solo" as const, status: "active" as const },
      { ...base, free_tier: true, granted_plan: "pro" as const },
      { ...base, free_tier: true, granted_plan: "pro" as const, granted_until: new Date("2026-11-11T00:00:00Z") }]
      .map((row) => sitePublishLimit(row, now))).toEqual([null, null, FREE_SITE_PUBLISHES_PER_DAY,
      PLAN_SITE_PUBLISHES_PER_DAY.solo, PLAN_SITE_PUBLISHES_PER_DAY.pro, FREE_SITE_PUBLISHES_PER_DAY]);
  });
});
