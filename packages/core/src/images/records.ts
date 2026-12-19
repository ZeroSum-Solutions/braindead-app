// IM-1: image row types and RLS-scoped record mappers.
import type {
  ImageAdapter, ImageFailureReason, ImagePreset, ImageStatus, ImageVariant, MediaAsset, MediaContentType,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { many, one, optIso } from "../automation/worker-loop.js";
import { iso } from "../crm/rows.js";

export interface AssetRow {
  id: string; sha256: string; content_type: MediaContentType; byte_length: number; width: number; height: number;
  origin: "upload" | "variant"; variant_id: string | null; created_by: string; created_at: Date;
}
export const assetColumns =
  "id, sha256, content_type, byte_length, width, height, origin, variant_id, created_by, created_at";
export const assetRecord = (r: AssetRow): MediaAsset => ({
  id: r.id, sha256: r.sha256, contentType: r.content_type, byteLength: r.byte_length, width: r.width,
  height: r.height, origin: r.origin, variantId: r.variant_id, createdBy: r.created_by, createdAt: iso(r.created_at),
});

export interface VariantRow {
  id: string; source_asset_id: string; source_sha256: string; preset: ImagePreset; params: Record<string, unknown>;
  status: ImageStatus; failure_reason: ImageFailureReason | null; sha256: string | null; matte_sha256: string | null;
  background_sha256: string | null; adapter: ImageAdapter | null; model_id: string | null;
  model_license: string | null; workflow_hash: string | null; prompt_text: string | null;
  provider_job_id: string | null; price_minor: number; currency: string; vendor_cost_micros: string | null;
  created_by: string; created_at: Date; staged_at: Date | null; expires_at: Date | null;
  approved_at: Date | null; promoted_at: Date | null; rejected_at: Date | null;
}
export const variantColumns =
  `id, source_asset_id, source_sha256, preset, params, status, failure_reason, sha256, matte_sha256,
   background_sha256, adapter, model_id, model_license, workflow_hash, prompt_text, provider_job_id,
   price_minor, currency, vendor_cost_micros::text AS vendor_cost_micros, created_by, created_at,
   staged_at, expires_at, approved_at, promoted_at, rejected_at`;

export const variantRecord = (r: VariantRow): ImageVariant => ({
  id: r.id, sourceAssetId: r.source_asset_id, sourceSha256: r.source_sha256, preset: r.preset, params: r.params,
  status: r.status, failureReason: r.failure_reason, sha256: r.sha256, matteSha256: r.matte_sha256,
  backgroundSha256: r.background_sha256, adapter: r.adapter, modelId: r.model_id, modelLicense: r.model_license,
  workflowHash: r.workflow_hash, promptText: r.prompt_text, providerJobId: r.provider_job_id,
  priceMinor: r.price_minor, currency: r.currency,
  vendorCostMicros: r.vendor_cost_micros === null ? null : Number(r.vendor_cost_micros),
  createdBy: r.created_by, createdAt: iso(r.created_at), stagedAt: optIso(r.staged_at),
  expiresAt: optIso(r.expires_at), approvedAt: optIso(r.approved_at), promotedAt: optIso(r.promoted_at),
  rejectedAt: optIso(r.rejected_at),
});

export const findVariant = (tx: Transaction, tenantId: string, id: string, lock = false) =>
  one<VariantRow>(tx,
    `SELECT ${variantColumns} FROM image_variants WHERE tenant_id=$1 AND id=$2${lock ? " FOR UPDATE" : ""}`,
    [tenantId, id]);
export const listVariants = async (tx: Transaction, tenantId: string): Promise<ImageVariant[]> =>
  (await many<VariantRow>(tx,
    `SELECT ${variantColumns} FROM image_variants WHERE tenant_id=$1 ORDER BY created_at DESC, id LIMIT 200`,
    [tenantId])).map(variantRecord);
export const listAssets = async (tx: Transaction, tenantId: string): Promise<MediaAsset[]> =>
  (await many<AssetRow>(tx,
    `SELECT ${assetColumns} FROM media_assets WHERE tenant_id=$1 ORDER BY created_at DESC, id LIMIT 200`,
    [tenantId])).map(assetRecord);
