// IM-6..IM-8, IM-17, IM-19, IM-20: image config, commercial-safe model allowlist, and adapter selection.
import { imageAdapterSchema, ValidationFailed, type ImageAdapter, type ImagePreset } from "@zs/contracts";
import { z } from "zod";
import { createFalImageWorkflowPort } from "./adapters/fal.js";
import { createKieImageWorkflowPort } from "./adapters/kie.js";
import { createFakeImageWorkflowPort, type ImageWorkflowPort } from "./port.js";

export const IMAGE_ENVIRONMENTS = ["production", "development", "test"] as const;
export const FAKE_TEST_PRICES: Readonly<Record<ImagePreset, number>> = Object.freeze({
  background_remove: 8, studio_background_swap: 20, upscale_2k: 12,
});
const price = z.number().int().min(1).max(100_000);
const configSchema = z.strictObject({
  environment: z.enum(IMAGE_ENVIRONMENTS), adapter: imageAdapterSchema,
  currency: z.string().regex(/^[a-z]{3}$/).default("usd"),
  outcomeWaitMs: z.number().int().min(1_000).max(24 * 60 * 60 * 1000).default(10 * 60 * 1000),
  prices: z.strictObject({ background_remove: price, studio_background_swap: price, upscale_2k: price }).optional(),
});
export type ImageConfig = Omit<z.infer<typeof configSchema>, "prices"> & { readonly prices: Readonly<Record<ImagePreset, number>> };
export function parseImageConfig(raw: unknown): ImageConfig {
  const parsed = configSchema.safeParse(raw);
  if (!parsed.success) throw new ValidationFailed(`Invalid image config: ${parsed.error.message}`);
  const cfg = parsed.data;
  if (cfg.environment === "production" && cfg.adapter !== "kie" && cfg.adapter !== "fal")
    throw new ValidationFailed(`The ${cfg.adapter} image adapter cannot run in production`);
  if (cfg.environment === "test" && cfg.adapter !== "fake") throw new ValidationFailed("Tests run the fake image adapter only");
  const prices = cfg.prices ?? (cfg.environment === "test" && cfg.adapter === "fake" ? FAKE_TEST_PRICES : undefined);
  if (!prices) throw new ValidationFailed(`The ${cfg.adapter} image adapter needs its prices in config`);
  return Object.freeze({ ...cfg, prices: Object.freeze({ ...prices }) });
}
export const imagePrice = (config: ImageConfig, preset: ImagePreset) => ({ priceMinor: config.prices[preset], currency: config.currency });

export interface ModelEntry {
  readonly adapter: ImageAdapter; readonly modelId: string; readonly license: string;
  readonly weightsSha256?: string; readonly verified: boolean;
}
export const IMAGE_MODEL_ALLOWLIST: readonly ModelEntry[] = Object.freeze([
  { adapter: "fake", modelId: "fake-matte-v1", license: "none: test double with no weights", verified: true },
  { adapter: "fake", modelId: "fake-upscale-v1", license: "none: test double with no weights", verified: true },
  // TODO verify: each vendor's hosted-use terms and licence wording before setting verified: true.
  { adapter: "kie", modelId: "recraft/remove-background",
    license: "TODO verify: Recraft's proprietary hosted model; outputs usable commercially under its API terms", verified: false },
  { adapter: "kie", modelId: "recraft/remove-background+bytedance/seedream-v4-text-to-image",
    license: "TODO verify: Recraft's proprietary hosted cut-out plus ByteDance Seedream 4.0, a proprietary hosted model; outputs usable commercially under their API terms", verified: false },
  { adapter: "kie", modelId: "topaz/image-upscale",
    license: "TODO verify: Topaz Labs' proprietary hosted upscaler; outputs usable commercially under its API terms", verified: false },
  // TODO verify: FAL's hosted-use terms and that FAL serves these weights.
  { adapter: "fal", modelId: "fal-ai/birefnet/v2",
    license: "BiRefNet weights, MIT: commercial use allowed. TODO verify hosted-use terms", verified: false },
  { adapter: "fal", modelId: "fal-ai/birefnet/v2+fal-ai/flux/schnell",
    license: "BiRefNet weights, MIT; FLUX.1 schnell weights, Apache-2.0: commercial use allowed for both. TODO verify hosted-use terms", verified: false },
  { adapter: "fal", modelId: "fal-ai/esrgan",
    license: "Real-ESRGAN weights, BSD-3-Clause: commercial use allowed. TODO verify hosted-use terms", verified: false },
]);
export const FORBIDDEN_MODEL_PATTERNS: readonly RegExp[] = Object.freeze([
  /flux[._\s-]*1?[._\s-]*(dev|fill[._\s-]*dev|redux[._\s-]*dev)/i, /flux[._\s-]*2[._\s-]*dev/i, /rmbg[._\s-]*1[._\s]*4/i,
]);
export const NON_COMMERCIAL_LICENSE = /non[\s-]*commercial|research[\s-]*only|cc[\s-]*by[\s-]*nc/i;
export const isForbiddenModel = (modelId: string): boolean => FORBIDDEN_MODEL_PATTERNS.some((p) => p.test(modelId));
export function findAllowedModel(adapter: ImageAdapter, modelId: string): ModelEntry | null {
  const entry = IMAGE_MODEL_ALLOWLIST.find((c) => c.adapter === adapter && c.modelId === modelId);
  return entry && entry.verified && !isForbiddenModel(entry.modelId) && !NON_COMMERCIAL_LICENSE.test(entry.license) ? entry : null;
}
/** IM-8: self-hosted weights must be `.safetensors`, never pickle formats. */
export const isSafeWeightsFile = (filename: string): boolean => /\.safetensors$/i.test(filename);

export interface ImagePortDependencies {
  readonly fetch: typeof fetch; readonly clock: { now(): Date }; readonly sleep: (ms: number) => Promise<void>;
  readonly apiKey?: string;
  /** TODO verify: vendor cost per preset in micros of USD, from config. */
  readonly vendorCostMicros?: Readonly<Record<ImagePreset, number>>;
  readonly pollIntervalMs?: number; readonly timeoutMs?: number;
}
export function createImageWorkflowPort(config: ImageConfig, deps: ImagePortDependencies): ImageWorkflowPort {
  if (config.adapter === "fake") return createFakeImageWorkflowPort();
  if (config.adapter !== "kie" && config.adapter !== "fal")
    throw new ValidationFailed(`The ${config.adapter} image adapter is not built`);
  if (!deps.apiKey) throw new ValidationFailed(`The ${config.adapter} image adapter needs an API key`);
  if (!deps.vendorCostMicros) throw new ValidationFailed(`The ${config.adapter} image adapter needs its vendor costs in config`);
  const options = {
    apiKey: deps.apiKey, fetch: deps.fetch, clock: deps.clock, sleep: deps.sleep, vendorCostMicros: deps.vendorCostMicros,
    ...(deps.pollIntervalMs !== undefined ? { pollIntervalMs: deps.pollIntervalMs } : {}),
    ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}),
  };
  return config.adapter === "kie" ? createKieImageWorkflowPort(options) : createFalImageWorkflowPort(options);
}
