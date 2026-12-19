import { z } from "zod";
import { actionOutSchema, idCmdSchema, idSchema, instantSchema, int, intRange, obj, postgresText } from "./primitives.js";
import { SITE_LIMITS, sha256HexSchema } from "./sites.js";

/** Image port (image-port.md IM-1..IM-23). */
export const MEDIA_LIMITS = Object.freeze({ fileBytes: SITE_LIMITS.fileBytes, maxSide: 8192, maxPixels: 40_000_000, stagingDays: 14 });
export const MEDIA_CONTENT_TYPES = Object.freeze(["image/png", "image/jpeg", "image/webp"] as const);
export const mediaContentTypeSchema = z.enum(MEDIA_CONTENT_TYPES);
export type MediaContentType = z.infer<typeof mediaContentTypeSchema>;
export const IMAGE_PRESETS = Object.freeze(["background_remove", "studio_background_swap", "upscale_2k"] as const);
export const imagePresetSchema = z.enum(IMAGE_PRESETS);
export type ImagePreset = z.infer<typeof imagePresetSchema>;
export const IMAGE_STATUSES = Object.freeze([
  "queued", "running", "staged", "approved", "promoted", "failed", "expired", "rejected",
] as const);
export const imageStatusSchema = z.enum(IMAGE_STATUSES);
export type ImageStatus = z.infer<typeof imageStatusSchema>;
export const IMAGE_FAILURE_REASONS = Object.freeze([
  "model_not_allowed", "insufficient_funds", "adapter_error", "digest_mismatch", "matte_invalid",
  "product_pixels_changed", "size_changed", "outcome_unknown", "source_undecodable", "output_invalid",
] as const);
export const imageFailureReasonSchema = z.enum(IMAGE_FAILURE_REASONS);
export type ImageFailureReason = z.infer<typeof imageFailureReasonSchema>;
export const IMAGE_ADAPTERS = Object.freeze(["kie", "fal", "higgsfield", "comfyui", "fake"] as const);
export const imageAdapterSchema = z.enum(IMAGE_ADAPTERS);
export type ImageAdapter = z.infer<typeof imageAdapterSchema>;
export const mediaObjectKeys = Object.freeze({
  asset: (tenantId: string, sha256: string) => `t/${tenantId}/media/assets/${sha256}`,
  staging: (tenantId: string, variantId: string, sha256: string) => `t/${tenantId}/media/staging/${variantId}/${sha256}`,
  matte: (tenantId: string, variantId: string, sha256: string) => `t/${tenantId}/media/work/${variantId}/matte/${sha256}`,
  background: (tenantId: string, variantId: string, sha256: string) => `t/${tenantId}/media/work/${variantId}/background/${sha256}`,
  stagingPrefix: (tenantId: string, variantId: string) => `t/${tenantId}/media/staging/${variantId}/`,
});

export const ASPECT_RATIOS = Object.freeze(["source", "1:1", "4:5", "3:2", "16:9"] as const);
const aspectRatioSchema = z.enum(ASPECT_RATIOS).default("source").refine(
  (r) => r === "source", "Only the source aspect ratio is available yet",
);
export const backgroundRemoveParamsSchema = obj({ aspectRatio: aspectRatioSchema });
export const studioBackgroundSwapParamsSchema = obj({
  aspectRatio: aspectRatioSchema,
  backgroundDescription: postgresText(1, 300).refine((t) => t.trim().length > 0, "Describe the background"),
});
export const upscale2kParamsSchema = obj({ aspectRatio: aspectRatioSchema });
export const imageParamsSchemas = Object.freeze({
  background_remove: backgroundRemoveParamsSchema,
  studio_background_swap: studioBackgroundSwapParamsSchema,
  upscale_2k: upscale2kParamsSchema,
});
const addParamIssues = (issues: readonly z.core.$ZodIssue[], ctx: z.RefinementCtx) => {
  for (const issue of issues) ctx.addIssue({ code: "custom", path: ["params", ...issue.path], message: issue.message });
};
export const generateVariantInputSchema = obj({
  variantId: idSchema, sourceAssetId: idSchema, preset: imagePresetSchema, params: z.record(z.string(), z.unknown()),
}).superRefine((input, ctx) => {
  const parsed = imageParamsSchemas[input.preset].safeParse(input.params);
  if (!parsed.success) addParamIssues(parsed.error.issues, ctx);
});
export const generateVariantRequestSchema = obj({
  sourceAssetId: idSchema, preset: imagePresetSchema, params: z.record(z.string(), z.unknown()).default({}),
}).transform((req, ctx) => {
  const parsed = imageParamsSchemas[req.preset].safeParse(req.params);
  if (!parsed.success) { addParamIssues(parsed.error.issues, ctx); return z.NEVER; }
  return { sourceAssetId: req.sourceAssetId, preset: req.preset, params: parsed.data as Record<string, string> };
});

export const MEDIA_ASSET_TARGET = "media_asset";
export const MEDIA_VARIANT_TARGET = "media_variant";
const variantCmd = <A extends string, P extends z.ZodObject<{ variantId: z.ZodType }>>(a: A, p: P) =>
  idCmdSchema(a, MEDIA_VARIANT_TARGET, p, "variantId");
export const uploadAssetInputSchema = obj({
  assetId: idSchema, sha256: sha256HexSchema, contentType: mediaContentTypeSchema,
  byteLength: intRange(1, MEDIA_LIMITS.fileBytes), width: intRange(1, MEDIA_LIMITS.maxSide), height: intRange(1, MEDIA_LIMITS.maxSide),
}).refine((v) => v.width * v.height <= MEDIA_LIMITS.maxPixels, "Too many pixels");
export const uploadAssetCommandSchema = idCmdSchema("media.asset.upload", MEDIA_ASSET_TARGET, uploadAssetInputSchema, "assetId");
export const generateVariantCommandSchema = variantCmd("media.variant.generate", generateVariantInputSchema);
export const approveVariantInputSchema = obj({ variantId: idSchema, sha256: sha256HexSchema });
export const approveVariantCommandSchema = variantCmd("media.variant.approve", approveVariantInputSchema);
export const rejectVariantInputSchema = obj({ variantId: idSchema, sha256: sha256HexSchema });
export const rejectVariantCommandSchema = variantCmd("media.variant.reject", rejectVariantInputSchema);
export const variantDecisionRequestSchema = obj({ sha256: sha256HexSchema });
export const stageVariantInputSchema = obj({
  variantId: idSchema, sha256: sha256HexSchema, matteSha256: sha256HexSchema.nullable(),
  backgroundSha256: sha256HexSchema.nullable(), adapter: imageAdapterSchema,
  modelId: postgresText(1, 200), modelLicense: postgresText(1, 200), workflowHash: postgresText(1, 200),
  promptText: postgresText(1, 2000).nullable(), providerJobId: postgresText(1, 200).nullable(),
  vendorCostMicros: intRange(0, Number.MAX_SAFE_INTEGER),
});
export const stageVariantCommandSchema = variantCmd("media.variant.stage", stageVariantInputSchema);
export const failVariantInputSchema = obj({
  variantId: idSchema, reason: imageFailureReasonSchema, providerJobId: postgresText(1, 200).nullable(),
  expectStatus: z.enum(["queued", "running"]).optional(),
});
export const failVariantCommandSchema = variantCmd("media.variant.fail", failVariantInputSchema);

export const mediaAssetSchema = obj({
  id: idSchema, sha256: sha256HexSchema, contentType: mediaContentTypeSchema, byteLength: int, width: int, height: int,
  origin: z.enum(["upload", "variant"]), variantId: idSchema.nullable(), createdBy: idSchema, createdAt: instantSchema,
});
export type MediaAsset = z.infer<typeof mediaAssetSchema>;
export const mediaAssetOutputSchema = actionOutSchema(mediaAssetSchema);
export const imageVariantSchema = obj({
  id: idSchema, sourceAssetId: idSchema, sourceSha256: sha256HexSchema, preset: imagePresetSchema,
  params: z.record(z.string(), z.unknown()), status: imageStatusSchema, failureReason: imageFailureReasonSchema.nullable(),
  sha256: sha256HexSchema.nullable(), matteSha256: sha256HexSchema.nullable(), backgroundSha256: sha256HexSchema.nullable(),
  adapter: imageAdapterSchema.nullable(), modelId: z.string().nullable(), modelLicense: z.string().nullable(),
  workflowHash: z.string().nullable(), promptText: z.string().nullable(), providerJobId: z.string().nullable(),
  priceMinor: int, currency: z.string(), vendorCostMicros: int.nullable(), createdBy: idSchema,
  createdAt: instantSchema, stagedAt: instantSchema.nullable(), expiresAt: instantSchema.nullable(),
  approvedAt: instantSchema.nullable(), promotedAt: instantSchema.nullable(), rejectedAt: instantSchema.nullable(),
});
export type ImageVariant = z.infer<typeof imageVariantSchema>;
export const imageVariantOutputSchema = actionOutSchema(imageVariantSchema);
export type GenerateVariantRequest = z.input<typeof generateVariantRequestSchema>;
export type MediaAssetOutput = z.infer<typeof mediaAssetOutputSchema>;
export type VariantDecisionRequest = z.infer<typeof variantDecisionRequestSchema>;
