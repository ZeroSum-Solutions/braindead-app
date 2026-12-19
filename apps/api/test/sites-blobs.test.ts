// hub-access.md H-16, H-17 and plans.md PL-25 over HTTP.
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  siteBlobSchema, siteObjectKeys, sitePreviewSchema, siteRecordSchema,
  siteReleaseListSchema, siteReleaseResponseSchema, SITE_BLOB_MAX_BYTES, SITE_LIMITS, ValidationFailed,
} from "@zs/contracts";
import { assertSitePublishRoom, createKindSiteCompiler, plainSiteCompiler, SiteStoreUnavailable, type SiteCompiler } from "@zs/core";
import { signDevToken } from "../src/dev-token.js";
import { appOnDatabase, call, createApiHarness, NOW, SECRET, type ApiHarness, type TenantSetup } from "./helpers.js";
import {
  createSiteOps, createSwitchableStore, errorOf, expectErr, plainSpec, png, readRes, shaHex, stripDigests,
} from "./setup/t11-helpers.js";

const enc = new TextEncoder();
const fakeLinkpage: SiteCompiler = { async compile(spec, { blobs }) {
  if (typeof spec.avatar !== "string") throw new ValidationFailed("A link page needs an avatar");
  return { entry: "index.html", files: [
    { path: "index.html", mediaType: "text/html; charset=utf-8", bytes: enc.encode(`<h1>${String(spec.title)}</h1>`) },
    { path: "avatar.bin", mediaType: "application/octet-stream", bytes: await blobs.read(spec.avatar) },
  ] };
} };
const fakePublisher: SiteCompiler = { async compile(spec) {
  const bytes = enc.encode(`<p>${String(spec.recipe)}</p>`);
  return { entry: "index.html", files: [{ path: "index.html", mediaType: "text/html; charset=utf-8", bytes }] };
} };
const { memory, store, flags, reset } = createSwitchableStore();
let clockMs = Date.parse(NOW);
const [clock, DAY] = [{ now: () => new Date(clockMs) }, 24 * 3600 * 1000];
let h: ApiHarness;
const { createSite, mint, publish } = createSiteOps(() => h, store, clock);
beforeAll(async () => {
  h = await createApiHarness({ clock, activepieces: {},
    sites: { store, compiler: createKindSiteCompiler({ plain: plainSiteCompiler, publisher: fakePublisher, linkpage: fakeLinkpage }) } });
});
afterAll(async () => { await h?.close(); });
afterEach(() => { clockMs = Date.parse(NOW); reset(); });

const putRaw = (tok: string, sid: string, d: string, body: Uint8Array, base = "/v1/sites", type = "application/octet-stream", extra = {}) =>
  h.app.request(`${base}/${sid}/blobs/${d}`, { method: "PUT", headers: { Authorization: `Bearer ${tok}`, "Content-Type": type, ...extra },
    body: body as Uint8Array<ArrayBuffer> });
const member = async (t: TenantSetup, sid: string, b: Uint8Array, d = shaHex(b)) => readRes(await putRaw(t.token, sid, d, b));
const viaTok = async (s: string, sid: string, b: Uint8Array, d = shaHex(b)) => readRes(await putRaw(s, sid, d, b, "/automation/v1/sites"));
const bKey = (t: TenantSetup, d: string) => siteObjectKeys.blob(t.tenantId, d);
const nowTok = (t: TenantSetup) => signDevToken(SECRET, t, clock, 3600);
const pubAs = async (t: TenantSetup, sid: string, spec: unknown, k = randomUUID()) => publish({ token: await nowTok(t) }, sid, spec, k);
const relId = (r: { body: unknown }) => siteReleaseResponseSchema.parse(r.body).result.release.id;
const postJ = (p: string, token: string, body: unknown) => call(h.app, "POST", p, { token, key: randomUUID(), body });
const getJ = (p: string, token = h.a.token) => call(h.app, "GET", p, { token });

describe("blob routes, reader, kinds, outages & PL-25", () => {
  it("member & token uploads: dedupe, sniff, 4MiB cap, refusals, foreign 404, check order, revoke (H-16, X-16..X-18)", async () => {
    const [site, unnamed, theirs] = [await createSite(h.a, "Own"), await createSite(h.a, "Unnamed"), await createSite(h.b, "B")];
    const [bytes, big] = [png(), new Uint8Array(SITE_BLOB_MAX_BYTES + 1)];
    big.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const digest = shaHex(bytes);
    memory.resetLog();
    const first = await member(h.a, site.id, bytes);
    expect([first.status, siteBlobSchema.parse(first.body), memory.writes(), (await memory.get(bKey(h.a, digest)))?.body])
      .toEqual([201, { sha256: digest, bytes: bytes.length, mediaType: "image/png", created: true }, [bKey(h.a, digest)], bytes]);
    memory.resetLog();
    const again = await member(h.a, site.id, bytes);
    const dedupeWrites = memory.writes();
    const sniff = await readRes(await putRaw(h.a.token, site.id, digest, bytes, "/v1/sites", "text/html"));
    const gif = Uint8Array.from([...enc.encode("GIF89a"), ...randomBytes(16)]);
    const edge = await member(h.a, site.id, png(SITE_BLOB_MAX_BYTES));
    expect([again.status, siteBlobSchema.parse(again.body).created, dedupeWrites,
      sniff.status, siteBlobSchema.parse(sniff.body).mediaType,
      siteBlobSchema.parse((await member(h.a, site.id, gif)).body).mediaType, SITE_BLOB_MAX_BYTES,
      SITE_BLOB_MAX_BYTES < 4_500_000, SITE_BLOB_MAX_BYTES <= SITE_LIMITS.fileBytes, edge.status, siteBlobSchema.parse(edge.body).bytes])
      .toEqual([200, false, [], 200, "image/png", "image/gif", 4 * 1024 * 1024, true, true, 201, SITE_BLOB_MAX_BYTES]);
    memory.resetLog();
    const before = memory.keys();
    for (const [b, d, s] of [[png(), shaHex(png()), 400], [png(), "ABC", 400], [png(), shaHex(png()).toUpperCase(), 400],
      [new Uint8Array(0), shaHex(new Uint8Array(0)), 400],
      [enc.encode("<svg onload=alert(1)/>"), shaHex("<svg onload=alert(1)/>"), 400],
      [big, shaHex(big), 413]] as [Uint8Array, string, number][]) {
      const res = await member(h.a, site.id, b, d);
      if (s === 400) expectErr(res, 400, "ValidationFailed"); else expect(res.status).toBe(s);
    }
    const [foreign, unknown] = [await member(h.a, theirs.id, png()), await member(h.a, randomUUID(), png())];
    const unauth = await h.app.request(`/v1/sites/${site.id}/blobs/${digest}`, { method: "PUT", body: bytes as Uint8Array<ArrayBuffer> });
    expect([foreign.status, unknown.status, unknown.body, unauth.status, memory.writes(), memory.reads(), memory.keys()])
      .toEqual([404, 404, foreign.body, 401, [], [], before]);

    const [{ secret, token }, propose] = [await mint(["sites:publish"], [site.id]), await mint(["contacts:read"], [site.id])];
    const [tBytes, other] = [png(), png()];
    const tFirst = await putRaw(secret, site.id, shaHex(tBytes), tBytes, "/automation/v1/sites");
    expect([tFirst.status, tFirst.headers.get("cache-control"), siteBlobSchema.parse(await tFirst.json())])
      .toEqual([201, "no-store", expect.objectContaining({ created: true, mediaType: "image/png" })]);
    memory.resetLog();
    expect([(await viaTok(secret, site.id, tBytes)).status, memory.writes()]).toEqual([200, []]);
    const [f, u, n] = [await viaTok(secret, theirs.id, other),
      await viaTok(secret, unnamed.id, other), await viaTok(secret, randomUUID(), other)];
    expect([f.status, u.status, n.status, u.body, n.body]).toEqual([404, 404, 404, f.body, f.body]);
    for (const [sec, sid, b, d, st] of [[secret, site.id, png(), shaHex(png()), 400], [secret, site.id, big, shaHex(png()), 413],
      ["zsap1_forged", site.id, big, shaHex(png()), 401], [propose.secret, site.id, png(), shaHex(png()), 403],
      [secret, randomUUID(), png(), "nothex", 404],
      [secret, site.id, png(), "nothex", 400]] as [string, string, Uint8Array, string, number][])
      expect((await viaTok(sec, sid, b, d)).status).toBe(st);
    await postJ(`/v1/integrations/activepieces/tokens/${token.id}/revoke`, h.a.token, {});
    expect([(await viaTok(secret, site.id, png())).status, memory.writes()]).toEqual([401, []]);
  });

  it("X-17 reader isolation, traversal, kinds, outage replay/503, unwired adapters, false length, key reuse", async () => {
    const [mine, a2, theirs] = [await createSite(h.a, "Reader"), await createSite(h.a, "K2"), await createSite(h.b, "B")];
    const [bytes, { secret }] = [png(), await mint(["sites:publish"], [mine.id])];
    const digest = shaHex(bytes);
    expect((await member(h.b, theirs.id, bytes)).status).toBe(201);
    memory.resetLog();
    const [named, nobody] = [await publish(h.a, mine.id, { kind: "linkpage", title: "Me", avatar: digest }),
      await publish(h.a, mine.id, { kind: "linkpage", title: "Me", avatar: shaHex(png()) })];
    expect([named.status, nobody.status, errorOf(named).code, stripDigests(nobody.body),
      (await postJ(`/v1/sites/${mine.id}/preview`, h.a.token, { spec: { kind: "linkpage", title: "Me", avatar: digest } })).status,
      memory.reads().includes(bKey(h.a, digest))]).toEqual([400, 400, "ValidationFailed", stripDigests(named.body), 400, true]);
    const sendTok = (p: string, avatar: string) => call(h.app, "POST", `/automation/v1/sites/${mine.id}/${p}`,
      { headers: { Authorization: `Bearer ${secret}` }, key: randomUUID(), body: { spec: { kind: "linkpage", title: "Me", avatar } } });
    const [tn, tno] = [await sendTok("releases", digest), await sendTok("releases", shaHex(png()))];
    expect([tn.status, tno.status, stripDigests(tn.body), (await sendTok("preview", digest)).status,
      memory.reads().filter((k) => k.startsWith(`t/${h.b.tenantId}/`)), memory.writes(),
      siteRecordSchema.parse((await getJ(`/v1/sites/${mine.id}`)).body).currentReleaseId,
      siteReleaseListSchema.parse((await getJ(`/v1/sites/${mine.id}/releases`)).body).items])
      .toEqual([400, 400, stripDigests(tno.body), 400, [], [], null, []]);
    memory.resetLog();
    for (const avatar of [`../${h.b.tenantId}/blobs/${shaHex(png())}`,
      `t/${h.b.tenantId}/blobs/${shaHex(png())}`, "", shaHex(png()).toUpperCase()])
      expect((await publish(h.a, mine.id, { kind: "linkpage", title: "Me", avatar })).status).toBe(400);
    expect(memory.reads()).toEqual([]);

    const [lpBytes, key] = [png(300), randomUUID()];
    const lpSpec = { kind: "linkpage", title: "Me", avatar: shaHex(lpBytes) };
    expect((await member(h.a, mine.id, lpBytes)).status).toBe(201);
    const rel = await publish(h.a, mine.id, lpSpec, key);
    const prev = sitePreviewSchema.parse((await postJ(`/v1/sites/${mine.id}/preview`, h.a.token, { spec: lpSpec })).body);
    expect([rel.status, prev.files.find((f) => f.path === "avatar.bin"), prev.digest]).toEqual([201,
      expect.objectContaining({ sha256: shaHex(lpBytes), bytes: 300 }), siteReleaseResponseSchema.parse(rel.body).result.release.digest]);
    expect([(await publish(h.a, mine.id, { recipe: "from the publisher" })).status,
      sitePreviewSchema.parse((await postJ(`/v1/sites/${mine.id}/preview`, h.a.token, { spec: { recipe: "x" } })).body).entryHtml,
      (await publish(h.a, mine.id, plainSpec("Plain"))).status]).toEqual([201, "<p>x</p>", 201]);
    for (const kind of ["recipe", "", "Plain", 7, null, ["plain"], { kind: "plain" }])
      expectErr(await publish(h.a, mine.id, { kind, title: "x" }), 400, "ValidationFailed");

    flags.down = true;
    memory.resetLog();
    expect([(await publish(h.a, mine.id, lpSpec, key)).status, relId(await publish(h.a, mine.id, lpSpec, key)), memory.reads()])
      .toEqual([201, relId(rel), []]);
    expectErr(await publish(h.a, mine.id, { ...lpSpec, title: "Other" }, key), 409, "Conflict", "idempotency_key_reused");
    const fresh = await publish(h.a, mine.id, lpSpec);
    expect([fresh.status, fresh.headers.get("retry-after") !== null,
      (await postJ(`/v1/sites/${mine.id}/preview`, h.a.token, { spec: lpSpec })).status]).toEqual([503, true, 503]);
    const reported: unknown[] = [];
    const repApp = appOnDatabase(h.database.db, { clock, onError: (e) => reported.push(e),
      sites: { store, compiler: createKindSiteCompiler({ plain: plainSiteCompiler, publisher: fakePublisher, linkpage: fakeLinkpage }) } });
    expect([(await call(repApp, "POST", `/v1/sites/${mine.id}/preview`, { token: h.a.token, body: { spec: lpSpec } })).status,
      reported[0] instanceof SiteStoreUnavailable]).toEqual([503, true]);
    flags.down = false;
    const bare = appOnDatabase(h.database.db, { clock, sites: { store, compiler: createKindSiteCompiler({ plain: plainSiteCompiler }) } });
    const sendBare = (s: unknown) =>
      call(bare, "POST", `/v1/sites/${mine.id}/releases`, { token: h.a.token, key: randomUUID(), body: { spec: s } });
    const lp = await sendBare({ kind: "linkpage", title: "Me", avatar: shaHex(png()) });
    expect([lp.status, JSON.stringify(lp.body), (await sendBare({ recipe: "x" })).status, (await sendBare(plainSpec("Ok"))).status])
      .toEqual([400, expect.stringMatching(/not available/), 400, 201]);

    const [big, same] = [new Uint8Array(SITE_BLOB_MAX_BYTES + 1), png()];
    big.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    memory.resetLog();
    const falseLen = { "Content-Length": "100" };
    expect([(await putRaw(h.a.token, mine.id, shaHex(big), big, "/v1/sites", "application/octet-stream", falseLen)).status,
      (await putRaw(secret, mine.id, shaHex(big), big, "/automation/v1/sites", "application/octet-stream", falseLen)).status,
      memory.writes()]).toEqual([413, 413, []]);
    const sameD = shaHex(same);
    expect([(await member(h.a, mine.id, same)).status, (await member(h.b, theirs.id, same)).status, memory.writes().sort(),
      bKey(h.a, sameD) === bKey(h.b, sameD)]).toEqual([201, 201, [bKey(h.a, sameD), bKey(h.b, sameD)].sort(), false]);
    const k2 = randomUUID();
    expect((await publish(h.a, mine.id, plainSpec("First"), k2)).status).toBe(201);
    memory.resetLog();
    const reusedSite = await publish(h.a, a2.id, plainSpec("Other", [{ heading: "H", body: randomUUID() }]), k2);
    expect([reusedSite.status, memory.writes(), memory.reads()])
      .toEqual([409, [], []]);
  });

  it("PL-25: enforces 20/24h free-tier cap across sites/tokens/DST, replay/rollback/paid/grant/race/read-only", async () => {
    const sql = (t: string, p: unknown[]) => h.database.pool.query(t, p);
    const clear = (t: TenantSetup) => sql("DELETE FROM tenant_plans WHERE tenant_id=$1", [t.tenantId]);
    const free = (t: TenantSetup) => sql(
      `INSERT INTO tenant_plans (tenant_id, free_tier, created_at, updated_at) VALUES ($1, true, now(), now())
      ON CONFLICT (tenant_id) DO UPDATE SET free_tier=true, plan=NULL, plan_interval=NULL, status='none'`, [t.tenantId]);
    const inWin = async (t: TenantSetup) => (await sql(
      "SELECT count(*)::int AS used FROM site_releases WHERE tenant_id=$1 AND created_at > $2::timestamptz - interval '1 day'",
      [t.tenantId, new Date(clockMs)])).rows[0]!.used as number;
    const [site, oneA, twoA, zoneSite] = [await createSite(h.b, "B"), await createSite(h.a, "C1"),
      await createSite(h.a, "C2"), await createSite(h.a, "Z")];
    const [r1, r2, filler, keyed] = [await createSite(h.b, "R1"), await createSite(h.b, "R2"), await createSite(h.b, "F"), randomUUID()];
    const first = await pubAs(h.b, site.id, plainSpec("Release 0"), keyed);
    for (let n = 1; n < 20; n += 1) expect((await pubAs(h.b, site.id, plainSpec(`Release ${n}`))).status).toBe(201);
    await free(h.b);
    memory.resetLog();
    expect([expectErr(await pubAs(h.b, site.id, plainSpec("Release 20")), 409, "Conflict", "plan_limit").details, memory.writes()])
      .toEqual([{ reason: "plan_limit", resource: "sitePublishesPerDay", limit: 20, used: 20 }, []]);
    const curId = siteRecordSchema.parse((await getJ(`/v1/sites/${site.id}`, await nowTok(h.b))).body).currentReleaseId;
    const rb = await postJ(`/v1/sites/${site.id}/releases/${relId(first)}/activate`, await nowTok(h.b),
      { expectedCurrentReleaseId: curId });
    expect([relId(await pubAs(h.b, site.id, plainSpec("Release 0"), keyed)), rb.status])
      .toEqual([relId(first), 200]);
    const { secret } = await mint(["sites:publish"], [site.id], h.b);
    expectErr(await call(h.app, "POST", `/automation/v1/sites/${site.id}/releases`,
      { headers: { Authorization: `Bearer ${secret}` }, key: randomUUID(), body: { spec: plainSpec("Release 20") } }),
    409, "Conflict", "plan_limit");
    clockMs += DAY / 2;
    expect((await pubAs(h.b, site.id, plainSpec("Release 20"))).status).toBe(409);
    clockMs += DAY / 2;
    expect((await pubAs(h.b, site.id, plainSpec("Release 20"))).status).toBe(201);
    clockMs = Date.parse(NOW);
    for (const [q, st] of [
      ["UPDATE tenant_plans SET free_tier=false, plan='solo', plan_interval='month', status='active' WHERE tenant_id=$1", 201],
      ["UPDATE tenant_plans SET plan=NULL, plan_interval=NULL, status='none', free_tier=true WHERE tenant_id=$1", 409],
      [`UPDATE tenant_plans SET granted_plan='pro', granted_until=NULL, grant_note='t', granted_at=now(), granted_by='t'
        WHERE tenant_id=$1`, 201],
      ["DELETE FROM tenant_plans WHERE tenant_id=$1", 201],
    ] as [string, number][]) { await sql(q, [h.b.tenantId]); expect((await pubAs(h.b, site.id, plainSpec("Plan"))).status).toBe(st); }

    clockMs = Date.parse(NOW) + 2 * DAY;
    try {
      for (let n = 0; n < 20; n += 1) expect((await pubAs(h.a, n % 2 ? oneA.id : twoA.id, plainSpec(`A ${n}`))).status).toBe(201);
      await free(h.a);
      expect([(await pubAs(h.a, oneA.id, plainSpec("O"))).status, (await pubAs(h.a, twoA.id, plainSpec("O"))).status,
        (await pubAs(h.b, site.id, plainSpec("B"))).status]).toEqual([409, 409, 201]);
    } finally { await clear(h.a); }
    clockMs = Date.parse(NOW) + 5 * DAY;
    try {
      for (let n = 0; n < 19; n += 1) expect((await pubAs(h.b, filler.id, plainSpec(`F ${n}`))).status).toBe(201);
      await free(h.b);
      const race = await Promise.all([pubAs(h.b, r1.id, plainSpec("A")), pubAs(h.b, r2.id, plainSpec("B"))]);
      const pic = png();
      expect([race.map((r) => r.status).sort(), await inWin(h.b),
        (await readRes(await putRaw(await nowTok(h.b), r1.id, shaHex(pic), pic))).status, await inWin(h.b)])
        .toEqual([[201, 409], 20, 201, 20]);
      await sql("UPDATE tenant_plans SET read_only_after=$2 WHERE tenant_id=$1", [h.b.tenantId, new Date(clockMs - 1000)]);
      expectErr(await pubAs(h.b, r1.id, plainSpec("Lapsed")), 409, "Conflict", "plan_limit");
      await sql("UPDATE tenant_plans SET free_tier=false, plan='solo', plan_interval='month', status='canceled' WHERE tenant_id=$1",
        [h.b.tenantId]);
      expectErr(await pubAs(h.b, r1.id, plainSpec("RO")), 409, "Conflict", "plan_read_only");
    } finally { await clear(h.b); }
    const pubAt = Date.parse("2027-03-13T10:45:00Z");
    for (let n = 0; n < 20; n += 1)
      await sql(`INSERT INTO site_releases (tenant_id, id, site_id, number, spec, entry, digest, file_count, total_bytes,
        created_by, created_at) VALUES ($1,$2,$3,$4,'{}'::jsonb,'index.html',$5,1,1,$6,$7)`,
      [h.a.tenantId, randomUUID(), zoneSite.id, 1000 + n, "a".repeat(64), h.a.actorId, new Date(pubAt)]);
    await free(h.a);
    try {
      for (const zone of ["UTC", "America/Los_Angeles", "Pacific/Auckland"])
        await expect(h.database.db.tenant(h.a.tenantId, async (tx) => {
          await tx.query(`SET LOCAL TIME ZONE '${zone}'`);
          await assertSitePublishRoom(tx, h.a.tenantId, new Date("2027-03-14T10:15:00Z"));
        }), zone).rejects.toMatchObject({ details: { reason: "plan_limit", used: 20 } });
      await h.database.db.tenant(h.a.tenantId, async (tx) => {
        await tx.query("SET LOCAL TIME ZONE 'America/Los_Angeles'");
        await assertSitePublishRoom(tx, h.a.tenantId, new Date(pubAt + DAY));
      });
    } finally { await clear(h.a); }
  });
});
