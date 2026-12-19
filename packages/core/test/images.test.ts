// Image port (image-port.md IM-1..IM-23) with fake adapter, injected clock and two tenants.
import { randomUUID } from "node:crypto";
import { crc32, deflateSync } from "node:zlib";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { idempotencyKeySchema, mediaObjectKeys, type MemberRole } from "@zs/contracts";
import {
  createFakeImageWorkflowPort, createImageWorker, createImageWorkflowPort, createMemorySiteStore, findAllowedModel,
  IMAGE_MODEL_ALLOWLIST, imagePrice, isForbiddenModel, isSafeWeightsFile, memberDispatch, NON_COMMERCIAL_LICENSE,
  parseImageConfig, sha256Hex, type FakeImageWorkflowPort, type SiteCompiler,
} from "../src/index.js";
import { directDispatch } from "../src/edge/session.js";
import { imageActorId, imageWorkerAuthorize } from "../src/images/worker.js";
import { decodePng } from "../src/images/png.js";
import { createTestEnv, DAY_MS, rgbaPng, type TestEnv } from "./kit.js";

const START = Date.parse("2026-10-23T09:00:00.000Z");
const store = createMemorySiteStore(), siteStore = createMemorySiteStore();
const config = parseImageConfig({ environment: "test", adapter: "fake" });
const prices = { background_remove: 10, studio_background_swap: 25, upscale_2k: 30 };
const compiler: SiteCompiler = { async compile(spec) {
  const imgs = (spec.images as string[] | undefined) ?? [];
  return { entry: "index.html", files: [
    { path: "index.html", mediaType: "text/html; charset=utf-8", bytes: new TextEncoder().encode("<h1>Ring</h1>") },
    ...imgs.map((b, i) => ({ path: `img/${i}.png`, mediaType: "image/png", bytes: new Uint8Array(Buffer.from(b, "base64")) })),
  ] };
} };

let env: TestEnv, ownerA: string, ownerB: string, memberA: string, port: FakeImageWorkflowPort, photoSeed = 1;
const imgDeps = () => ({ images: { store, config }, sites: { store: siteStore, compiler } });
const s = (t = env.a, a = ownerA) => env.session(t, a, imgDeps());
const worker = (over: { store?: typeof store; port?: FakeImageWorkflowPort } = {}) => createImageWorker({
  service: env.service, db: env.database.db, store: over.store ?? store, port: over.port ?? port,
  config, clock: env.clock, generateId: randomUUID, report: () => undefined,
});
const upload = async (t = env.a, a = ownerA, b = rgbaPng(photoSeed++)) =>
  (await s(t, a).uploadMediaAsset(b, "image/png", randomUUID())).result;
const swap = (id: string, bg = "warm marble") =>
  ({ sourceAssetId: id, preset: "studio_background_swap", params: { backgroundDescription: bg } });
const bgRem = (id: string) => ({ sourceAssetId: id, preset: "background_remove", params: {} });
const gen = async (body: object, t = env.a, a = ownerA) => (await s(t, a).generateImageVariant(body, randomUUID())).result;
const variant = (id: string) => env.one("SELECT * FROM image_variants WHERE id=$1", [id]);
const r = async (p: Promise<unknown>, code: string, reason?: string) =>
  expect(p).rejects.toMatchObject({ code, ...(reason ? { details: { reason } } : {}) });
const wallet = (t = env.a) =>
  env.one<{ balance: string; reserved: string }>("SELECT balance, reserved FROM wallets WHERE tenant_id=$1", [t]);
const capCount = (t = env.a) => env.count("SELECT 1 FROM wallet_ledger WHERE tenant_id=$1 AND kind='capture'", [t]);
const resv = async (id: string) => (await env.rows<{ status: string }>(
  "SELECT status FROM wallet_reservations WHERE job_kind='image_job' AND job_id=$1", [id]))[0]?.status;
const expectVar = async (id: string, status: string, r?: string, resvSt?: string) => {
  expect(await variant(id)).toMatchObject({ status, ...(r ? { failure_reason: r } : {}) });
  if (resvSt) expect(await resv(id)).toBe(resvSt);
};
const stagedBytes = async (r: Record<string, any>) => (await store.get(mediaObjectKeys.staging(r.tenant_id, r.id, r.sha256)))!.body;
const approve = async (id: string, sha256: string) => {
  const p = await s().requestApproval({ action: { actionType: "media.variant.approve", target: { type: "media_variant", id },
    payload: { variantId: id, sha256 } }, summary: "Use photo", expiresInMinutes: 43_200 }, randomUUID());
  return s().approveApproval(p.result.id, {}, randomUUID());
};
const stagedVar = async (preset: "background_remove" | "studio_background_swap" = "background_remove") => {
  const src = await upload();
  const q = await gen(preset === "background_remove" ? bgRem(src.id) : swap(src.id, `staged ${photoSeed}`));
  await worker().runOnce();
  const row = await variant(q.id);
  expect(row.status).toBe("staged");
  return row;
};
const chunk = (type: string, body: Buffer) => {
  const out = Buffer.alloc(12 + body.length);
  out.writeUInt32BE(body.length, 0); out.write(type, 4, "ascii"); body.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + body.length)), 8 + body.length);
  return out;
};

beforeAll(async () => {
  env = await createTestEnv("2026-10-23T09:00:00.000Z");
  ownerA = (await env.addMember(env.a, "owner")).userId;
  ownerB = (await env.addMember(env.b, "owner")).userId;
  memberA = (await env.addMember(env.a, "staff")).userId;
  await env.credit(env.a, 1_000);
});
afterAll(async () => { await env?.close(); });
beforeEach(() => { env.setNow(START); port = createFakeImageWorkflowPort(); });

describe("image port (IM-3..IM-23)", () => {
  it("runs upload -> generate -> approve -> promote -> publish and isolates tenants", async () => {
    const owner = s(), ring = rgbaPng(100);
    const profilesBefore = await env.rows("SELECT to_jsonb(b) AS row FROM business_profiles b WHERE tenant_id=$1", [env.a]);
    const first = (await owner.uploadMediaAsset(ring, "image/png", randomUUID())).result;
    expect((await owner.uploadMediaAsset(ring, "image/png", randomUUID())).result.id).toBe(first.id);
    expect(first).toMatchObject({ contentType: "image/png", width: 24, height: 24, origin: "upload", variantId: null });
    expect(await env.count("SELECT 1 FROM media_assets WHERE tenant_id=$1 AND sha256=$2", [env.a, first.sha256])).toBe(1);
    await r(owner.generateImageVariant({ ...swap(first.id), params: { backgroundDescription: "marble", modelId: "flux-1-dev" } },
      randomUUID()), "ValidationFailed");
    expect(await env.count("SELECT 1 FROM image_variants WHERE tenant_id=$1", [env.a])).toBe(0);

    const q = await gen(swap(first.id)), before = await wallet();
    expect(q).toMatchObject({ status: "queued", priceMinor: 20, currency: "usd" });
    await worker().runOnce();
    const staged = await variant(q.id);
    expect(staged).toMatchObject({ status: "staged", adapter: "fake", model_id: "fake-matte-v1",
      prompt_text: "Studio product photo background: warm marble", staged_at: new Date(START),
      expires_at: new Date(START + 14 * DAY_MS), sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      matte_sha256: expect.stringMatching(/^[0-9a-f]{64}$/), background_sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    const cap = await env.one<{ amount: string }>("SELECT amount FROM wallet_ledger WHERE tenant_id=$1 AND kind='capture'", [env.a]);
    expect([port.calls.length, Number(cap.amount), Number((await wallet()).balance), Number((await wallet()).reserved), await resv(q.id)])
      .toEqual([1, -20, Number(before.balance) - 20, 0, "captured"]);
    await worker().runOnce();
    expect([port.calls.length, await capCount()]).toEqual([1, 1]);

    port.alterProductPixelNext();
    const alt = await gen(swap(first.id, "dark slate"));
    await worker().runOnce();
    await expectVar(alt.id, "failed", "product_pixels_changed", "released");
    expect([await capCount(), Number((await wallet()).reserved),
      store.keys().filter((k) => k.startsWith(mediaObjectKeys.stagingPrefix(env.a, alt.id)))]).toEqual([1, 0, []]);

    const site = (await owner.createSite({ name: "Main" }, randomUUID())).result;
    const b64 = Buffer.from(await stagedBytes(staged)).toString("base64");
    await r(owner.publishSite(site.id, { spec: { images: [b64] } }, randomUUID()), "Conflict", "image_not_approved");
    expect((await approve(q.id, staged.sha256)).execution.result).toMatchObject({ status: "approved" });
    await worker().runOnce();
    await expectVar(q.id, "promoted");
    const asset = await env.one("SELECT * FROM media_assets WHERE tenant_id=$1 AND sha256=$2", [env.a, staged.sha256]);
    expect(asset).toMatchObject({ origin: "variant", variant_id: q.id, content_type: "image/png", width: 24, height: 24 });
    expect(await store.head(mediaObjectKeys.asset(env.a, staged.sha256))).not.toBeNull();
    expect(await env.count("SELECT 1 FROM source_records WHERE tenant_id=$1 AND subject_type='media_asset' "
      + "AND subject_id=$2 AND source='image_variant'", [env.a, asset.id])).toBe(1);
    expect((await owner.publishSite(site.id, { spec: { images: [b64] } }, randomUUID())).result.release.fileCount).toBe(2);

    await r(memberDispatch(env.deps(imgDeps()), { tenantId: env.a, actorId: ownerA })({
      actionType: "media.variant.approve", target: { tenantId: env.a, type: "media_variant", id: q.id },
      payload: { variantId: q.id, sha256: staged.sha256 }, approvalReference: { tenantId: env.a, id: randomUUID() },
      idempotencyKey: randomUUID(),
    }), "TenantDenied");
    const lateRow = await stagedVar("studio_background_swap");
    env.setNow(START + 14 * DAY_MS);
    await r(approve(lateRow.id, lateRow.sha256), "Conflict", "variant_expired");
    await expectVar(lateRow.id, "staged");
    expect(await env.rows("SELECT to_jsonb(b) AS row FROM business_profiles b WHERE tenant_id=$1", [env.a])).toEqual(profilesBefore);
    expect(await env.database.db.tenant(env.b, async (tx) => ({
      v: (await tx.query("SELECT id FROM image_variants WHERE id=$1", [q.id])).rows,
      a: (await tx.query("SELECT id FROM media_assets WHERE id=$1", [first.id])).rows,
    }))).toEqual({ v: [], a: [] });
    expect(await s(env.b, ownerB).listImageVariants()).toEqual({ items: [] });
  });

  it.each([
    ["model_not_allowed", true, (p: FakeImageWorkflowPort) => p.useModelId("background_remove", "FLUX.1-dev")],
    ["insufficient_funds", false, () => undefined],
  ])("fails %s before reserving or calling adapter", async (reason, isA, arrange) => {
    arrange(port);
    const [t, actor] = isA ? [env.a, ownerA] : [env.b, ownerB], held = isA ? await wallet() : null;
    const q = await gen(bgRem((await upload(t, actor)).id), t, actor);
    await worker().runOnce();
    await expectVar(q.id, "failed", reason);
    expect([port.calls.length, await resv(q.id)]).toEqual([0, undefined]);
    if (held) expect(await wallet()).toEqual(held);
  });

  it.each([
    ["digest_mismatch", (p: FakeImageWorkflowPort) => p.corruptDigestNext()],
    ["matte_invalid", (p: FakeImageWorkflowPort) => p.matteNext("empty")],
    ["matte_invalid", (p: FakeImageWorkflowPort) => p.matteNext("full")],
    ["size_changed", (p: FakeImageWorkflowPort) => p.resizeNext()],
    ["adapter_error", (p: FakeImageWorkflowPort) => p.failNext()],
    ["product_pixels_changed", (p: FakeImageWorkflowPort) => p.alterProductPixelNext("partial")],
  ])("fails %s and releases hold", async (reason, arrange) => {
    arrange(port);
    const before = await wallet(), q = await gen(swap((await upload()).id, `case ${reason}`));
    await worker().runOnce();
    expect(await variant(q.id)).toMatchObject({ status: "failed", failure_reason: reason, sha256: null });
    expect([await resv(q.id), await wallet()]).toEqual(["released", before]);
  });

  it("handles expiry, upscale, timeouts/lookup/store retry, PNG tRNS, forged header, guard and allowlist/config", async () => {
    const expRow = await stagedVar();
    env.setNow(START + 14 * DAY_MS + 1_000);
    await worker().runOnce();
    await expectVar(expRow.id, "expired");
    expect(await store.head(mediaObjectKeys.staging(env.a, expRow.id, expRow.sha256))).toBeNull();
    await r(approve(expRow.id, expRow.sha256), "Conflict", "variant_expired");

    const src = await upload(), up = await gen({ sourceAssetId: src.id, preset: "upscale_2k", params: {} });
    await worker().runOnce();
    expect(await variant(up.id)).toMatchObject({ status: "staged", model_id: "fake-upscale-v1", matte_sha256: null });
    expect(await resv(up.id)).toBe("captured");

    const beforeCalls = port.calls.length;
    port.timeoutNext("v-1");
    const u1 = await gen(swap(src.id, "u1"));
    await worker().runOnce();
    expect(await variant(u1.id)).toMatchObject({ status: "running", provider_job_id: "v-1" });
    await worker().runOnce();
    expect([port.calls.length, port.lookups.includes("v-1"), (await variant(u1.id)).status]).toEqual([beforeCalls + 1, true, "running"]);
    port.settleLookup("v-1", "done");
    await worker().runOnce();
    await expectVar(u1.id, "staged", undefined, "captured");

    for (const [tag, settle, final] of [["v-2", false, "held"], ["v-3", true, "released"]] as const) {
      port.timeoutNext(tag);
      const u = await gen(swap(src.id, tag));
      await worker().runOnce();
      if (settle) port.settleLookup(tag, "failed"); else env.advance(config.outcomeWaitMs + 1_000);
      await worker().runOnce();
      await expectVar(u.id, "failed", settle ? "adapter_error" : "outcome_unknown", final);
    }

    const retry = await gen(swap(src.id, "store-retry"));
    await worker({ store: Object.assign(Object.create(store), { put: async () => { throw new Error("down"); } }) }).runOnce();
    expect(await variant(retry.id)).toMatchObject({ status: "running", provider_job_id: expect.stringMatching(/^fake-job-/) });
    await worker().runOnce();
    await expectVar(retry.id, "staged");

    const hdrOnly = { ...port, runPreset: async (i: Parameters<typeof port.runPreset>[0]) => {
      const o = await port.runPreset(i), b = o.bytes.slice(0, 33);
      return { ...o, bytes: b, sha256: sha256Hex(b) };
    } } as typeof port;
    const badUp = await gen({ sourceAssetId: src.id, preset: "upscale_2k", params: {} });
    await worker({ port: hdrOnly }).runOnce();
    await expectVar(badUp.id, "failed", "output_invalid", "released");

    const trns = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk("IHDR", Buffer.from([0, 0, 0, 2, 0, 0, 0, 1, 8, 2, 0, 0, 0])), chunk("tRNS", Buffer.from([0, 10, 0, 20, 0, 30])),
      chunk("IDAT", deflateSync(Buffer.from([0, 10, 20, 30, 200, 100, 50]))), chunk("IEND", Buffer.alloc(0))]);
    expect([decodePng(trns).rgba[3], decodePng(trns).rgba[7]]).toEqual([0, 255]);
    const owner = s(), badUploads = [[rgbaPng(31).slice(0, 40), "image/png"], [new TextEncoder().encode("<svg/>"), "image/png"],
      [rgbaPng(7), "image/jpeg"], [rgbaPng(7), "image/svg+xml"], [new Uint8Array(0), "image/png"]] as const;
    for (const [b, ct] of badUploads) await r(owner.uploadMediaAsset(b, ct, randomUUID()), "ValidationFailed");
    const q = await gen(bgRem(src.id));
    await env.service((tx) => tx.query("UPDATE image_variants SET status='running' WHERE id=$1", [q.id]));
    await expect(directDispatch(env.deps(imgDeps()), env.a, imageActorId(env.a), imageWorkerAuthorize)({
      actionType: "media.variant.fail", target: { tenantId: env.a, type: "media_variant", id: q.id },
      payload: { variantId: q.id, reason: "insufficient_funds", providerJobId: null, expectStatus: "queued" },
      approvalReference: { tenantId: env.a, id: randomUUID() }, idempotencyKey: randomUUID(),
    } as never)).rejects.toMatchObject({ code: "Conflict", details: { reason: "variant_changed" } });
    expect(() => worker({ port: Object.create(port, { adapter: { value: "kie" } }) })).toThrow();

    const viewer = await env.addMember(env.a, "viewer" as MemberRole).catch(() => null);
    if (viewer) await r(s(env.a, viewer.userId).uploadMediaAsset(rgbaPng(8), "image/png", randomUUID()), "TenantDenied");
    await r(owner.generateImageVariant(bgRem((await upload(env.b, ownerB)).id), randomUUID()), "NotFound");
    const k = randomUUID(), f1 = await owner.generateImageVariant(bgRem(src.id), k);
    expect((await owner.generateImageVariant(bgRem(src.id), k)).result.id).toBe(f1.result.id);

    for (const e of IMAGE_MODEL_ALLOWLIST) {
      expect([isForbiddenModel(e.modelId), NON_COMMERCIAL_LICENSE.test(e.license)]).toEqual([false, false]);
      if (!e.verified) expect(findAllowedModel(e.adapter, e.modelId)).toBeNull();
    }
    for (const bad of ["FLUX.1-dev", "flux-dev", "FLUX.1-Fill-dev", "FLUX.1-Redux-dev", "FLUX.2-dev", "RMBG-1.4"])
      expect(isForbiddenModel(bad)).toBe(true);
    expect([findAllowedModel("fake", "FLUX.1-dev"), findAllowedModel("kie", "fake-matte-v1")]).toEqual([null, null]);
    expect(findAllowedModel("fake", "fake-matte-v1")).not.toBeNull();
    expect([isSafeWeightsFile("model.safetensors"),
      ...["ckpt", "pt", "pth", "bin", "pkl"].map((x) => isSafeWeightsFile(`m.${x}`))]).toEqual([true, false, false, false, false, false]);
    for (const cfg of [
      { environment: "production", adapter: "higgsfield" }, { environment: "production", adapter: "fake" },
      { environment: "production", adapter: "comfyui" }, { environment: "test", adapter: "kie", prices },
      { environment: "production", adapter: "kie", prices, extra: 1 }, { environment: "production", adapter: "kie" },
      { environment: "development", adapter: "fake" }, { environment: "production", adapter: "fal", prices: { ...prices, upscale_2k: 0 } },
    ]) expect(() => parseImageConfig(cfg)).toThrow();
    expect(imagePrice(parseImageConfig({ environment: "production", adapter: "kie", prices, currency: "eur" }), "upscale_2k"))
      .toEqual({ priceMinor: 30, currency: "eur" });
    const pd = { fetch: (() => { throw new Error("no net"); }) as unknown as typeof fetch, clock: env.clock, sleep: async () => undefined };
    const kie = parseImageConfig({ environment: "production", adapter: "kie", prices });
    const fal = parseImageConfig({ environment: "production", adapter: "fal", prices });
    for (const [c, d, re] of [
      [kie, pd, /API key/], [fal, { ...pd, apiKey: "" }, /API key/], [fal, { ...pd, apiKey: "k" }, /vendor costs/],
    ] as const) expect(() => createImageWorkflowPort(c, d)).toThrow(re);
    expect([createImageWorkflowPort(config, pd).adapter, idempotencyKeySchema.safeParse("image-job:a:stage").success,
      idempotencyKeySchema.safeParse("IMAGE-JOB:a").success, idempotencyKeySchema.safeParse("image-jobs-ok").success])
      .toEqual(["fake", false, false, true]);
  });

  it("handles reject/sweep >100, content read isolation, digest check and approval request flow", async () => {
    const owner = s(), row = await stagedVar();
    await r(owner.rejectImageVariant(row.id, { sha256: "0".repeat(64) }, randomUUID()), "Conflict", "variant_changed");
    env.setNow(START + 60_000);
    const rej = (await owner.rejectImageVariant(row.id, { sha256: row.sha256 }, randomUUID())).result;
    expect(rej).toMatchObject({ status: "rejected", rejectedAt: new Date(START + 60_000).toISOString(), sha256: row.sha256 });
    expect(await env.rows("SELECT payload FROM outbox WHERE tenant_id=$1 AND event_type='media.variant.rejected' "
      + "AND payload->>'variantId'=$2", [env.a, row.id])).toEqual([{ payload: { variantId: row.id, sha256: row.sha256 } }]);
    env.advance(60_000);
    expect((await owner.rejectImageVariant(row.id, { sha256: row.sha256 }, randomUUID())).result).toEqual(rej);
    expect(await resv(row.id)).toBe("captured");
    await worker().runOnce();
    expect(await store.head(mediaObjectKeys.staging(env.a, row.id, row.sha256))).toBeNull();
    await r(approve(row.id, row.sha256), "Conflict", "variant_not_staged");
    await r(owner.readImageVariantContent(row.id), "NotFound");

    const src = await upload();
    const ids = Array.from({ length: 101 }, () => randomUUID());
    const shas = ids.map((id) => sha256Hex(new TextEncoder().encode(`rej ${id}`)));
    await env.service(async (tx) => {
      await tx.query("INSERT INTO image_variants (tenant_id,id,source_asset_id,source_sha256,preset,params,price_minor,"
        + "currency,created_by,created_at) SELECT $1, x.id, $2, $3, 'background_remove', '{}', 10, 'usd', $4, $5 "
        + "FROM unnest($6::uuid[]) AS x(id)", [env.a, src.id, src.sha256, ownerA, new Date(START - DAY_MS), ids]);
      await tx.query("UPDATE image_variants SET status='running' WHERE tenant_id=$1 AND id=ANY($2::uuid[])", [env.a, ids]);
      await tx.query("UPDATE image_variants AS v SET status='staged', staged_at=$2, expires_at=$3, adapter='fake', "
        + "model_id='fake-matte-v1', model_license='apache-2.0', workflow_hash='w1', sha256=u.sha "
        + "FROM unnest($4::uuid[], $5::text[]) AS u(id, sha) WHERE v.tenant_id=$1 AND v.id=u.id",
      [env.a, new Date(START - DAY_MS), new Date(START + 13 * DAY_MS), ids, shas]);
      await tx.query("UPDATE image_variants AS v SET status='rejected', rejected_at=$2::timestamptz - (u.i * interval '1 minute') "
        + "FROM unnest($3::uuid[]) WITH ORDINALITY AS u(id, i) WHERE v.tenant_id=$1 AND v.id=u.id",
      [env.a, new Date(START), ids]);
    });
    const keys = ids.map((id, i) => mediaObjectKeys.staging(env.a, id, shas[i]!));
    await Promise.all(keys.map((k, i) => store.put(k, new Uint8Array([i & 0xff]), { contentType: "image/png" })));
    const sweeper = worker();
    await sweeper.runOnce();
    await sweeper.runOnce();
    expect((await Promise.all(keys.map((k) => store.head(k)))).filter(Boolean)).toEqual([]);

    const photo = rgbaPng(500), asset = (await owner.uploadMediaAsset(photo, "image/png", randomUUID())).result;
    const q = await gen(bgRem(asset.id));
    await r(owner.rejectImageVariant(q.id, { sha256: "a".repeat(64) }, randomUUID()), "Conflict", "variant_not_staged");
    await r(owner.readImageVariantContent(q.id), "NotFound");
    await worker().runOnce();
    const vr = await variant(q.id);
    const ob = s(env.b, ownerB), ma = s(env.a, memberA);
    await r(ob.rejectImageVariant(q.id, { sha256: vr.sha256 }, randomUUID()), "NotFound");
    await r(ma.rejectImageVariant(q.id, { sha256: vr.sha256 }, randomUUID()), "TenantDenied");
    await r(owner.rejectImageVariant(q.id, { sha256: vr.sha256, note: "x" }, randomUUID()), "ValidationFailed");
    await r(owner.requestApproval({ action: { actionType: "media.variant.reject", target: { type: "media_variant", id: vr.id },
      payload: { variantId: vr.id, sha256: vr.sha256 } }, summary: "Reject" }, randomUUID()), "ValidationFailed");
    expect(Buffer.from((await owner.readMediaAssetContent(asset.id)).bytes).equals(Buffer.from(photo))).toBe(true);
    await r(ob.readMediaAssetContent(asset.id), "NotFound");
    await r(ma.readMediaAssetContent(asset.id), "TenantDenied");
    await r(owner.readMediaAssetContent(randomUUID()), "NotFound");
    expect(Buffer.from((await owner.readImageVariantContent(q.id)).bytes).equals(Buffer.from(await stagedBytes(vr)))).toBe(true);
    await r(ob.readImageVariantContent(q.id), "NotFound");
    await store.delete(mediaObjectKeys.staging(env.a, vr.id, vr.sha256));
    await store.put(mediaObjectKeys.staging(env.a, vr.id, vr.sha256), rgbaPng(501), { contentType: "image/png" });
    await expect(owner.readImageVariantContent(q.id)).rejects.toThrow(/digest/);
    const r2 = await stagedVar("studio_background_swap"), key = randomUUID();
    await r(owner.requestImageVariantApproval(r2.id, { sha256: "b".repeat(64) }, randomUUID()), "Conflict", "variant_changed");
    await r(ob.requestImageVariantApproval(r2.id, { sha256: r2.sha256 }, randomUUID()), "NotFound");
    const prop = await owner.requestImageVariantApproval(r2.id, { sha256: r2.sha256 }, key);
    expect(prop.result).toMatchObject({ status: "pending", actionType: "media.variant.approve",
      payload: { variantId: r2.id, sha256: r2.sha256 } });
    expect((await owner.requestImageVariantApproval(r2.id, { sha256: r2.sha256 }, key)).result.id).toBe(prop.result.id);
    expect((await owner.approveApproval(prop.result.id, {}, randomUUID())).execution.result).toMatchObject({ status: "approved" });
    expect((await owner.requestImageVariantApproval(r2.id, { sha256: r2.sha256 }, key)).result.id).toBe(prop.result.id);
    await worker().runOnce();
    await expectVar(r2.id, "promoted");
  });
});
