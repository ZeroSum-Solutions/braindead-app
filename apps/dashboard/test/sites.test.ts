import { siteReleaseDigest, siteReleaseResponseSchema } from "@zs/contracts";
import { describe, expect, it } from "vitest";
import { createDemoSites, DEMO_SITE_ID } from "../src/lib/api/demo/sites";
import { ApiError, isStaleRelease } from "../src/lib/api/errors";
import { createHttpClient } from "../src/lib/api/http-client";

const SPEC = {
  kind: "plain", title: "Halden & Rowe", tagline: "Rings <and> repairs", sections: [{ heading: "Visit", body: "Tuesday to Saturday." }],
};
const BASE = "https://api.example.test";
let seq = 0;
const key = () => ({ idempotencyKey: `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}` });
const clock = { now: () => new Date("2026-10-20T12:00:00.000Z") };
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const idem = (init: RequestInit) => ((init.headers ?? {}) as Record<string, string>)["Idempotency-Key"];
const client = (responses: Response[]) => { const calls: { url: string; init: RequestInit }[] = [];
  const api = createHttpClient({ baseUrl: `${BASE}/`, getToken: () => "dev-token",
    fetch: async (input, init) => { calls.push({ url: String(input), init: init ?? {} }); return responses.shift()!; }, });
  return { api, calls };
};

describe("demo and http sites", () => {
  it("publishes with schema/digest, rolls back, previews escaped HTML, syncs edge, rejects bad spec", async () => {
    const { api, controls } = createDemoSites({ clock });
    const [site] = await api.listSites();
    const before = await api.listSiteReleases(site!.id);
    expect([site!.id, before.length, site!.currentReleaseId]).toEqual([DEMO_SITE_ID, 2, before[0]!.id]);
    const pubIn = (expectedCurrentReleaseId: string | null) => ({ siteId: site!.id, spec: SPEC, expectedCurrentReleaseId });
    const pub = await api.publishSite(pubIn(site!.currentReleaseId), key());
    expect([pub.result.release.number, pub.edge, pub.result.site.currentReleaseId, pub.result.site.pointerVersion])
      .toEqual([3, "synced", pub.result.release.id, site!.pointerVersion + 1]);
    expect(siteReleaseResponseSchema.parse(pub)).toEqual(pub);
    const detail = await api.getSiteRelease(site!.id, pub.result.release.id);
    expect([detail.spec, detail.digest]).toEqual([SPEC, await siteReleaseDigest(detail.files)]);
    const actIn = { siteId: site!.id, releaseId: before[1]!.id, expectedCurrentReleaseId: pub.result.release.id };
    expect((await api.activateSiteRelease(actIn, key())).result.site.currentReleaseId).toBe(before[1]!.id);
    expect((await api.listSiteReleases(site!.id)).map((r) => r.number)).toEqual([3, 2, 1]);
    expect((await api.previewSite(DEMO_SITE_ID, SPEC)).entryHtml).toContain("Rings &lt;and&gt; repairs");
    expect(await api.listSiteReleases(DEMO_SITE_ID)).toHaveLength(3);
    controls.setSiteEdgeDown(true); const [cur] = await api.listSites();
    expect((await api.publishSite(pubIn(cur!.currentReleaseId), key())).edge).toBe("pending");
    expect((await api.syncSite(DEMO_SITE_ID)).edge).toBe("pending");
    controls.setSiteEdgeDown(false); expect((await api.syncSite(DEMO_SITE_ID)).edge).toBe("synced");
    const bad = await api.previewSite(DEMO_SITE_ID, { kind: "plain", title: "" }).catch((e: unknown) => e);
    expect([bad instanceof ApiError, (bad as ApiError).code]).toEqual([true, "ValidationFailed"]);
  });

  it("handles stale_release conflicts, concurrent idempotency replay, and HTTP client keys/errors", async () => {
    const { api, controls } = createDemoSites({ clock });
    const [site] = await api.listSites(); const rel = await api.listSiteReleases(site!.id);
    controls.rollBackElsewhere();
    const exp = site!.currentReleaseId;
    const [aErr, pErr] = await Promise.all([
      api.activateSiteRelease({ siteId: site!.id, releaseId: rel[1]!.id, expectedCurrentReleaseId: exp }, key()).catch((e: unknown) => e),
      api.publishSite({ siteId: site!.id, spec: SPEC, expectedCurrentReleaseId: exp }, key()).catch((e: unknown) => e), ]);
    expect([isStaleRelease(aErr), isStaleRelease(pErr), (await api.listSiteReleases(site!.id)).length]).toEqual([true, true, 2]);
    const [now] = await api.listSites();
    const input = { siteId: site!.id, spec: SPEC, expectedCurrentReleaseId: now!.currentReleaseId };
    const once = key();
    const [first, again] = await Promise.all([api.publishSite(input, once), api.publishSite(input, once)]);
    expect([again, (await api.listSiteReleases(site!.id)).length]).toEqual([first, 3]);
    const reused = await api.publishSite({ ...input, spec: { ...SPEC, title: "Other" } }, once).catch((e: unknown) => e);
    expect([reused instanceof ApiError, (reused as ApiError).reason]).toEqual([true, "idempotency_key_reused"]);

    const preview = await api.previewSite(site!.id, SPEC);
    const http = client([
      json(200, preview), json(201, first), json(200, first), json(200, { site: first.result.site, edge: "synced" }),
      json(409, { error: { code: "Conflict", message: "stale", details: { reason: "stale_release" } } }), ]);
    const pk = key(); const relId = first.result.release.id;
    expect((await http.api.previewSite(site!.id, SPEC)).entryHtml).toBe(preview.entryHtml);
    expect((await http.api.publishSite(input, pk)).edge).toBe("synced");
    await http.api.activateSiteRelease({ siteId: site!.id, releaseId: relId, expectedCurrentReleaseId: now!.currentReleaseId }, key());
    expect((await http.api.syncSite(site!.id)).edge).toBe("synced");
    expect(http.calls.map((c) => c.url)).toEqual([ `${BASE}/v1/sites/${site!.id}/preview`, `${BASE}/v1/sites/${site!.id}/releases`,
      `${BASE}/v1/sites/${site!.id}/releases/${relId}/activate`, `${BASE}/v1/sites/${site!.id}/sync`, ]);
    expect(http.calls.map((c) => idem(c.init))).toEqual([undefined, pk.idempotencyKey, expect.any(String), undefined]);
    expect(http.calls.slice(0, 3).map((c) => JSON.parse(String(c.init.body)))).toEqual([
      { spec: SPEC }, { spec: SPEC, expectedCurrentReleaseId: now!.currentReleaseId }, { expectedCurrentReleaseId: now!.currentReleaseId },
    ]);
    expect(http.calls[3]!.init.method).toBe("POST");
    await expect(http.api.publishSite({ siteId: DEMO_SITE_ID, spec: SPEC, expectedCurrentReleaseId: null }, {} as never))
      .rejects.toThrow(TypeError);
    expect(http.calls).toHaveLength(4);
    const stale = { siteId: DEMO_SITE_ID, releaseId: DEMO_SITE_ID, expectedCurrentReleaseId: null };
    expect(isStaleRelease(await http.api.activateSiteRelease(stale, key()).catch((e: unknown) => e))).toBe(true);
  });
});
