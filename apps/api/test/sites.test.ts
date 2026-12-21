import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { siteHostPointerSchema, siteListSchema, siteObjectKeys, siteReleaseResponseSchema, type SiteReleaseResponse } from "@zs/contracts";
import { attachSiteHost, detachSiteHost, loadSiteEdgeState, plainSiteCompiler, projectSiteEdge, retractHostPointer } from "@zs/core";
import { serveSite } from "@zs/site-worker";
import {
  call, clock, createSiteOps, createSwitchableStore, expectErr, oc, plainSpec, signedInMember, siteHostName, useHarness,
} from "./setup/t11-helpers.js";

const { memory, store, flags } = createSwitchableStore();
const SYNC_TIMEOUT_MS = 1_500;
const getH = useHarness({ sites: { store, compiler: plainSiteCompiler, syncTimeoutMs: SYNC_TIMEOUT_MS } });
const spec = (title: string) => plainSpec(title, [{ heading: "Hours", body: "Mon to Fri" }]);
const ops = createSiteOps(getH, store, clock);
const { createSite, publish: rawPub, published, activate, getSite, preview, sync,
  listReleases, releaseDetail, attach, detach, visit } = ops;
const pub = (t: { token: string }, sid: string, title: string, key = randomUUID(), base?: string | null) =>
  rawPub(t, sid, spec(title), key, base);
const relOf = (r: { body: unknown }) => siteReleaseResponseSchema.parse(r.body);

describe("publishing, baselines, pointer flip, outages & isolation", () => {
  it("compiles, stores once, serves by host, 404s bad hosts, previews, replays, rejects invalid specs", async () => {
    const [h, host] = [getH(), siteHostName()];
    const site = await createSite(h.a);
    await attach(h.a, site.id, host);
    expect([site, (await visit(host)).status]).toEqual([oc({ currentReleaseId: null, pointerVersion: 0, hosts: [] }), 404]);

    const first = await published(h.a, site.id, "Halden & Rowe", [{ heading: "Hours", body: "Mon to Fri" }]);
    const page = await visit(host);
    expect([first.edge, first.result.site, first.result.release, page.status, page.headers.get("content-type"),
      page.text.includes("<h1>Halden &amp; Rowe</h1>"), (await visit(host, "/missing")).status, (await visit("nobody.example.com")).status,
      (await serveSite(new Request("https://x/", { headers: { host: "not a host" } }), store)).status]).toEqual([
      "synced", oc({ currentReleaseId: first.result.release.id, pointerVersion: 1, hosts: [host] }),
      oc({ siteId: site.id, entry: "index.html", fileCount: 2, createdBy: h.a.actorId }),
      200, "text/html; charset=utf-8", true, 404, 404, 404]);
    const detail = await releaseDetail(h.a, site.id, first.result.release.id);
    expect(detail.spec).toEqual(spec("Halden & Rowe"));
    for (const f of detail.files) expect(await memory.head(siteObjectKeys.blob(h.a.tenantId, f.sha256))).toMatchObject({ size: f.bytes });
    expect(await memory.head(siteObjectKeys.manifest(h.a.tenantId, first.result.release.id))).not.toBeNull();

    const [s2, key] = [await createSite(h.a), randomUUID()];
    const before = memory.keys().length;
    const prev = await preview(h.a, s2.id, spec("Draft <b>"));
    expect([prev.entry, prev.entryHtml!.includes("<h1>Draft &lt;b&gt;</h1>"), memory.keys().length,
      (await getSite(h.a, s2.id)).currentReleaseId,
      (await rawPub(h.a, s2.id, { kind: "plain", title: "" })).status, memory.keys().length])
      .toEqual(["index.html", true, before, null, 400, before]);
    const [once, again] = [await pub(h.a, s2.id, "Draft <b>", key), await pub(h.a, s2.id, "Draft <b>", key)];
    expect([again.status, again.body.actionId, again.body.result.release.id, again.body.result.release.digest])
      .toEqual([201, once.body.actionId, once.body.result.release.id, prev.digest]);
    expectErr(await pub(h.a, s2.id, "Another title", key), 409, "Conflict", "idempotency_key_reused");
    expect(await listReleases(h.a, s2.id)).toHaveLength(1);
  });

  it("enforces baselines (live/null/stale/race), per-site/tenant numbering, and rollback (incl. racing rollbacks)", async () => {
    const h = getH();
    const [site, other, b1, host] = [await createSite(h.a), await createSite(h.a), await createSite(h.b), siteHostName()];
    await attach(h.a, site.id, host);
    const v1 = relOf(await pub(h.a, site.id, "One", randomUUID(), null));
    const otherRel = await published(h.a, other.id, "Other");
    const v2 = relOf(await pub(h.a, site.id, "Two", randomUUID(), v1.result.release.id));
    expect([(await pub(h.a, site.id, "Also first", randomUUID(), null)).status, otherRel.result.release.number,
      (await published(h.b, b1.id, "B one")).result.release.number, v2.result.site])
      .toEqual([409, 1, 1, oc({ currentReleaseId: v2.result.release.id, pointerVersion: 2 })]);
    const keys = memory.keys().length;
    expectErr(await pub(h.a, site.id, "From one", randomUUID(), v1.result.release.id), 409, "Conflict", "stale_release");
    expect([memory.keys().length, (await visit(host)).text.includes("Two")]).toEqual([keys, true]);

    const [rx, ry] = await Promise.all([pub(h.a, site.id, "X", randomUUID(), v2.result.release.id),
      pub(h.a, site.id, "Y", randomUUID(), v2.result.release.id)]);
    expect([rx.status, ry.status].sort()).toEqual([201, 409]);
    expectErr(rx.status === 409 ? rx : ry, 409, "Conflict", "stale_release");
    const back = relOf(await activate(h.a, site.id, v1.result.release.id, (await getSite(h.a, site.id)).currentReleaseId!));
    expect([back, back.result.release.number, (await visit(host)).text.includes("One")])
      .toEqual([oc({ edge: "synced", result: oc({ site: oc({ currentReleaseId: v1.result.release.id, pointerVersion: 4 }) }) }), 1, true]);
    expectErr(await activate(h.a, site.id, v2.result.release.id, v2.result.release.id), 409, "Conflict", "stale_release");
    expect([relOf(await activate(h.a, site.id, v1.result.release.id, v1.result.release.id)).result.site.pointerVersion,
      relOf(await activate(h.a, site.id, v2.result.release.id, v1.result.release.id)).result.site.pointerVersion,
      (await activate(h.a, other.id, v1.result.release.id, otherRel.result.release.id)).status]).toEqual([4, 5, 404]);
    const v4 = await published(h.a, site.id, "Four");
    expect([(await listReleases(h.a, site.id)).map((r) => r.number), await releaseDetail(h.a, site.id, v2.result.release.id)])
      .toEqual([[4, 3, 2, 1], oc({ id: v2.result.release.id, number: 2 })]);

    const [ax, ay] = await Promise.all([activate(h.a, site.id, v1.result.release.id, v4.result.release.id),
      activate(h.a, site.id, v2.result.release.id, v4.result.release.id)]);
    const live = await getSite(h.a, site.id);
    expect([[ax.status, ay.status].sort(), live.currentReleaseId, live.pointerVersion])
      .toEqual([[200, 409], (ax.status === 200 ? ax : ay).body.result.release.id, 7]);
  });

  it("serializes concurrent publishes and never regresses edge on stale sync", async () => {
    const [h, host] = [getH(), siteHostName()];
    const site = await createSite(h.a);
    await attach(h.a, site.id, host);
    const res = await Promise.all(["A", "B", "C", "D"].map((t) => pub(h.a, site.id, `Release ${t}`)));
    const ptr = siteHostPointerSchema.parse(JSON.parse(new TextDecoder().decode((await memory.get(siteObjectKeys.host(host)))!.body)));
    expect([res.every((r) => r.status === 201), res.map((r) => relOf(r).result.site.pointerVersion).sort(),
      res.map((r) => relOf(r).result.release.number).sort(), ptr])
      .toEqual([true, [1, 2, 3, 4], [1, 2, 3, 4],
        oc({ releaseId: (await getSite(h.a, site.id)).currentReleaseId, version: 4, tenantId: h.a.tenantId, siteId: site.id })]);
    const old = await h.database.db.tenant(h.a.tenantId, (tx) => loadSiteEdgeState(tx, h.a.tenantId, site.id));
    await published(h.a, site.id, "Fifth");
    expect([await projectSiteEdge(store, old), (await visit(host)).text.includes("Fifth")]).toEqual(["synced", true]);
  });

  it.each<[string, keyof typeof flags]>([
    ["pointer write fails", "pointerWritesFail"], ["pointer read hangs past timeout", "pointerReadsHang"],
    ["manifest write loses conflict", "manifestConflict"],
  ])("commits as pending when %s and catches up on sync", async (_label, flag) => {
    const [h, host] = [getH(), siteHostName()];
    const site = await createSite(h.a);
    await attach(h.a, site.id, host);
    await published(h.a, site.id, "Before");
    flags[flag] = true;
    const started = Date.now();
    let during: SiteReleaseResponse;
    try { during = await published(h.a, site.id, "After"); } finally { flags[flag] = false; }
    expect([during.edge, during.result.site.pointerVersion, (await visit(host)).text.includes("Before"),
      await sync(h.a, site.id), (await visit(host)).text.includes("After")])
      .toEqual(["pending", 2, true, oc({ edge: "synced", site: oc({ pointerVersion: 2 }) }), true]);
    if (flag === "pointerReadsHang") expect(Date.now() - started).toBeLessThan(SYNC_TIMEOUT_MS + 3_000);
  });

  it("replays during store outage, 503s fresh, guards host uniqueness/rebind/races, and isolates tenants/RLS/staff", async () => {
    const h = getH();
    const [a, b, host, host2, raceHost, key] = [await createSite(h.a), await createSite(h.b),
      siteHostName(), siteHostName(), siteHostName(), randomUUID()];
    const first = await pub(h.a, a.id, "Recorded", key);
    flags.down = true;
    try {
      const again = await pub(h.a, a.id, "Recorded", key);
      expect([again.status, relOf(again).result, relOf(again).edge]).toEqual([201, relOf(first).result, "pending"]);
      expectErr(await pub(h.a, a.id, "Fresh"), 503, "Unavailable");
    } finally { flags.down = false; }
    expect(await listReleases(h.a, a.id)).toHaveLength(1);

    await attach(h.a, a.id, host);
    await expect(attach(h.b, b.id, host)).rejects.toMatchObject({ code: "Conflict", details: { reason: "host_in_use" } });
    await expect(attach(h.a, a.id, "localhost")).rejects.toMatchObject({ code: "ValidationFailed" });
    const stale = await h.database.db.tenant(h.a.tenantId, (tx) => loadSiteEdgeState(tx, h.a.tenantId, a.id));
    const detached = await detach(h.a, a.id, `${host.toUpperCase()}.`);
    expect([detached.host, await retractHostPointer(store, detached), await projectSiteEdge(store, stale), (await visit(host)).status])
      .toEqual([host, true, "pending", 404]);
    await attach(h.b, b.id, host);
    await published(h.b, b.id, "Tenant B owns it");
    const page = await visit(host);
    expect([await projectSiteEdge(store, stale), await retractHostPointer(store, detached), page.status,
      page.text.includes("Tenant B owns it"), page.text.includes("Recorded")]).toEqual(["pending", true, 200, true, false]);

    await attach(h.a, a.id, host2);
    await published(h.a, a.id, "Tenant A forgot");
    const stale2 = await h.database.db.tenant(h.a.tenantId, (tx) => loadSiteEdgeState(tx, h.a.tenantId, a.id));
    await detach(h.a, a.id, host2);
    await attach(h.b, b.id, host2);
    await published(h.b, b.id, "Tenant B took over");
    expect([await projectSiteEdge(store, stale2), (await visit(host2)).text.includes("Tenant B took over")]).toEqual(["pending", true]);

    let attached!: () => void, release!: () => void;
    const [held, gate] = [new Promise<void>((r) => { attached = r; }), new Promise<void>((r) => { release = r; })];
    const tx1 = h.fixture.service(async (tx) => {
      await attachSiteHost(tx, { tenantId: h.a.tenantId, siteId: a.id, host: raceHost }, clock.now());
      attached();
      await gate;
      return detachSiteHost(tx, { tenantId: h.a.tenantId, siteId: a.id, host: raceHost });
    });
    await held;
    const tx2 = attach(h.b, b.id, raceHost);
    await new Promise((r) => setTimeout(r, 250));
    release();
    const det = (await tx1)!;
    await tx2;
    const row = await h.fixture.service((tx) =>
      tx.query<{ assignment: string }>("SELECT assignment FROM site_hosts WHERE host=$1", [raceHost]));
    expect(Number(row.rows[0]!.assignment)).toBeGreaterThan(det.assignment);
    await retractHostPointer(store, det);
    await published(h.b, b.id, "Tenant B after race");
    expect((await visit(raceHost)).text).toContain("Tenant B after race");

    const [hostA, hostB] = [siteHostName(), siteHostName()];
    await attach(h.a, a.id, hostA);
    await attach(h.b, b.id, hostB);
    const id = (await published(h.a, a.id, "Tenant A private")).result.release.id;
    await published(h.b, b.id, "Tenant B shop");
    expect([(await visit(hostA)).text.includes("Tenant A private"), (await visit(hostA)).text.includes("Tenant B"),
      (await visit(hostB)).text.includes("Tenant B shop")]).toEqual([true, false, true]);
    for (const [m, p] of [["GET", `/v1/sites/${a.id}`], ["GET", `/v1/sites/${a.id}/releases`],
      ["GET", `/v1/sites/${a.id}/releases/${id}`], ["POST", `/v1/sites/${a.id}/sync`]] as const)
      expect((await call(h.app, m, p, { token: h.b.token })).status).toBe(404);
    expect([403, 404]).toContain((await pub(h.b, a.id, "Hijack")).status);
    expect([403, 404]).toContain((await activate(h.b, a.id, id, id)).status);
    const bSites = siteListSchema.parse((await call(h.app, "GET", "/v1/sites", { token: h.b.token })).body).items;
    expect(bSites.map((i) => i.id)).not.toContain(a.id);

    for (const tbl of ["sites", "site_releases", "site_release_files", "site_pointers", "site_activations", "site_hosts"])
      expect(await h.fixture.b.run(async (tx) => (await tx.query(`SELECT 1 FROM ${tbl} WHERE tenant_id=$1`, [h.a.tenantId])).rowCount), tbl)
        .toBe(0);
    await expect(h.fixture.b.run((tx) => tx.query("UPDATE site_pointers SET release_id=release_id WHERE tenant_id=$1", [h.a.tenantId]))
      .then((r) => r.rowCount)).resolves.toBe(0);
    for (const [fn, sql, p] of [
      [h.fixture.a.run, "UPDATE site_releases SET entry='x'", []], [h.fixture.a.run, "DELETE FROM site_release_files", []],
      [h.fixture.service, "DELETE FROM site_activations", []],
      [h.fixture.a.run, "INSERT INTO site_hosts (tenant_id, host, site_id, created_at) VALUES ($1,'x.example.com',$2,now())",
        [h.a.tenantId, randomUUID()]],
    ] as const) await expect(fn((tx) => tx.query(sql, [...p]))).rejects.toMatchObject({ code: "42501" });

    const staff = await signedInMember(h.database, h.fixture, h.a.tenantId, "staff");
    for (const res of [await call(h.app, "GET", "/v1/sites", { token: staff.token }),
      await call(h.app, "POST", "/v1/sites", { token: staff.token, key: randomUUID(), body: { name: "Mine" } }),
      await pub(staff, a.id, "Staff edit"),
      await call(h.app, "POST", `/v1/sites/${a.id}/preview`, { token: staff.token, body: { spec: spec("x") } })])
      expect(res.status).toBe(403);
  });
});
