import { z } from "zod";
import {
  actionOutSchema, idCmdSchema, idSchema, instantSchema, int, intRange, jsonValueSchema, listResponseSchema,
  nonnegInt, obj, posInt, sha256Schema, trimmedPgText, unique, type JsonValue,
} from "./primitives.js";

/** M4b site releases and Worker edge objects (hub-access.md H-15, H-16). */
export const SITE_LIMITS = Object.freeze({ files: 500, fileBytes: 10 * 1024 * 1024, totalBytes: 50 * 1024 * 1024, pathLength: 200 });
export const sitePathSchema = z.string().min(1).max(SITE_LIMITS.pathLength)
  .regex(/^[A-Za-z0-9._~-]+(\/[A-Za-z0-9._~-]+)*$/, "Relative path of letters, digits and ._~- segments")
  .refine((p) => p.split("/").every((s) => s !== "." && s !== ".."), "No . or .. segments");
export const sha256HexSchema = sha256Schema;
export const siteMediaTypeSchema = z.string().max(100)
  .regex(/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*(; ?charset=[a-z0-9_-]+)?$/i, "A media type");
export const siteHostSchema = z.string().trim().toLowerCase().max(253)
  .transform((h) => (h.endsWith(".") ? h.slice(0, -1) : h))
  .pipe(z.string().regex(/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/, "A DNS host name"));
export const siteNameSchema = trimmedPgText(1, 200);
export const siteFileSchema = obj({
  path: sitePathSchema, mediaType: siteMediaTypeSchema, sha256: sha256HexSchema, bytes: intRange(0, SITE_LIMITS.fileBytes),
});
export type SiteFile = z.infer<typeof siteFileSchema>;
export const siteFilesSchema = z.array(siteFileSchema).min(1).max(SITE_LIMITS.files)
  .refine((files) => unique(files.map((f) => f.path)), "Each path appears once")
  .refine((files) => files.every((f, i) => i === 0 || files[i - 1]!.path < f.path), "Files are sorted by path")
  .refine((files) => files.reduce((s, f) => s + f.bytes, 0) <= SITE_LIMITS.totalBytes, "Release is too large");
export const siteSpecSchema = z.record(z.string(), jsonValueSchema);
export type SiteSpec = Record<string, JsonValue>;
export const plainSiteSpecSchema = obj({
  kind: z.literal("plain"), title: trimmedPgText(1, 120), tagline: trimmedPgText(1, 200).optional(),
  sections: z.array(obj({ heading: trimmedPgText(1, 120), body: trimmedPgText(1, 2000) })).max(20).default([]),
});

// Below Vercel Functions' 4.5 MB body limit so uploads never trip a platform 413 before the app runs (H-16).
export const SITE_BLOB_MAX_BYTES = 4 * 1024 * 1024;
export const SITE_BLOB_TYPES = Object.freeze(["image/png", "image/jpeg", "image/webp", "image/gif"] as const);
export const siteBlobTypeSchema = z.enum(SITE_BLOB_TYPES);
export const siteBlobSchema = obj({
  sha256: sha256HexSchema, bytes: intRange(1, SITE_BLOB_MAX_BYTES), mediaType: siteBlobTypeSchema, created: z.boolean(),
});
export async function siteReleaseDigest(files: readonly Pick<SiteFile, "path" | "sha256">[]): Promise<string> {
  const text = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((f) => `${f.path}\u0000${f.sha256}\n`).join("");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const siteCmd = <A extends string, P extends z.ZodType & z.ZodObject<{ siteId: z.ZodType }>>(
  a: A, p: P,
) => idCmdSchema(a, "site", p, "siteId");
export const createSiteInputSchema = obj({ siteId: idSchema, name: siteNameSchema });
export const createSiteCommandSchema = siteCmd("site.create", createSiteInputSchema);
export const publishSiteReleaseInputSchema = obj({
  siteId: idSchema, releaseId: idSchema, spec: siteSpecSchema, entry: sitePathSchema, digest: sha256HexSchema,
  files: siteFilesSchema, expectedCurrentReleaseId: idSchema.nullable().optional(),
}).refine((v) => v.files.some((f) => f.path === v.entry), "The entry must be one of the files");
export const publishSiteReleaseCommandSchema = idCmdSchema("site.release.publish", "site", publishSiteReleaseInputSchema, "siteId");
export const activateSiteReleaseInputSchema = obj({
  siteId: idSchema, releaseId: idSchema, expectedCurrentReleaseId: idSchema.nullable(),
});
export const activateSiteReleaseCommandSchema = siteCmd("site.release.activate", activateSiteReleaseInputSchema);

export const siteRecordSchema = obj({
  id: idSchema, name: z.string(), currentReleaseId: idSchema.nullable(), pointerVersion: nonnegInt,
  hosts: z.array(z.string()), createdAt: instantSchema, updatedAt: instantSchema,
});
export type SiteRecord = z.infer<typeof siteRecordSchema>;
export const siteReleaseRecordSchema = obj({
  id: idSchema, siteId: idSchema, number: posInt, entry: z.string(), digest: sha256HexSchema,
  fileCount: int, totalBytes: int, createdBy: idSchema, createdAt: instantSchema,
});
export type SiteReleaseRecord = z.infer<typeof siteReleaseRecordSchema>;
export const siteReleaseDetailSchema = siteReleaseRecordSchema.extend({ spec: siteSpecSchema, files: z.array(siteFileSchema) });
export const siteOutputSchema = actionOutSchema(siteRecordSchema);
export const siteReleaseOutputSchema = actionOutSchema(obj({ site: siteRecordSchema, release: siteReleaseRecordSchema }));
export const siteEdgeStatusSchema = z.enum(["synced", "pending"]);
export type SiteEdgeStatus = z.infer<typeof siteEdgeStatusSchema>;
export const siteReleaseResponseSchema = siteReleaseOutputSchema.extend({ edge: siteEdgeStatusSchema });
export const siteSyncResponseSchema = obj({ site: siteRecordSchema, edge: siteEdgeStatusSchema });
export const createSiteRequestSchema = obj({ name: siteNameSchema });
export const publishSiteRequestSchema = obj({ spec: siteSpecSchema, expectedCurrentReleaseId: idSchema.nullable().optional() });
export const SITE_PREVIEW_HTML_BYTES = 1024 * 1024;
export const sitePreviewSchema = obj({
  entry: sitePathSchema, digest: sha256HexSchema, files: z.array(siteFileSchema), entryHtml: z.string().nullable(),
});
export type SitePreview = z.infer<typeof sitePreviewSchema>;
export const activateSiteReleaseRequestSchema = obj({ expectedCurrentReleaseId: idSchema.nullable() });
export const siteListSchema = listResponseSchema(siteRecordSchema);
export const siteReleaseListSchema = listResponseSchema(siteReleaseRecordSchema);

export const SITE_OBJECT_FORMAT = 1;
const pointerBase = { format: z.literal(SITE_OBJECT_FORMAT), host: z.string(), assignment: posInt };
export const siteHostLivePointerSchema = obj({
  ...pointerBase, tenantId: idSchema, siteId: idSchema, releaseId: idSchema, version: posInt,
});
export const siteHostRetiredPointerSchema = obj({ ...pointerBase, retired: z.literal(true) });
export const siteHostPointerSchema = z.union([siteHostLivePointerSchema, siteHostRetiredPointerSchema]);
export type SiteHostPointer = z.infer<typeof siteHostPointerSchema>;
export const siteReleaseManifestSchema = obj({
  format: z.literal(SITE_OBJECT_FORMAT), tenantId: idSchema, siteId: idSchema, releaseId: idSchema,
  entry: sitePathSchema, digest: sha256HexSchema, files: z.array(siteFileSchema),
});
export type SiteReleaseManifest = z.infer<typeof siteReleaseManifestSchema>;
/** Every tenant object lives under `t/<tenantId>/`; Worker builds file keys from pointer tenant + digest. */
export const siteObjectKeys = Object.freeze({
  blob: (tenantId: string, sha256: string) => `t/${tenantId}/blobs/${sha256}`,
  manifest: (tenantId: string, releaseId: string) => `t/${tenantId}/releases/${releaseId}/manifest.json`,
  host: (host: string) => `hosts/${host}`,
});
export interface SiteStoredObject { readonly body: Uint8Array; readonly contentType: string | null; readonly etag: string }
export type SitePutCondition = { readonly etagMatches: string } | { readonly absent: true };
export interface SiteObjectStore {
  get(key: string): Promise<SiteStoredObject | null>;
  head(key: string): Promise<{ readonly etag: string; readonly size: number } | null>;
  put(
    key: string, body: Uint8Array, options: { readonly contentType: string; readonly onlyIf?: SitePutCondition },
  ): Promise<{ readonly etag: string } | null>;
  delete(key: string): Promise<void>;
}
export type SiteObjectReader = Pick<SiteObjectStore, "get">;

/** H-15 step 7 / X-12: refuse server-derived top-level keys on token publish/preview specs. */
export const TOKEN_SPEC_REFUSED_KEYS = Object.freeze(["tenantId", "origin", "trackBase", "signup"] as const);
const tokenSiteSpecSchema = siteSpecSchema.refine(
  (spec) => !TOKEN_SPEC_REFUSED_KEYS.some((key) => Object.hasOwn(spec, key)),
  { message: `The spec may not set ${TOKEN_SPEC_REFUSED_KEYS.join(", ")}` },
);
export const tokenPublishSiteRequestSchema = obj({ spec: tokenSiteSpecSchema, expectedCurrentReleaseId: idSchema.nullable().optional() });
export const tokenPreviewSiteRequestSchema = obj({ spec: tokenSiteSpecSchema });
export type ActivateSiteReleaseCommand = z.infer<typeof activateSiteReleaseCommandSchema>;
export type CreateSiteCommand = z.infer<typeof createSiteCommandSchema>;
export type PublishSiteReleaseCommand = z.infer<typeof publishSiteReleaseCommandSchema>;
export type SiteBlob = z.infer<typeof siteBlobSchema>; export type SiteBlobType = z.infer<typeof siteBlobTypeSchema>;
export type SiteHostLivePointer = z.infer<typeof siteHostLivePointerSchema>; export type SiteOutput = z.infer<typeof siteOutputSchema>;
export type SiteReleaseDetail = z.infer<typeof siteReleaseDetailSchema>;
export type SiteReleaseOutput = z.infer<typeof siteReleaseOutputSchema>;
export type SiteReleaseResponse = z.infer<typeof siteReleaseResponseSchema>;
export type SiteSyncResponse = z.infer<typeof siteSyncResponseSchema>;
