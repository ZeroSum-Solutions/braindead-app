/** In-memory product photos and staged image edits for the demo, advancing job states by clock time. */
import * as C from "@zs/contracts";
import { newId as defaultNewId } from "../../id";
import { demoValidationError } from "../errors";
import type { WriteOptions } from "../types";
import { DEMO_OWNER } from "./seed";
import * as S from "./shared";

export interface DemoMediaControls { failNextImageJob(reason: C.ImageFailureReason): void }
export const QUEUED_MS = 800, STAGED_MS = 2_400, PROMOTE_MS = 2_000;
export const DEMO_IMAGE_PRICES: Readonly<Record<C.ImagePreset, number>> = Object.freeze({
  background_remove: 8, studio_background_swap: 20, upscale_2k: 12,
});
const MODELS: Readonly<Record<C.ImagePreset, string>> = Object.freeze({
  background_remove: "fake-matte-v1", studio_background_swap: "fake-matte-v1", upscale_2k: "fake-upscale-v1",
});
export const DEMO_MODEL_LICENSE = "none: test double with no weights";
export const DEMO_PHOTO_ASSET_ID = "3c9e2f41-8a7b-4d6c-9e15-2a4b6c8d0e11";

// 64x48 sample PNGs: original ring, cutout, and studio backdrop.
const PHOTO_PNG = "iVBORw0KGgoAAAANSUhEUgAAAEAAAAAwCAYAAAChS3wfAAACJ0lEQVR42u3X6VIaQRQF4PNaisY8jEpUZJUBBAVkiVlMZIvZfJEYo2bzsU7SGJIqa3qYom9Pper64+Mfp87pmoIeVLPr1Ay13Do1Qy23Qc2wn9+gZqjnN6kZ6oVNaoZGIU3N0CimqRkOimlqhsPSE2r2cADNvS0m6efHtakfH2Ye8fv7f5Lug9bvD99uz9f+Do8a/+2dsTr19e0qk+iGVnmLvtyeP154vHFzdsdnR7TL2/RBavzN2Qqv36zQV0+0g21Kkx4/46MrjoIdSooz3vbdqPFXEyNF6b7oVHYoZd74uDm28caXcYqSndGpZCghavyimWHjZ6R6o1vNUIJtvGtu2PjLUYpSvdGrZijB9ti75oaNvxwtU6o3erVdurKOF8g27o//PLwjkY1+bZeubL/2Etn9Pwdwf7whkY3+fpaubP/zEtlG2PiLwbJINp7Ws3Rlu+RIZBth4w2JbBzXs3Rlu+FJZBth4y8GSyLZOG7k6Mp2vZXINsLGfzpdEsnGs0aOEmx3e9dc23ip3nh+kKcE24uNa27YeEOqt9gBRL3VSY8XPYAXhwVKmfdKGzfH9tjPSHYWPQAjzivtvOFJjZ8ewMtmgdKixtvu9nHG++iKk2aRPkiP99UTJ60ifREb77EjXrVK9G3R8Ul0w+t2iUmaNz7pPokfwP8Gp0d71OzhAAadMjXDsFOmZhh2A2qGUTegZhj3AmqGca9CzTDpV6gZJv0qNfsFDbNdVqgPj1gAAAAASUVORK5CYII=";
const CUTOUT_PNG = "iVBORw0KGgoAAAANSUhEUgAAAEAAAAAwCAYAAAChS3wfAAABJklEQVR42u2XWw6CMBRE2RYK6hJFVHxuRETF57JqKmkg2AKBQi5lTjKfNjkTYjuWBQAAAAAAAOiC92HKeF57kQl77tIYKf05JtJl8o8tj/vLfeMyA8RnrK48TxwkGbR8HDjstnbYoOVFjJFX/bZI/rriGbNey1c9RyXPc1kSLaFIvu6ZMnmR3lx1Tc+VyUc+wQKafvZFBeTlI3/EBiEvyMufF0nIP291FpCXJ1eA7J7Xdb5MPvQIFdD2sJHJEyzg/4Wn63yZfOjZlAqQP291F5CVP81tWjdBW5O2F/KiANmw0VFAXp5kAW3seZU8yQKSEoonbdPPnrS8jkmr+rfvjXw6Z9Xyqre9MfLZKTtY+Sp73nj5KpO2TN4ykTJ5CwAAAAAAANAFXzYO0Nyf81eAAAAAAElFTkSuQmCC";
const STUDIO_PNG = "iVBORw0KGgoAAAANSUhEUgAAAEAAAAAwCAYAAAChS3wfAAACH0lEQVR42u3X23LSYBQF4PValdb6iNaq9dQXsVZt1fZCewBaTgmQBEgo0MMbLOeHQWec/CFD9p8ZZ/fiu2TNWnsYSDAbP1AzTJMHaoZpck/NMInvqRkm8R01w83ojpphPLylZo8HSAYzaoY4mlEzxNGUmmEUTlmmkw/bcz/eLz3l93d/ld0Ho3BC1073t/8Mzxr/7a2xNXf8ZotldMMwmNCV0/1na483jvYWXHbEoH9DF6TGH+1t8uvrTbrqif9h/JKTA0S9MSXlGW/7bNb4L6+MCqX7IuyOKWXV+Lw5tvHG55cVSnZG2E0oIWv8uplp45ekeiPwE0qwjS+amzb+cLdCqd4I/JgSbF/7orlp4w93n1CqN/pezKJs4yWyjX/Hf3qxIJGNXmfEomy/9hLZRtp4QyJb7ABp//NSB0gbf7AjdIBue8iibA85EtlG2viDnQ2RbPitAYuyPd5KZBtp4z8+3xDJhtccUILt2b5orm28VG94zYgSbC82RXPTxi8OINMbnUZECVlvdetm2sYbUr3Rvg4pZdUrbd4c29d+SbKz6AGMPK+0q4aXNX5+gNZVQGlZ423P9nnGu+iKZj2gC9LjXfVEs96nK3Lj3XVEo9ana+uOL6MbGrUey7RqfNl9cF3tUTNcXXap2eMB6hc+NUPt3KdmqJ171AzVM4+aoXrWoWa4/NWhZrj42aZm6g/wG/5ytSDF31DoAAAAAElFTkSuQmCC";
const OUTPUT_PNG: Readonly<Record<C.ImagePreset, string>> = Object.freeze({
  background_remove: CUTOUT_PNG, studio_background_swap: STUDIO_PNG, upscale_2k: PHOTO_PNG,
});
const decode = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

/** Width and height parsed from PNG, JPEG, or WebP headers. */
export function imageSize(bytes: Uint8Array, type: C.MediaContentType): { width: number; height: number } | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ascii = (at: number, len: number) => String.fromCharCode(...bytes.subarray(at, at + len));
  if (type === "image/png") {
    return bytes.length >= 24 && ascii(1, 3) === "PNG" && ascii(12, 4) === "IHDR"
      ? { width: view.getUint32(16), height: view.getUint32(20) } : null;
  }
  if (type === "image/jpeg") {
    if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
    for (let at = 2; at + 9 < bytes.length; at += 2 + view.getUint16(at + 2)) {
      if (bytes[at] !== 0xff) return null;
      const m = bytes[at + 1]!;
      if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m)) {
        return { width: view.getUint16(at + 7), height: view.getUint16(at + 5) };
      }
    }
    return null;
  }
  if (bytes.length < 30 || ascii(0, 4) !== "RIFF" || ascii(8, 4) !== "WEBP") return null;
  const chunk = ascii(12, 4), r24 = (at: number) => bytes[at]! | (bytes[at + 1]! << 8) | (bytes[at + 2]! << 16);
  if (chunk === "VP8X") return { width: 1 + r24(24), height: 1 + r24(27) };
  if (chunk === "VP8L") { const b = view.getUint32(21, true); return { width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1 }; }
  return chunk === "VP8 " ? { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff } : null;
}

type Fate = { bytes: Uint8Array<ArrayBuffer>; sha256: string } | { reason: C.ImageFailureReason };
interface StoredVariant { record: C.ImageVariant; fate: Fate }

export function createDemoMedia(options: { clock?: S.DemoClock; newId?: () => string; latencyMs?: number } = {}) {
  const clock = S.clockOf(options.clock), newId = options.newId ?? defaultNewId;
  const once = S.createAsyncOnce();
  const assets = new Map<string, { record: C.MediaAsset; bytes: Uint8Array<ArrayBuffer> }>();
  const variants = new Map<string, StoredVariant>(), approvals = new Map<string, ReturnType<typeof S.makeApproval>>();
  let failNext: C.ImageFailureReason | null = null, jobs = 0;
  const output = async (p: C.ImagePreset) => { const bytes = decode(OUTPUT_PNG[p]); return { bytes, sha256: await S.sha256Hex(bytes) }; };
  const newVariant = (
    src: C.MediaAsset, preset: C.ImagePreset, params: Record<string, string>, createdAt: number, fate: Fate, id = newId(),
  ): StoredVariant => ({
    fate,
    record: {
      id, sourceAssetId: src.id, sourceSha256: src.sha256, preset, params, status: "queued", failureReason: null,
      sha256: null, matteSha256: null, backgroundSha256: null, adapter: null, modelId: null, modelLicense: null,
      workflowHash: null, promptText: null, providerJobId: null, priceMinor: DEMO_IMAGE_PRICES[preset], currency: "usd",
      vendorCostMicros: null, createdBy: DEMO_OWNER.userId, createdAt: S.isoAt(createdAt), stagedAt: null, expiresAt: null,
      approvedAt: null, promotedAt: null, rejectedAt: null,
    },
  });
  function advance(stored: StoredVariant): C.ImageVariant {
    const now = clock.now().getTime(), made = Date.parse(stored.record.createdAt);
    let r = stored.record;
    if (r.status === "queued" && now - made >= QUEUED_MS) r = { ...r, status: "running" };
    if (r.status === "running" && now - made >= STAGED_MS) {
      const providerJobId = `fake-job-${++jobs}`;
      if ("reason" in stored.fate) r = { ...r, status: "failed", failureReason: stored.fate.reason, providerJobId };
      else {
        const stagedAt = made + STAGED_MS;
        const promptText = r.preset === "studio_background_swap"
          ? `Studio product photo background: ${String(r.params.backgroundDescription ?? "")}` : null;
        r = {
          ...r, status: "staged", sha256: stored.fate.sha256, adapter: "fake", modelId: MODELS[r.preset],
          modelLicense: DEMO_MODEL_LICENSE, workflowHash: `fake:${r.preset}:v1`, providerJobId, vendorCostMicros: 7_000,
          promptText, stagedAt: S.isoAt(stagedAt), expiresAt: S.isoAt(stagedAt, C.MEDIA_LIMITS.stagingDays * S.DAY_MS),
        };
      }
    }
    if (r.status === "staged" && r.expiresAt && now >= Date.parse(r.expiresAt)) r = { ...r, status: "expired" };
    if (r.status === "approved" && r.approvedAt && now - Date.parse(r.approvedAt) >= PROMOTE_MS) {
      r = { ...r, status: "promoted", promotedAt: S.isoAt(Date.parse(r.approvedAt), PROMOTE_MS) };
    }
    stored.record = r;
    return S.clone(r);
  }
  const run = S.createLazyRunner(S.createWait(options.latencyMs ?? 0), async () => {
    const bytes = decode(PHOTO_PNG), now = clock.now().getTime();
    const photo: C.MediaAsset = {
      id: DEMO_PHOTO_ASSET_ID, sha256: await S.sha256Hex(bytes), contentType: "image/png", byteLength: bytes.byteLength,
      width: 64, height: 48, origin: "upload", variantId: null, createdBy: DEMO_OWNER.userId, createdAt: S.isoAt(now, -3 * S.DAY_MS),
    };
    assets.set(photo.id, { record: photo, bytes });
    const done = newVariant(photo, "background_remove", { aspectRatio: "source" }, now - 3 * S.DAY_MS + S.MIN_MS,
      await output("background_remove"), "3c9e2f41-8a7b-4d6c-9e15-2a4b6c8d0e21");
    advance(done);
    done.record = {
      ...done.record, status: "promoted", approvedAt: S.isoAt(now, -2 * S.DAY_MS), promotedAt: S.isoAt(now, -2 * S.DAY_MS + PROMOTE_MS),
    };
    variants.set(done.record.id, done);
    const failed = newVariant(photo, "studio_background_swap",
      { aspectRatio: "source", backgroundDescription: "White marble with soft morning light" },
      now - S.DAY_MS, { reason: "matte_invalid" }, "3c9e2f41-8a7b-4d6c-9e15-2a4b6c8d0e22");
    advance(failed); variants.set(failed.record.id, failed);
  });
  const findVariant = (id: string) => { const found = S.findOwned(variants, id); advance(found); return found; };
  const checkStaged = (stored: StoredVariant, sha: string) => {
    if (stored.record.status === "expired") throw S.conflict("variant_expired");
    if (stored.record.status !== "staged") throw S.conflict("variant_not_staged", { status: stored.record.status });
    if (stored.record.sha256 !== sha) throw S.conflict("variant_changed");
  };
  const decideVariant = <T>(
    tag: string, input: { variantId: string; sha256: string }, opts: WriteOptions, fn: (s: StoredVariant, sha: string) => T,
  ) => run(() => {
    const body = S.parseWith(C.variantDecisionRequestSchema, { sha256: input.sha256 });
    return once(opts.idempotencyKey, [tag, input.variantId, body], async () => fn(findVariant(input.variantId), body.sha256));
  });
  const newest = <T extends { record: { createdAt: string } }>(a: T, b: T) => b.record.createdAt.localeCompare(a.record.createdAt);
  const api = {
    listMediaAssets: () => run(() => [...assets.values()].sort(newest).map((a) => S.clone(a.record))),
    uploadMediaAsset: (file: Blob, opts: WriteOptions) => run(async () => {
      const type = C.MEDIA_CONTENT_TYPES.find((allowed) => allowed === file.type);
      if (!type) throw demoValidationError([{ path: ["contentType"], message: "Upload a PNG, JPEG or WebP image" }]);
      if (file.size < 1 || file.size > C.MEDIA_LIMITS.fileBytes) {
        throw demoValidationError([{ path: ["byteLength"], message: "The image is too large" }]);
      }
      const bytes = new Uint8Array(await file.arrayBuffer()), size = imageSize(bytes, type);
      if (!size || size.width < 1 || size.height < 1 || size.width > C.MEDIA_LIMITS.maxSide
        || size.height > C.MEDIA_LIMITS.maxSide || size.width * size.height > C.MEDIA_LIMITS.maxPixels) {
        throw demoValidationError([{ path: [], message: "The image could not be read" }]);
      }
      const sha = await S.sha256Hex(bytes);
      return once(opts.idempotencyKey, ["upload", type, sha], async () => {
        const known = [...assets.values()].find((a) => a.record.sha256 === sha);
        if (known) return known.record;
        const record: C.MediaAsset = {
          id: newId(), sha256: sha, contentType: type, byteLength: bytes.byteLength, ...size,
          origin: "upload", variantId: null, createdBy: DEMO_OWNER.userId, createdAt: clock.now().toISOString(),
        };
        assets.set(record.id, { record, bytes });
        return record;
      });
    }),
    getMediaAssetContent: (id: string) => run(() => {
      const a = S.findOwned(assets, id); return new Blob([a.bytes], { type: a.record.contentType });
    }),
    listImageVariants: () => run(() => [...variants.values()].sort(newest).map(advance)),
    getImageVariant: (id: string) => run(() => S.clone(findVariant(id).record)),
    getImageVariantContent: (id: string) => run(() => {
      const s = findVariant(id);
      if (!["staged", "approved", "promoted"].includes(s.record.status) || "reason" in s.fate) throw S.notFound();
      return new Blob([s.fate.bytes], { type: "image/png" });
    }),
    generateImageVariant: (input: C.GenerateVariantRequest, opts: WriteOptions) => run(() => {
      const req = S.parseWith(C.generateVariantRequestSchema, input);
      return once(opts.idempotencyKey, ["generate", req], async () => {
        const fate: Fate = failNext ? (() => { const reason = failNext; failNext = null; return { reason }; })() : await output(req.preset);
        const stored = newVariant(S.findOwned(assets, req.sourceAssetId).record, req.preset, req.params, clock.now().getTime(), fate);
        variants.set(stored.record.id, stored);
        return stored.record;
      });
    }),
    requestVariantApproval: (input: { variantId: string; sha256: string }, opts: WriteOptions) =>
      decideVariant("approval", input, opts, (stored, sha256) => {
        checkStaged(stored, sha256);
        const now = clock.now().getTime();
        const approval = S.makeApproval({
          id: newId(), actionType: "media.variant.approve",
          target: { tenantId: S.DEMO_TENANT_ID, type: "media_variant", id: input.variantId },
          payload: { variantId: input.variantId, sha256 }, summary: "Approve an edited image",
          status: "pending", standing: "pending", requestedBy: DEMO_OWNER.userId,
          requestedAt: S.isoAt(now), expiresAt: S.isoAt(now, 7 * S.DAY_MS),
        });
        approvals.set(approval.id, approval); return approval;
      }),
    approveApproval: (approvalId: string, opts: WriteOptions) => run(() => once(opts.idempotencyKey, ["approve", approvalId], async () => {
      const approval = S.findOwned(approvals, approvalId);
      if (approval.status !== "pending") throw S.conflict("approval_decided");
      const payload = approval.payload as { variantId: string; sha256: string };
      const stored = findVariant(payload.variantId), at = clock.now().toISOString();
      if (stored.record.status !== "approved" && stored.record.status !== "promoted") {
        checkStaged(stored, payload.sha256);
        stored.record = { ...stored.record, status: "approved", approvedAt: at };
      }
      const actionId = newId();
      const decided = {
        ...approval, status: "approved" as const, standing: "approved" as const,
        decidedBy: DEMO_OWNER.userId, decidedAt: at, executedActionId: actionId,
      };
      approvals.set(approvalId, decided);
      return {
        approval: { actionId: newId(), result: decided },
        execution: { actionId, result: S.clone(stored.record) as unknown as C.JsonValue },
      };
    })),
    rejectImageVariant: (input: { variantId: string; sha256: string }, opts: WriteOptions) =>
      decideVariant("reject", input, opts, (stored, sha256) => {
        if (stored.record.status === "rejected" && stored.record.sha256 === sha256) return stored.record;
        checkStaged(stored, sha256);
        stored.record = { ...stored.record, status: "rejected", rejectedAt: clock.now().toISOString() };
        return stored.record;
      }),
  };
  return { api, holdsApproval: (id: string) => approvals.has(id), controls: { failNextImageJob(reason: C.ImageFailureReason) { failNext = reason; } } };
}
