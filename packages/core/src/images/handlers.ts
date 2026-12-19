// IM-3, IM-4, IM-10, IM-12, IM-23: image action handlers inside the shared dispatcher transaction.
import {
  approveVariantCommandSchema, Conflict, failVariantCommandSchema, generateVariantCommandSchema,
  MEDIA_LIMITS, mediaObjectKeys, NotFound, rejectVariantCommandSchema, stageVariantCommandSchema,
  uploadAssetCommandSchema, ValidationFailed, type SiteObjectStore,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import type { ActionHandler } from "../actions/dispatch.js";
import { one, targetResolver } from "../automation/worker-loop.js";
import { parseOrFail } from "../crm/rows.js";
import { toJson } from "../edge/dispatch-util.js";
import { findAllowedModel } from "./allowlist.js";
import { imagePrice, type ImageConfig } from "./config.js";
import { assetColumns, assetRecord, findVariant, variantColumns, variantRecord, type AssetRow, type VariantRow } from "./records.js";

export interface ImageDependencies { readonly store: SiteObjectStore; readonly config: ImageConfig }

const DAY_MS = 24 * 60 * 60 * 1000;
const imageDeps = (config: Readonly<Record<string, unknown>>): ImageDependencies => {
  const images = config.images as ImageDependencies | undefined;
  if (!images) throw new ValidationFailed("Image jobs are not turned on");
  return images;
};
const mediaTarget = (
  type: "media_asset" | "media_variant", table: "media_assets" | "image_variants", mustExist: boolean,
) => targetResolver(type, {
  message: "Image actions require a media target",
  ...(mustExist ? {
    exists: async (tx, t) =>
      (await tx.query(`SELECT 1 FROM ${table} WHERE tenant_id=$1 AND id=$2`, [t.tenantId, t.id])).rowCount === 1,
  } : {}),
});
const loadVariant = async (tx: Transaction, tenantId: string, id: string) => {
  const row = await findVariant(tx, tenantId, id, true);
  if (!row) throw new NotFound("Image variant not found");
  return row;
};
const assertDigest = (actual: string | null, expected: string) => {
  if (actual !== expected) throw new Conflict("The image changed since it was shown", { reason: "variant_changed" });
};

type DecisionSchema = Parameters<typeof parseOrFail<{ payload: { variantId: string; sha256: string } }>>[0];
const decisionHandler = (
  schema: DecisionSchema, next: "approved" | "rejected", settled: readonly string[],
  stampCol: "approved_at" | "rejected_at", notStagedMsg: string,
): ActionHandler => ({
  resolveTarget: mediaTarget("media_variant", "image_variants", true),
  async handle({ tx, command, binding, clock }) {
    const { payload } = parseOrFail(schema, command);
    const row = await loadVariant(tx, binding.tenantId, payload.variantId);
    const now = clock(); // Judge expiry and stamp decision after row lock.
    if (settled.includes(row.status)) {
      assertDigest(row.sha256, payload.sha256);
      return { result: toJson(variantRecord(row)) };
    }
    const expired = row.status === "expired"
      || (row.status === "staged" && row.expires_at !== null && now.getTime() >= row.expires_at.getTime());
    if (next === "approved" && expired)
      throw new Conflict("The staged image expired", { reason: "variant_expired" });
    if (row.status !== "staged")
      throw new Conflict(notStagedMsg, { reason: "variant_not_staged", status: row.status });
    assertDigest(row.sha256, payload.sha256);
    const updated = (await one<VariantRow>(tx,
      `UPDATE image_variants SET status=$3, ${stampCol}=$4 WHERE tenant_id=$1 AND id=$2 RETURNING ${variantColumns}`,
      [binding.tenantId, payload.variantId, next, now]))!;
    return {
      result: toJson(variantRecord(updated)),
      event: { type: `media.variant.${next}`, payload: { variantId: payload.variantId, sha256: payload.sha256 } },
    };
  },
});

export const imageHandlers: Readonly<Record<string, ActionHandler>> = Object.freeze({
  "media.asset.upload": {
    resolveTarget: mediaTarget("media_asset", "media_assets", false),
    async handle({ tx, command, binding, now, config }) {
      const { payload } = parseOrFail(uploadAssetCommandSchema, command);
      const stored = await imageDeps(config).store.head(mediaObjectKeys.asset(binding.tenantId, payload.sha256));
      if (stored?.size !== payload.byteLength)
        throw new Conflict("The uploaded image is not stored", { reason: "upload_missing" });
      if (payload.byteLength > MEDIA_LIMITS.fileBytes) throw new ValidationFailed("Image is too large");
      await tx.query(
        `INSERT INTO media_assets
           (tenant_id,id,sha256,content_type,byte_length,width,height,origin,variant_id,created_by,created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'upload',NULL,$8,$9) ON CONFLICT (tenant_id,sha256) DO NOTHING`,
        [binding.tenantId, payload.assetId, payload.sha256, payload.contentType,
          payload.byteLength, payload.width, payload.height, binding.actorId, now]);
      const row = (await one<AssetRow>(tx,
        `SELECT ${assetColumns} FROM media_assets WHERE tenant_id=$1 AND sha256=$2`,
        [binding.tenantId, payload.sha256]))!;
      return { result: toJson(assetRecord(row)) };
    },
  },
  "media.variant.generate": {
    resolveTarget: mediaTarget("media_variant", "image_variants", false),
    async handle({ tx, command, binding, now, config }) {
      const { payload } = parseOrFail(generateVariantCommandSchema, command);
      const source = await one<{ sha256: string }>(tx,
        "SELECT sha256 FROM media_assets WHERE tenant_id=$1 AND id=$2", [binding.tenantId, payload.sourceAssetId]);
      if (!source) throw new NotFound("Source image not found");
      const { priceMinor, currency } = imagePrice(imageDeps(config).config, payload.preset);
      const inserted = await tx.query(
        `INSERT INTO image_variants
           (tenant_id,id,source_asset_id,source_sha256,preset,params,price_minor,currency,created_by,created_at)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10) ON CONFLICT (tenant_id,id) DO NOTHING`,
        [binding.tenantId, payload.variantId, payload.sourceAssetId, source.sha256, payload.preset,
          JSON.stringify(payload.params), priceMinor, currency, binding.actorId, now]);
      if (inserted.rowCount !== 1) throw new Conflict("Variant ID is already in use", { reason: "id_in_use" });
      return {
        result: toJson(variantRecord((await findVariant(tx, binding.tenantId, payload.variantId))!)),
        event: { type: "media.variant.requested", payload: { variantId: payload.variantId } },
      };
    },
  },
  "media.variant.approve": decisionHandler(
    approveVariantCommandSchema, "approved", ["approved", "promoted"], "approved_at", "The image is not ready to approve"),
  "media.variant.reject": decisionHandler(
    rejectVariantCommandSchema, "rejected", ["rejected"], "rejected_at", "The image is not waiting for a decision"),
  "media.variant.stage": {
    resolveTarget: mediaTarget("media_variant", "image_variants", true),
    async handle({ tx, command, binding, now }) {
      const { payload } = parseOrFail(stageVariantCommandSchema, command);
      const allowed = findAllowedModel(payload.adapter, payload.modelId);
      if (!allowed || allowed.license !== payload.modelLicense) throw new ValidationFailed("That model is not allowed");
      const row = await loadVariant(tx, binding.tenantId, payload.variantId);
      if (row.status === "staged" && row.sha256 === payload.sha256) return { result: toJson(variantRecord(row)) };
      if (row.status !== "running")
        throw new Conflict("The image job is not running", { reason: "variant_not_running", status: row.status });
      const updated = (await one<VariantRow>(tx,
        `UPDATE image_variants SET status='staged', sha256=$3, matte_sha256=$4, background_sha256=$5,
           adapter=$6, model_id=$7, model_license=$8, workflow_hash=$9, prompt_text=$10,
           provider_job_id=COALESCE(provider_job_id,$11), vendor_cost_micros=$12, staged_at=$13, expires_at=$14
         WHERE tenant_id=$1 AND id=$2 RETURNING ${variantColumns}`,
        [binding.tenantId, payload.variantId, payload.sha256, payload.matteSha256, payload.backgroundSha256,
          payload.adapter, payload.modelId, payload.modelLicense, payload.workflowHash, payload.promptText,
          payload.providerJobId, payload.vendorCostMicros, now,
          new Date(now.getTime() + MEDIA_LIMITS.stagingDays * DAY_MS)]))!;
      return {
        result: toJson(variantRecord(updated)),
        event: { type: "media.variant.staged", payload: { variantId: payload.variantId, sha256: payload.sha256 } },
      };
    },
  },
  "media.variant.fail": {
    resolveTarget: mediaTarget("media_variant", "image_variants", true),
    async handle({ tx, command, binding }) {
      const { payload } = parseOrFail(failVariantCommandSchema, command);
      const row = await loadVariant(tx, binding.tenantId, payload.variantId);
      if (row.status === "failed") return { result: toJson(variantRecord(row)) };
      if (payload.expectStatus && row.status !== payload.expectStatus)
        throw new Conflict("The image job moved on", { reason: "variant_changed", status: row.status });
      if (row.status !== "queued" && row.status !== "running")
        throw new Conflict("The image job already finished", { reason: "variant_not_running", status: row.status });
      const updated = (await one<VariantRow>(tx,
        `UPDATE image_variants SET status='failed', failure_reason=$3, provider_job_id=COALESCE(provider_job_id,$4)
         WHERE tenant_id=$1 AND id=$2 RETURNING ${variantColumns}`,
        [binding.tenantId, payload.variantId, payload.reason, payload.providerJobId]))!;
      return {
        result: toJson(variantRecord(updated)),
        event: { type: "media.variant.failed", payload: { variantId: payload.variantId, reason: payload.reason } },
      };
    },
  },
});
