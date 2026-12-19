// IM-5: image workflow port interface and deterministic in-memory fake.
import { createHash } from "node:crypto";
import type { ImageAdapter, ImagePreset } from "@zs/contracts";
import { composite, effectiveAlpha } from "./compose.js";
import { decodePng, encodeGrayPng, encodeRgbaPng, readImageInfo, resampleNearest, type RgbaImage } from "./png.js";

export const sha256Hex = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
export interface PortFile { readonly bytes: Uint8Array; readonly sha256: string }

export interface PresetInput {
  readonly tenantId: string; readonly variantId: string; readonly preset: ImagePreset;
  readonly params: Readonly<Record<string, unknown>>; readonly idempotencyKey: string;
  readonly source: {
    readonly bytes: Uint8Array; readonly contentType: string; readonly sha256: string;
    readonly width: number; readonly height: number;
  };
}
export interface PresetOutput {
  readonly bytes: Uint8Array; readonly contentType: "image/png" | "image/webp";
  readonly width: number; readonly height: number; readonly sha256: string;
  readonly matte: PortFile | null; readonly background: PortFile | null;
  readonly provenance: {
    readonly adapter: ImageAdapter; readonly modelId: string; readonly workflowHash: string;
    readonly promptText: string | null; readonly providerJobId: string | null; readonly vendorCostMicros: number;
  };
}
export type LookupResult =
  | { readonly state: "done"; readonly output: PresetOutput }
  | { readonly state: "pending" | "failed" };

export class ImageOutcomeUnknown extends Error {
  constructor(readonly providerJobId: string | null = null, message = "The image vendor's answer is unknown") {
    super(message); this.name = "ImageOutcomeUnknown";
  }
}
export class ImageAdapterRefused extends Error {
  constructor(message = "The image vendor refused the job") { super(message); this.name = "ImageAdapterRefused"; }
}
export interface ImageWorkflowPort {
  readonly adapter: ImageAdapter;
  modelId(preset: ImagePreset): string;
  runPreset(input: PresetInput): Promise<PresetOutput>;
  lookup(providerJobId: string, input: PresetInput): Promise<LookupResult>;
}
export interface FakeImageWorkflowPort extends ImageWorkflowPort {
  readonly adapter: "fake";
  readonly calls: readonly PresetInput[];
  readonly lookups: readonly string[];
  failNext(): void;
  timeoutNext(providerJobId?: string | null): void;
  settleLookup(providerJobId: string, state: "pending" | "done" | "failed"): void;
  alterProductPixelNext(where?: "any" | "partial"): void;
  matteNext(kind: "empty" | "full"): void;
  corruptDigestNext(): void;
  resizeNext(): void;
  useModelId(preset: ImagePreset, modelId: string): void;
}

const FAKE_MODELS: Readonly<Record<ImagePreset, string>> = {
  background_remove: "fake-matte-v1", studio_background_swap: "fake-matte-v1", upscale_2k: "fake-upscale-v1",
};
const file = (bytes: Uint8Array): PortFile => ({ bytes, sha256: sha256Hex(bytes) });

function ellipseMatte(w: number, h: number): Uint8Array {
  const matte = new Uint8Array(w * h);
  const cx = (w - 1) / 2, cy = (h - 1) / 2, rx = w * 0.35, ry = h * 0.35;
  for (let y = 0; y < h; y += 1)
    for (let x = 0; x < w; x += 1) {
      const d = Math.hypot((x - cx) / rx, (y - cy) / ry);
      matte[y * w + x] = d <= 0.8 ? 255 : d >= 1 ? 0 : Math.round((255 * (1 - d)) / 0.2);
    }
  return matte;
}

function backgroundFor(w: number, h: number, prompt: string): RgbaImage {
  const s = createHash("sha256").update(prompt).digest();
  const rgba = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y += 1) {
    const t = h > 1 ? y / (h - 1) : 0;
    const r = Math.round(s[0]! * (1 - t) + s[3]! * t);
    const g = Math.round(s[1]! * (1 - t) + s[4]! * t);
    const b = Math.round(s[2]! * (1 - t) + s[5]! * t);
    for (let x = 0; x < w; x += 1) {
      const o = (y * w + x) * 4;
      rgba[o] = r; rgba[o + 1] = g; rgba[o + 2] = b; rgba[o + 3] = 255;
    }
  }
  return { width: w, height: h, rgba };
}

export function createFakeImageWorkflowPort(): FakeImageWorkflowPort {
  const calls: PresetInput[] = [], lookups: string[] = [];
  const models: Record<ImagePreset, string> = { ...FAKE_MODELS };
  const jobs = new Map<string, { output: PresetOutput; state: "pending" | "done" | "failed" }>();
  let refuse = false, corrupt = false, resize = false, counter = 0;
  let timeout: { providerJobId: string | null } | null = null;
  let alter: "any" | "partial" | null = null;
  let matteKind: "empty" | "full" | null = null;

  function build(input: PresetInput, providerJobId: string): PresetOutput {
    const d = decodePng(input.source.bytes);
    const prompt = input.preset === "studio_background_swap"
      ? `Studio product photo background: ${String(input.params.backgroundDescription ?? "")}` : null;
    let image: RgbaImage, matte: PortFile | null = null, background: PortFile | null = null;
    if (input.preset === "upscale_2k") {
      const f = Math.max(1, 2048 / Math.max(d.width, d.height));
      image = resampleNearest(d, Math.max(1, Math.round(d.width * f)), Math.max(1, Math.round(d.height * f)));
    } else {
      const alpha = matteKind === "empty" ? new Uint8Array(d.width * d.height)
        : matteKind === "full" ? new Uint8Array(d.width * d.height).fill(255)
        : ellipseMatte(d.width, d.height);
      matte = file(encodeGrayPng(d.width, d.height, alpha));
      const bg = prompt !== null ? backgroundFor(d.width, d.height, prompt) : null;
      if (bg) background = file(encodeRgbaPng(bg));
      image = composite(d, alpha, bg);
      if (alter !== null) {
        const pick = effectiveAlpha(d, alpha).findIndex((a) => (alter === "partial" ? a > 0 && a < 255 : a > 0));
        if (pick >= 0) {
          const rgba = image.rgba.slice();
          rgba[pick * 4] = (rgba[pick * 4]! + 1) & 0xff;
          image = { ...image, rgba };
        }
      }
    }
    if (resize) image = { width: image.width + 1, height: image.height, rgba: new Uint8Array((image.width + 1) * image.height * 4) };
    const bytes = encodeRgbaPng(image);
    return {
      bytes, contentType: "image/png", width: image.width, height: image.height,
      sha256: corrupt ? "0".repeat(64) : sha256Hex(bytes), matte, background,
      provenance: {
        adapter: "fake", modelId: models[input.preset],
        workflowHash: sha256Hex(new TextEncoder().encode(`fake:${input.preset}:v1`)),
        promptText: prompt, providerJobId, vendorCostMicros: 7_000,
      },
    };
  }

  return {
    adapter: "fake", calls, lookups, modelId: (preset) => models[preset],
    failNext: () => { refuse = true; },
    timeoutNext: (providerJobId = null) => { timeout = { providerJobId }; },
    settleLookup(providerJobId, state) {
      const job = jobs.get(providerJobId);
      if (!job) throw new Error("No such fake job");
      job.state = state;
    },
    alterProductPixelNext: (where = "any") => { alter = where; },
    matteNext: (kind) => { matteKind = kind; },
    corruptDigestNext: () => { corrupt = true; },
    resizeNext: () => { resize = true; },
    useModelId: (preset, modelId) => { models[preset] = modelId; },
    async runPreset(input) {
      calls.push(input);
      if (!readImageInfo(input.source.bytes)) throw new ImageAdapterRefused("Unreadable source image");
      if (input.source.contentType !== "image/png") throw new ImageAdapterRefused("The fake adapter reads PNG only");
      if (refuse) { refuse = false; throw new ImageAdapterRefused(); }
      const providerJobId = `fake-job-${++counter}`;
      const output = build(input, providerJobId);
      alter = null; matteKind = null; corrupt = false; resize = false;
      if (timeout) {
        const named = timeout.providerJobId ?? providerJobId;
        timeout = null;
        jobs.set(named, { output: { ...output, provenance: { ...output.provenance, providerJobId: named } }, state: "pending" });
        throw new ImageOutcomeUnknown(named);
      }
      jobs.set(providerJobId, { output, state: "done" });
      return output;
    },
    async lookup(providerJobId) {
      lookups.push(providerJobId);
      const job = jobs.get(providerJobId);
      if (!job) return { state: "failed" };
      return job.state === "done" ? { state: "done", output: job.output } : { state: job.state };
    },
  };
}
