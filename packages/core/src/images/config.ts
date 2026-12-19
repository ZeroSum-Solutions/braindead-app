// IM-6, IM-7, IM-20: injected startup adapter selection and server prices.
import { imageAdapterSchema, ValidationFailed, type ImagePreset } from "@zs/contracts";
import { z } from "zod";

export const IMAGE_ENVIRONMENTS = ["production", "development", "test"] as const;
export const FAKE_TEST_PRICES: Readonly<Record<ImagePreset, number>> = Object.freeze({
  background_remove: 8, studio_background_swap: 20, upscale_2k: 12,
});

const price = z.number().int().min(1).max(100_000);
const configSchema = z.strictObject({
  environment: z.enum(IMAGE_ENVIRONMENTS),
  adapter: imageAdapterSchema,
  currency: z.string().regex(/^[a-z]{3}$/).default("usd"),
  outcomeWaitMs: z.number().int().min(1_000).max(24 * 60 * 60 * 1000).default(10 * 60 * 1000),
  prices: z.strictObject({ background_remove: price, studio_background_swap: price, upscale_2k: price }).optional(),
});
export type ImageConfig = Omit<z.infer<typeof configSchema>, "prices"> & { readonly prices: Readonly<Record<ImagePreset, number>> };

export function parseImageConfig(raw: unknown): ImageConfig {
  const parsed = configSchema.safeParse(raw);
  if (!parsed.success) throw new ValidationFailed(`Invalid image config: ${parsed.error.message}`);
  const config = parsed.data;
  if (config.environment === "production" && config.adapter !== "kie" && config.adapter !== "fal")
    throw new ValidationFailed(`The ${config.adapter} image adapter cannot run in production`);
  if (config.environment === "test" && config.adapter !== "fake")
    throw new ValidationFailed("Tests run the fake image adapter only");
  const prices = config.prices ?? (config.environment === "test" && config.adapter === "fake" ? FAKE_TEST_PRICES : undefined);
  if (!prices) throw new ValidationFailed(`The ${config.adapter} image adapter needs its prices in config`);
  return Object.freeze({ ...config, prices: Object.freeze({ ...prices }) });
}

export const imagePrice = (config: ImageConfig, preset: ImagePreset) => ({ priceMinor: config.prices[preset], currency: config.currency });
