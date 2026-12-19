import {
  imageParamsSchemas, type ImageFailureReason, type ImagePreset, type ImageStatus, type ImageVariant, type MediaAsset,
} from "@zs/contracts";
import { formatMinor } from "@/lib/utils";

type Tone = "success" | "info" | "warn" | "neutral" | "danger" | "accent";
export interface VariantStatusView { label: string; tone: Tone; working: boolean; summary: string }
export interface VariantActions { decide: boolean; showResult: boolean; showProvenance: boolean }
export interface ProvenanceRow { term: string; detail: string }

export const ACCEPTED_TYPES = "image/png,image/jpeg,image/webp";
export const BACKGROUND_MAX = 300;

export const PRESET_LABELS: Readonly<Record<ImagePreset, string>> = Object.freeze({
  background_remove: "Remove background",
  studio_background_swap: "Studio background",
  upscale_2k: "Enlarge to 2K",
});

export const PRESET_HINTS: Readonly<Record<ImagePreset, string>> = Object.freeze({
  background_remove: "Cuts the item out onto a clear background. The item itself is never changed.",
  studio_background_swap: "Puts the item on a new background you describe. The item itself is never changed.",
  upscale_2k:
    "Enlarges the photo to about 2048 pixels on its long side, up to 8 times its size. Fine details can change, so check them closely.",
});

export const FAILURE_MESSAGES: Readonly<Record<ImageFailureReason, string>> = Object.freeze({
  model_not_allowed: "This kind of edit is switched off for now.",
  insufficient_funds: "Your balance was too low for this edit. Add funds, then try again.",
  adapter_error: "The image service could not make this edit. Try again, or try another photo.",
  digest_mismatch: "The original photo changed or went missing before the edit ran. Upload it again.",
  matte_invalid: "We could not pick out the item clearly enough. Try a photo with a plainer background.",
  product_pixels_changed: "The edit changed the item itself, so we did not keep it.",
  size_changed: "The edit came back at the wrong size, so we did not keep it.",
  outcome_unknown:
    "We could not tell whether the image service finished this edit. Support has been told. Start a new edit if you need one now.",
  source_undecodable: "We could not read this photo for that edit. Upload it as a PNG and try again.",
  output_invalid: "The image service sent back a file we could not use, so we did not keep it.",
});

const STATUS: Readonly<Record<Exclude<ImageStatus, "failed">, VariantStatusView>> = Object.freeze({
  queued: { label: "Waiting", tone: "info", working: true, summary: "Waiting for its turn." },
  running: { label: "Working", tone: "info", working: true, summary: "Making your image. This usually takes under a minute." },
  staged: { label: "Ready to review", tone: "warn", working: false, summary: "Compare it with the original, then approve or reject it." },
  approved: { label: "Approved", tone: "success", working: true, summary: "Approved. Adding it to your images." },
  promoted: { label: "Approved", tone: "success", working: false, summary: "In your images, ready to use on your site." },
  expired: {
    label: "Expired", tone: "neutral", working: false,
    summary: "Nobody decided within 14 days, so it was removed. Make it again if you still want it.",
  },
  rejected: { label: "Rejected", tone: "neutral", working: false, summary: "You turned this one down. It will not be used." },
});

export function variantStatus(variant: Pick<ImageVariant, "status" | "failureReason">): VariantStatusView {
  if (variant.status !== "failed") return STATUS[variant.status];
  const summary = variant.failureReason ? FAILURE_MESSAGES[variant.failureReason] : "This edit could not be made. Try again.";
  return { label: "Failed", tone: "danger", working: false, summary };
}

export function variantActions(variant: Pick<ImageVariant, "status" | "sha256">): VariantActions {
  const hasBytes = variant.sha256 !== null;
  const shown = variant.status === "staged" || variant.status === "approved" || variant.status === "promoted";
  return {
    decide: variant.status === "staged" && hasBytes,
    showResult: shown && hasBytes,
    showProvenance: hasBytes && variant.status !== "queued" && variant.status !== "running",
  };
}

const ADAPTER_NAMES: Readonly<Record<string, string>> = Object.freeze({
  fake: "Test adapter (fake)", kie: "Kie.ai", fal: "fal", higgsfield: "Higgsfield", comfyui: "ComfyUI",
});
const PROV_FIELDS = [
  ["adapter", "Made with"], ["modelId", "Model"], ["modelLicense", "Licence"],
  ["promptText", "Prompt"], ["workflowHash", "Workflow"], ["providerJobId", "Vendor job"],
] as const;

export const formatPrice = (v: Pick<ImageVariant, "priceMinor" | "currency">) => formatMinor(v.priceMinor, v.currency.toUpperCase());

/** Full provenance shown to the approver (vendor cost stays out). */
export function provenanceRows(variant: ImageVariant): ProvenanceRow[] {
  const rows: ProvenanceRow[] = [{ term: "Price", detail: formatPrice(variant) }];
  for (const [key, term] of PROV_FIELDS) {
    const val = variant[key];
    if (val) rows.push({ term, detail: key === "adapter" ? (ADAPTER_NAMES[val] ?? val) : val });
  }
  return rows;
}

export function variantTitle(variant: Pick<ImageVariant, "preset" | "params">): string {
  const desc = variant.preset === "studio_background_swap" ? variant.params.backgroundDescription : undefined;
  return typeof desc === "string" && desc.trim() ? `${PRESET_LABELS[variant.preset]}: ${desc.trim()}` : PRESET_LABELS[variant.preset];
}

export function generateRequest(sourceAssetId: string | null, preset: ImagePreset, backgroundDescription: string):
  { ok: true; request: { sourceAssetId: string; preset: ImagePreset; params: Record<string, string> } } | { ok: false; why: string } {
  if (!sourceAssetId) return { ok: false, why: "Upload or pick a photo first." };
  const params: Record<string, string> = preset === "studio_background_swap"
    ? { aspectRatio: "source", backgroundDescription: backgroundDescription.trim() }
    : { aspectRatio: "source" };
  if (preset === "studio_background_swap") {
    if (!params.backgroundDescription) return { ok: false, why: "Describe the background first." };
    if (params.backgroundDescription.length > BACKGROUND_MAX) {
      return { ok: false, why: `Keep the background description to ${BACKGROUND_MAX} characters.` };
    }
  }
  return imageParamsSchemas[preset].safeParse(params).success
    ? { ok: true, request: { sourceAssetId, preset, params } }
    : { ok: false, why: "This description cannot be used. Try other words." };
}

const byNewest = <T extends { createdAt: string }>(list: T[]) => list.sort((a, b) => b.createdAt.localeCompare(a.createdAt));

export const variantsOf = (variants: readonly ImageVariant[] | undefined, assetId: string | null): ImageVariant[] =>
  variants && assetId ? byNewest(variants.filter((v) => v.sourceAssetId === assetId)) : [];

export const uploadedPhotos = (assets: readonly MediaAsset[] | undefined, keep: string | null = null): MediaAsset[] =>
  byNewest((assets ?? []).filter((a) => a.origin === "upload" || a.id === keep));

export const pickedPhoto = (photos: readonly MediaAsset[], picked: string | null): string | null =>
  photos.find((p) => p.id === picked)?.id ?? photos[0]?.id ?? null;
