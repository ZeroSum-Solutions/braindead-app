// Image routes (image-port.md IM-22, IM-23) over HTTP with the fake port and two tenants.
import { randomUUID } from "node:crypto";
import { crc32, deflateSync } from "node:zlib";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  apiErrorBodySchema, approvalOutputSchema, approveApprovalResponseSchema, imageVariantOutputSchema,
  imageVariantSchema, MEDIA_LIMITS, mediaAssetOutputSchema, mediaAssetSchema, mediaObjectKeys,
} from "@zs/contracts";
import {
  createFakeImageWorkflowPort, createImageWorker, createLocalStubSessionCheck, createMemorySiteStore,
  creditWallet, parseImageConfig, type FakeImageWorkflowPort,
} from "@zs/core";
import { asService, type Transaction } from "@zs/db";
import { createApp, createHs256Verifier } from "../src/app.js";
import { call, createApiHarness, NOW, SECRET, signedInMember, type ApiHarness, type TenantSetup } from "./helpers.js";

const START = Date.parse(NOW), store = createMemorySiteStore(), config = parseImageConfig({ environment: "test", adapter: "fake" });
let now = START, port: FakeImageWorkflowPort, h: ApiHarness, seed = 1;
const clock = { now: () => new Date(now) };

beforeAll(async () => {
  h = await createApiHarness({ clock, images: { store, config } });
  await svc((tx) => creditWallet(tx, {
    tenantId: h.a.tenantId, ledgerId: randomUUID(), amount: 1_000, idempotencyKey: `credit:${randomUUID()}`, now: new Date(START),
  }));
});
afterAll(async () => { await h?.close(); });
beforeEach(() => { now = START; port = createFakeImageWorkflowPort(); });

const svc = <T>(w: (tx: Transaction) => Promise<T>) => asService(h.database.servicePool, w);
const runWorker = () =>
  createImageWorker({ service: svc, db: h.database.db, store, port, config, clock, generateId: randomUUID }).runOnce();
const errOf = (r: { body: unknown }) => apiErrorBodySchema.parse(r.body).error;
const api = (m: string, p: string, who: Pick<TenantSetup, "token"> = h.a, body?: unknown, key = randomUUID()) =>
  call(h.app, m, p, { token: who.token, ...(body === undefined ? {} : { body, key }) });
const content = (p: string, tok = h.a.token) => h.app.request(p, { headers: { Authorization: `Bearer ${tok}` } });

function chunk(type: string, body: Buffer): Buffer {
  const out = Buffer.alloc(12 + body.length);
  out.writeUInt32BE(body.length, 0); out.write(type, 4, "ascii"); body.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + body.length)), 8 + body.length);
  return out;
}
function photo(s: number, size = 24, noise = false): Uint8Array<ArrayBuffer> {
  const raw = Buffer.alloc(size * (size * 4 + 1));
  let st = (s * 2654435761) >>> 0;
  for (let y = 0; y < size; y += 1) for (let x = 0; x < size; x += 1) {
    const p = y * size + x, at = y * (size * 4 + 1) + 1 + x * 4;
    st = (st * 1103515245 + 12345) >>> 0;
    raw[at] = noise ? st >>> 24 : (p * 7 + s * 13) & 0xff;
    raw[at + 1] = noise ? (st >>> 16) & 0xff : (p * 3 + s * 5 + 40) & 0xff;
    raw[at + 2] = noise ? (st >>> 8) & 0xff : (p * 11 + s) & 0xff;
    raw[at + 3] = 255;
  }
  const hdr = Buffer.alloc(13); hdr.writeUInt32BE(size, 0); hdr.writeUInt32BE(size, 4); hdr.set([8, 6, 0, 0, 0], 8);
  return new Uint8Array(Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", hdr), chunk("IDAT", deflateSync(raw, { level: noise ? 0 : 6 })), chunk("IEND", Buffer.alloc(0)),
  ]));
}
async function uploadRaw(app: typeof h.app, token: string, bytes: Uint8Array<ArrayBuffer>, type = "image/png", key: string = randomUUID()) {
  const r = await app.request("/v1/media/assets", {
    method: "POST", headers: { Authorization: `Bearer ${token}`, "Idempotency-Key": key, "Content-Type": type }, body: bytes,
  });
  const t = await r.text();
  return { status: r.status, body: t ? JSON.parse(t) : null };
}
const upload = async (who: TenantSetup = h.a, bytes = photo(seed++)) => {
  const r = await uploadRaw(h.app, who.token, bytes); expect(r.status).toBe(201);
  return mediaAssetOutputSchema.parse(r.body).result;
};
const generate = async (body: object, who: TenantSetup = h.a, key = randomUUID()) => {
  const r = await api("POST", "/v1/media/variants", who, body, key); expect(r.status).toBe(201);
  return imageVariantOutputSchema.parse(r.body).result;
};
const getVar = async (id: string, who: TenantSetup = h.a) =>
  imageVariantSchema.parse((await api("GET", `/v1/media/variants/${id}`, who)).body);
async function staged(who: TenantSetup = h.a) {
  const source = await upload(who), q = await generate({ sourceAssetId: source.id, preset: "background_remove" }, who);
  await runWorker();
  const variant = await getVar(q.id, who); expect(variant.status).toBe("staged");
  return { source, variant };
}

describe("acceptance test 1 (IM-22)", () => {
  it("uploads, generates, stages, shows, approves and promotes a ring photo over HTTP", async () => {
    const ring = photo(900), first = await uploadRaw(h.app, h.a.token, ring);
    expect(first.status).toBe(201);
    const asset = mediaAssetOutputSchema.parse(first.body).result;
    expect(asset).toMatchObject({ contentType: "image/png", width: 24, height: 24, origin: "upload", byteLength: ring.byteLength });
    expect(mediaAssetOutputSchema.parse((await uploadRaw(h.app, h.a.token, ring)).body).result.id).toBe(asset.id);
    const ac = await content(`/v1/media/assets/${asset.id}/content`);
    expect([ac.status, ac.headers.get("Content-Type")]).toEqual([200, "image/png"]);
    expect(Buffer.from(await ac.arrayBuffer()).equals(Buffer.from(ring))).toBe(true);

    const q = await generate({
      sourceAssetId: asset.id, preset: "studio_background_swap", params: { backgroundDescription: "warm marble" },
    });
    expect(q).toMatchObject({ status: "queued", priceMinor: 20, currency: "usd", sourceAssetId: asset.id });
    expect(port.calls).toHaveLength(0);
    expect((await api("GET", `/v1/media/variants/${q.id}/content`)).status).toBe(404);

    await runWorker(); expect(port.calls).toHaveLength(1);
    const v = await getVar(q.id);
    expect(v).toMatchObject({ status: "staged", adapter: "fake", promptText: "Studio product photo background: warm marble" });
    const shown = await content(`/v1/media/variants/${q.id}/content`);
    expect([shown.status, shown.headers.get("Cache-Control"),
      shown.headers.get("X-Content-Type-Options"), shown.headers.get("Content-Type")])
      .toEqual([200, "private, no-store", "nosniff", "image/png"]);
    const sKey = mediaObjectKeys.staging(h.a.tenantId, q.id, v.sha256!);
    expect(Buffer.from(await shown.arrayBuffer()).equals(Buffer.from((await store.get(sKey))!.body))).toBe(true);
    expect((await api("GET", "/v1/media/variants")).body.items.map((i: { id: string }) => i.id)).toContain(q.id);

    const req = await api("POST", `/v1/media/variants/${q.id}/approval`, h.a, { sha256: v.sha256 });
    expect(req.status).toBe(201);
    const approval = approvalOutputSchema.parse(req.body).result;
    expect(approval).toMatchObject({
      status: "pending", actionType: "media.variant.approve", payload: { variantId: q.id, sha256: v.sha256 },
    });
    const ok = await api("POST", `/v1/approvals/${approval.id}/approve`, h.a, {});
    expect(ok.status).toBe(200);
    expect(approveApprovalResponseSchema.parse(ok.body).execution.result).toMatchObject({ status: "approved" });
    await runWorker();
    expect(await getVar(q.id)).toMatchObject({ status: "promoted", promotedAt: new Date(START).toISOString() });
    const assets = (await api("GET", "/v1/media/assets")).body.items.map((i: unknown) => mediaAssetSchema.parse(i));
    expect(assets.find((i: { sha256: string }) => i.sha256 === v.sha256)).toMatchObject({ origin: "variant", variantId: q.id });
    expect((await content(`/v1/media/variants/${q.id}/content`)).status).toBe(200);
  });

  it("denies tenant B (404) and staff without publish (403) across every media route", async () => {
    const { source, variant } = await staged();
    const routes = [
      ["GET", `/v1/media/assets/${source.id}/content`, undefined], ["GET", `/v1/media/variants/${variant.id}`, undefined],
      ["GET", `/v1/media/variants/${variant.id}/content`, undefined],
      ["POST", `/v1/media/variants/${variant.id}/approval`, { sha256: variant.sha256 }],
      ["POST", `/v1/media/variants/${variant.id}/reject`, { sha256: variant.sha256 }],
      ["POST", "/v1/media/variants", { sourceAssetId: source.id, preset: "background_remove" }],
    ] as const;
    for (const [m, p, b] of routes) {
      const r = await api(m, p, h.b, b);
      expect([r.status, errOf(r).code], `B ${m} ${p}`).toEqual([404, "NotFound"]);
    }
    expect((await api("GET", "/v1/media/variants", h.b)).body.items.map((i: { id: string }) => i.id)).not.toContain(variant.id);
    expect((await getVar(variant.id)).status).toBe("staged");

    const staff = await signedInMember(h.database, h.fixture, h.a.tenantId, "staff");
    expect((await uploadRaw(h.app, staff.token, photo(seed++))).status).toBe(403);
    for (const [m, p, b] of [["GET", "/v1/media/assets", undefined], ["GET", "/v1/media/variants", undefined], ...routes] as const) {
      const r = await api(m, p, staff, b);
      expect([r.status, errOf(r).code], `staff ${m} ${p}`).toEqual([403, "Forbidden"]);
    }
  });

  it("rejects modelId, replays keys, fails empty wallet without port call, and rejects staged variants (IM-23)", async () => {
    await runWorker(); port = createFakeImageWorkflowPort();
    const bQ = await generate({ sourceAssetId: (await upload(h.b)).id, preset: "background_remove" }, h.b);
    await runWorker();
    expect(await getVar(bQ.id, h.b)).toMatchObject({ status: "failed", failureReason: "insufficient_funds" });
    expect(port.calls).toHaveLength(0);

    const src = await upload();
    const bad = await api("POST", "/v1/media/variants", h.a, {
      sourceAssetId: src.id, preset: "studio_background_swap", params: { backgroundDescription: "slate", modelId: "flux-1-dev" },
    });
    expect([bad.status, errOf(bad).code]).toEqual([400, "ValidationFailed"]);
    const key = randomUUID(), body = { sourceAssetId: src.id, preset: "upscale_2k" };
    const first = await generate(body, h.a, key), second = await generate(body, h.a, key);
    expect(second.id).toBe(first.id);
    expect((await api("GET", "/v1/media/variants")).body.items.filter((i: { id: string }) => i.id === first.id)).toHaveLength(1);

    const { variant } = await staged();
    const wrong = await api("POST", `/v1/media/variants/${variant.id}/reject`, h.a, { sha256: "0".repeat(64) });
    expect(wrong.status).toBe(409);
    expect(errOf(wrong)).toMatchObject({ code: "Conflict", details: { reason: "variant_changed" } });
    now = START + 5_000;
    const rej = await api("POST", `/v1/media/variants/${variant.id}/reject`, h.a, { sha256: variant.sha256 });
    expect(rej.status).toBe(200);
    expect(imageVariantOutputSchema.parse(rej.body).result)
      .toMatchObject({ status: "rejected", rejectedAt: new Date(START + 5_000).toISOString() });
    expect((await api("GET", `/v1/media/variants/${variant.id}/content`)).status).toBe(404);
    expect(errOf(await api("POST", `/v1/media/variants/${variant.id}/approval`, h.a, { sha256: variant.sha256 })))
      .toMatchObject({ code: "Conflict", details: { reason: "variant_not_staged" } });
    await runWorker();
    expect(await store.head(mediaObjectKeys.staging(h.a.tenantId, variant.id, variant.sha256!))).toBeNull();
  });
});

describe("route edges (IM-3, IM-21, IM-22)", () => {
  it("keeps upload >64 KiB, JSON 64 KiB, auth required, and 404 when off", async () => {
    const big = photo(seed++, 160, true); expect(big.byteLength).toBeGreaterThan(64 * 1024);
    expect((await uploadRaw(h.app, h.a.token, big)).status).toBe(201);
    const bigJson = { sourceAssetId: randomUUID(), preset: "background_remove", pad: "x".repeat(70 * 1024) };
    expect((await api("POST", "/v1/media/variants", h.a, bigJson)).status).toBe(413);
    const tooBig = await uploadRaw(h.app, h.a.token, new Uint8Array(MEDIA_LIMITS.fileBytes + 1));
    expect([tooBig.status, errOf(tooBig).code]).toEqual([413, "ValidationFailed"]);
    const noAuth = await h.app.request("/v1/media/assets", {
      method: "POST", headers: { "Content-Type": "image/png" }, body: photo(seed++),
    });
    expect(noAuth.status).toBe(401);

    const off = createApp({
      verifier: createHs256Verifier(SECRET, { clock }), sessionCheck: createLocalStubSessionCheck(h.database.db, clock),
      clock, db: h.database.db, generateId: randomUUID, config: { allowedOrigins: [] },
    });
    expect((await uploadRaw(off, h.a.token, photo(seed++))).status).toBe(404);
    expect((await uploadRaw(off, h.a.token, photo(seed++, 160, true))).status).toBe(413);
    expect((await call(off, "GET", "/v1/media/variants", { token: h.a.token })).status).toBe(404);
  });

  it.each([
    ["image/svg+xml", () => photo(seed++), randomUUID()],
    ["image/jpeg", () => photo(seed++), randomUUID()],
    ["image/png", () => new TextEncoder().encode("<svg/>"), randomUUID()],
    ["image/png", () => photo(seed++), ""],
  ] as const)("refuses bad upload %s", async (type, makeBytes, key) => {
    expect((await uploadRaw(h.app, h.a.token, makeBytes(), type, key)).status).toBe(400);
  });
});
