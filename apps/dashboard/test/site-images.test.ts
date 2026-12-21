// Site Images (image-port.md IM-12, IM-22..IM-24).
import { IMAGE_FAILURE_REASONS, IMAGE_STATUSES, type ImageVariant } from "@zs/contracts";
import { createElement as h } from "react";
import { describe, expect, it } from "vitest";
import {
  FAILURE_MESSAGES, generateRequest, pickedPhoto, provenanceRows, uploadedPhotos,
  variantActions, variantStatus, variantsOf, variantTitle, } from "../src/components/site/images-model";
import { ImagesSection } from "../src/components/site/images-section";
import { ApiError, isApiError } from "../src/lib/api/errors";
import { createDemoMedia, DEMO_PHOTO_ASSET_ID, imageSize, PROMOTE_MS, QUEUED_MS, STAGED_MS } from "../src/lib/api/demo/media";
import { imageWorkPending } from "../src/lib/queries";
import { failQuery, keys, renderScreen } from "./helpers/render";

const SHA = "a".repeat(64);
const TINY_PNG = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAEUlEQVR4nGM4ISf3X07uxH8AECsEBxOnYNoAAAAASUVORK5CYII="), (c) => c.charCodeAt(0),
);
const v = (change: Partial<ImageVariant> = {}): ImageVariant => ({
  id: "3c9e2f41-8a7b-4d6c-9e15-2a4b6c8d0f01", sourceAssetId: DEMO_PHOTO_ASSET_ID, sourceSha256: SHA,
  preset: "background_remove", params: { aspectRatio: "source" }, status: "staged", failureReason: null,
  sha256: SHA, matteSha256: null, backgroundSha256: null, adapter: "fake", modelId: "fake-matte-v1",
  modelLicense: "none: test double with no weights", workflowHash: "fake:background_remove:v1", promptText: null,
  providerJobId: "fake-job-1", priceMinor: 8, currency: "usd", vendorCostMicros: 7000,
  createdBy: "9a1b3c5d-7e9f-4a1b-8c2d-000000000001", createdAt: "2026-10-24T10:00:00.000Z",
  stagedAt: "2026-10-24T10:00:02.400Z", expiresAt: "2026-11-07T10:00:02.400Z", approvedAt: null, promotedAt: null, rejectedAt: null,
  ...change, });
const vs = (status: ImageVariant["status"], failureReason: ImageVariant["failureReason"] = null) =>
  variantStatus({ status, failureReason });
const demo = () => { let now = Date.parse("2026-10-24T10:00:00.000Z"); let id = 0;
  const m = createDemoMedia({
    clock: { now: () => new Date(now) }, newId: () => `4d0f3a52-9b8c-4e7d-8f26-${String(++id).padStart(12, "0")}`, });
  return { ...m, tick: (ms: number) => { now += ms; } };
};
type MediaApi = ReturnType<typeof demo>["api"];
const gen = (api: MediaApi, preset: "background_remove" | "upscale_2k" | "studio_background_swap",
  key: string, src = DEMO_PHOTO_ASSET_ID, params: Record<string, unknown> = {}) =>
  api.generateImageVariant({ sourceAssetId: src, preset, params }, { idempotencyKey: key });
const appr = (api: MediaApi, variantId: string, sha256: string, idempotencyKey: string) =>
  api.requestVariantApproval({ variantId, sha256 }, { idempotencyKey });
const rej = (api: MediaApi, variantId: string, sha256: string, idempotencyKey: string) =>
  api.rejectImageVariant({ variantId, sha256 }, { idempotencyKey });

describe("image variant model, demo media, and ImagesSection", () => {
  it("maps statuses, failures, actions, provenance (IM-12), titles, requests, lists, and polling", () => {
    for (const s of IMAGE_STATUSES) { const r = vs(s, s === "failed" ? "adapter_error" : null);
      expect([r.label !== "", /\.$/.test(r.summary), variantActions({ status: s, sha256: SHA }).decide], s)
        .toEqual([true, true, s === "staged"]);
    }
    const statusMap = [ ["queued", { label: "Waiting", tone: "info", working: true }],
      ["running", { label: "Working", tone: "info", working: true }],
      ["staged", { label: "Ready to review", tone: "warn", working: false }],
      ["approved", { label: "Approved", tone: "success", working: true }],
      ["promoted", { label: "Approved", tone: "success", working: false, summary: "In your images, ready to use on your site." }],
      ["rejected", { label: "Rejected", tone: "neutral" }], ["expired", { label: "Expired", tone: "neutral" }], ] as const;
    for (const [s, want] of statusMap) expect(vs(s)).toMatchObject(want);
    for (const r of IMAGE_FAILURE_REASONS) { const res = vs("failed", r);
      expect(res).toMatchObject({ label: "Failed", tone: "danger", working: false, summary: FAILURE_MESSAGES[r] });
      expect(res.summary).not.toContain("_");
    }
    expect([ vs("failed", "insufficient_funds").summary, variantActions({ status: "staged", sha256: null }).decide,
      IMAGE_STATUSES.filter((s) => variantActions({ status: s, sha256: SHA }).showResult),
      variantActions({ status: "queued", sha256: null }), variantActions({ status: "rejected", sha256: SHA }).showResult,
      variantActions({ status: "rejected", sha256: SHA }).showProvenance, ]).toEqual([
      "Your balance was too low for this edit. Add funds, then try again.", false, ["staged", "approved", "promoted"],
      { decide: false, showResult: false, showProvenance: false }, false, true, ]);
    expect(provenanceRows(v())).toEqual([
      { term: "Price", detail: "$0.08" }, { term: "Made with", detail: "Test adapter (fake)" }, { term: "Model", detail: "fake-matte-v1" },
      { term: "Licence", detail: "none: test double with no weights" }, { term: "Workflow", detail: "fake:background_remove:v1" },
      { term: "Vendor job", detail: "fake-job-1" }, ]);
    expect(provenanceRows(v({ promptText: "Studio product photo background: slate" })))
      .toContainEqual({ term: "Prompt", detail: "Studio product photo background: slate" });
    expect(provenanceRows(v({ adapter: null, modelId: null, modelLicense: null, workflowHash: null, providerJobId: null, priceMinor: 20,
    }))).toEqual([{ term: "Price", detail: "$0.20" }]);
    const swap = v({ preset: "studio_background_swap", params: { aspectRatio: "source", backgroundDescription: " Slate " } });
    expect([variantTitle(v()), variantTitle(swap)]).toEqual(["Remove background", "Studio background: Slate"]);
    expect([ generateRequest(null, "background_remove", ""), generateRequest("p", "studio_background_swap", "   "),
      generateRequest("p", "studio_background_swap", "x".repeat(301)), generateRequest("p", "studio_background_swap", "bad\u0000text").ok,
      generateRequest("p", "upscale_2k", "ignored"), generateRequest("p", "studio_background_swap", "  Linen  "), ]).toEqual([
      { ok: false, why: "Upload or pick a photo first." }, { ok: false, why: "Describe the background first." },
      { ok: false, why: "Keep the background description to 300 characters." }, false,
      { ok: true, request: { sourceAssetId: "p", preset: "upscale_2k", params: { aspectRatio: "source" } } }, { ok: true, request: {
          sourceAssetId: "p", preset: "studio_background_swap", params: { aspectRatio: "source", backgroundDescription: "Linen" }, },
      }, ]);
    const items = [ { id: "a", origin: "upload", createdAt: "2026-10-01T00:00:00.000Z" },
      { id: "b", origin: "upload", createdAt: "2026-10-02T00:00:00.000Z" },
      { id: "c", origin: "variant", createdAt: "2026-10-03T00:00:00.000Z" }, ] as never;
    const photos = uploadedPhotos(items);
    const list = [v({ id: "1", sourceAssetId: "a" }), v({ id: "2", sourceAssetId: "b" })];
    expect([ photos.map((p) => p.id), pickedPhoto(photos, "a"), pickedPhoto(photos, "gone"), pickedPhoto([], null),
      uploadedPhotos(items, "c").map((p) => p.id), variantsOf(list, "a").map((i) => i.id), variantsOf(undefined, "a"),
      imageWorkPending(undefined), imageWorkPending([v({ status: "staged" }), v({ status: "failed" })]),
    ]).toEqual([["b", "a"], "a", "b", null, ["c", "b", "a"], ["1"], [], false, false]);
    for (const status of ["queued", "running", "approved"] as const) expect(imageWorkPending([v({ status })])).toBe(true);
  });

  it("runs demo lifecycle, approval/promote, reject, errors, header sizes, and ImagesSection render", async () => {
    const png = () => new Blob([TINY_PNG], { type: "image/png" });
    const { api, tick } = demo();
    expect((await api.listMediaAssets())[0]).toMatchObject({
      id: DEMO_PHOTO_ASSET_ID, contentType: "image/png", width: 64, height: 48, origin: "upload", });
    expect((await api.listImageVariants()).map((i) => [i.status, i.failureReason]))
      .toEqual([["failed", "matte_invalid"], ["promoted", null]]);
    const sd = await api.getMediaAssetContent(DEMO_PHOTO_ASSET_ID);
    expect([sd.type, imageSize(new Uint8Array(await sd.arrayBuffer()), "image/png")]).toEqual(["image/png", { width: 64, height: 48 }]);
    const a = await api.uploadMediaAsset(png(), { idempotencyKey: "k-up" });
    expect(a).toMatchObject({ contentType: "image/png", byteLength: TINY_PNG.byteLength, width: 2, height: 1, origin: "upload" });
    expect([ await api.uploadMediaAsset(png(), { idempotencyKey: "k-up" }),
      (await api.uploadMediaAsset(png(), { idempotencyKey: "k-again" })).id,
      (await api.listMediaAssets()).filter((i) => i.id === a.id).length,
      new Uint8Array(await (await api.getMediaAssetContent(a.id)).arrayBuffer()), ]).toEqual([a, a.id, 1, TINY_PNG]);
    await expect(api.uploadMediaAsset(new Blob(["<svg/>"], { type: "image/svg+xml" }), { idempotencyKey: "k1" }))
      .rejects.toMatchObject({ kind: "validation", message: "Upload a PNG, JPEG or WebP photo." });
    await expect(api.uploadMediaAsset(new Blob(["not a png"], { type: "image/png" }), { idempotencyKey: "k2" }))
      .rejects.toMatchObject({ kind: "validation" });
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 0x11, 8, 0, 0x30, 0, 0x40, 3, ...Array(10).fill(0)]);
    const webp = new Uint8Array(30);
    webp.set(new TextEncoder().encode("RIFF"), 0); webp.set(new TextEncoder().encode("WEBPVP8X"), 8); webp.set([63, 0, 0, 47, 0, 0], 24);
    expect([imageSize(jpeg, "image/jpeg"), imageSize(webp, "image/webp"), imageSize(jpeg, "image/png")])
      .toEqual([{ width: 64, height: 48 }, { width: 64, height: 48 }, null]);
    const made = await gen(api, "background_remove", "k-gen", a.id);
    expect(made).toMatchObject({
      status: "queued", sha256: null, adapter: null, priceMinor: 8, currency: "usd", params: { aspectRatio: "source" }, });
    await expect(api.getImageVariantContent(made.id)).rejects.toMatchObject({ kind: "not_found" });
    await expect(appr(api, made.id, SHA, "k-e")).rejects.toMatchObject({ reason: "variant_not_staged" });
    tick(QUEUED_MS); expect((await api.getImageVariant(made.id)).status).toBe("running");
    tick(STAGED_MS - QUEUED_MS);
    const st = await api.getImageVariant(made.id);
    expect(st).toMatchObject({
      status: "staged", adapter: "fake", modelId: "fake-matte-v1", modelLicense: "none: test double with no weights", });
    const ttl = Date.parse(st.expiresAt!) - Date.parse(st.stagedAt!);
    expect([ /^[0-9a-f]{64}$/.test(st.sha256!), ttl, (await api.getImageVariantContent(made.id)).type,
      (await gen(api, "background_remove", "k-gen", a.id)).id, ]).toEqual([true, 14 * 86_400_000, "image/png", made.id]);
    await expect(gen(api, "studio_background_swap", "k1")).rejects.toMatchObject({ kind: "validation" });
    await expect(gen(api, "upscale_2k", "k2", DEMO_PHOTO_ASSET_ID, { modelId: "x" })).rejects.toMatchObject({ kind: "validation" });
    await expect(appr(api, made.id, SHA, "k-w")).rejects.toMatchObject({ reason: "variant_changed" });
    const ap = await appr(api, made.id, st.sha256!, "k-req");
    expect(ap).toMatchObject({ actionType: "media.variant.approve", status: "pending", target: { type: "media_variant", id: made.id },
      payload: { variantId: made.id, sha256: st.sha256 }, });
    expect((await appr(api, made.id, st.sha256!, "k-req")).id).toBe(ap.id);
    const ans = await api.approveApproval(ap.id, { idempotencyKey: "k-ok" });
    expect(ans.approval.result).toMatchObject({ id: ap.id, status: "approved", executedActionId: ans.execution.actionId });
    expect([ans.execution.result, await api.approveApproval(ap.id, { idempotencyKey: "k-ok" })])
      .toEqual([expect.objectContaining({ id: made.id, status: "approved" }), ans]);
    await expect(api.approveApproval(ap.id, { idempotencyKey: "k-twice" })).rejects.toMatchObject({ kind: "conflict" });
    await expect(rej(api, made.id, st.sha256!, "k-rej")).rejects.toMatchObject({ reason: "variant_not_staged" });
    tick(PROMOTE_MS);
    expect([(await api.getImageVariant(made.id)).status, (await api.getImageVariantContent(made.id)).size > 0]).toEqual(["promoted", true]);

    const d2 = demo();
    const swap = await gen(d2.api, "studio_background_swap", "k3", DEMO_PHOTO_ASSET_ID, { backgroundDescription: "Slate" });
    d2.tick(STAGED_MS);
    expect(await d2.api.getImageVariant(swap.id))
      .toMatchObject({ status: "staged", priceMinor: 20, promptText: "Studio product photo background: Slate" });
    const up = await gen(d2.api, "upscale_2k", "k-up-gen"); d2.tick(STAGED_MS);
    const upSha = (await d2.api.getImageVariant(up.id)).sha256!;
    await expect(rej(d2.api, up.id, SHA, "k-bad")).rejects.toMatchObject({ reason: "variant_changed" });
    const r = await rej(d2.api, up.id, upSha, "k-rej");
    expect(r).toMatchObject({ status: "rejected", rejectedAt: "2026-10-24T10:00:04.800Z" });
    expect(await rej(d2.api, up.id, upSha, "k-rej-2")).toEqual(r);
    await expect(d2.api.getImageVariantContent(up.id)).rejects.toMatchObject({ kind: "not_found" });
    await expect(appr(d2.api, up.id, upSha, "k-r")).rejects.toMatchObject({ reason: "variant_not_staged" });
    d2.controls.failNextImageJob("insufficient_funds");
    const bad = await gen(d2.api, "background_remove", "k-fail"); d2.tick(STAGED_MS);
    expect(await d2.api.getImageVariant(bad.id)).toMatchObject({ status: "failed", failureReason: "insufficient_funds", sha256: null });
    const miss = "4d0f3a52-9b8c-4e7d-8f26-999999999999";
    expect(isApiError(await d2.api.getImageVariant(miss).catch((e: unknown) => e), "not_found")).toBe(true);
    await expect(gen(d2.api, "upscale_2k", "k-miss", miss)).rejects.toMatchObject({ kind: "not_found" });
    const photo = { id: DEMO_PHOTO_ASSET_ID, sha256: SHA, contentType: "image/png", byteLength: 100, width: 64, height: 48,
      origin: "upload", variantId: null, createdBy: "9a1b3c5d-7e9f-4a1b-8c2d-000000000001", createdAt: "2026-10-24T09:00:00.000Z", };
    const failedV = v({ id: "3c9e2f41-8a7b-4d6c-9e15-2a4b6c8d0f02", status: "failed", failureReason: "matte_invalid",
      sha256: null, adapter: null, modelId: null, modelLicense: null, });
    const html = renderScreen(h(ImagesSection), {
      fill: (c) => { c.setQueryData(keys.mediaAssets, [photo]); c.setQueryData(keys.imageVariants, [failedV, v()]); },
    }).replaceAll("<!-- -->", "");
    for (const s of ["Ready to review", "Test adapter (fake)", "fake-matte-v1", "$0.08", FAILURE_MESSAGES.matte_invalid]) {
      expect(html).toContain(s);
    }
    expect(html).toMatch(/Approve<span class="sr-only"> the edit: Remove background<\/span>/);
    expect(html).toMatch(/Reject<span class="sr-only"> the edit: Remove background<\/span>/);
    expect(html.match(/>Approve</g) ?? []).toHaveLength(1);
    const off = renderScreen(h(ImagesSection), {
      fill: (c) => failQuery(c, keys.mediaAssets, new ApiError("not_found", "Not found", 404, "NotFound")), });
    expect(off).toContain("Image editing is not switched on yet");
  });
});
