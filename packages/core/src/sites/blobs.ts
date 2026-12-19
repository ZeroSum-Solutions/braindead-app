// hub-access.md H-16, H-17: content-addressed blobs & release file upload under `t/<tenant>/blobs/<sha256>`.
import {
  SITE_BLOB_MAX_BYTES, sha256HexSchema, siteBlobTypeSchema, siteObjectKeys, ValidationFailed,
  type SiteBlob, type SiteBlobType, type SiteObjectStore,
} from "@zs/contracts";
import { SiteStoreUnavailable, validationError } from "../edge/errors.js";
import { readImageInfo } from "../images/png.js";
import { sha256Hex, type SiteBlobReader, type VerifiedRelease } from "./compiler.js";
import { forEachLimited, STORE_CONCURRENCY } from "./limit.js";

const wrapStore = <T>(p: Promise<T>) => p.catch((cause: unknown) => { throw new SiteStoreUnavailable({ cause }); });
const missingBlob = (digest: string) =>
  validationError("The spec names a picture that was not uploaded", [{ path: ["spec"], message: `Blob ${digest} was not uploaded` }]);
export function sniffBlobType(bytes: Uint8Array): SiteBlobType | null {
  if (bytes.length >= 13 && /^GIF8[79]a$/.test(String.fromCharCode(...bytes.subarray(0, 6)))) return "image/gif";
  const info = readImageInfo(bytes);
  return info ? siteBlobTypeSchema.parse(info.contentType) : null;
}
export async function ensureBlobStored(
  store: Pick<SiteObjectStore, "head" | "put">, key: string, bytes: Uint8Array, contentType: string,
  wrap: <T>(p: Promise<T>) => Promise<T> = (p) => p,
): Promise<boolean> {
  const wrongSize = () => new Error("A stored blob has the wrong size");
  const existing = await wrap(store.head(key));
  if (existing) { if (existing.size !== bytes.byteLength) throw wrongSize(); return false; }
  const written = await wrap(store.put(key, bytes, { contentType, onlyIf: { absent: true } }));
  if (!written && (await wrap(store.head(key)))?.size !== bytes.byteLength) throw wrongSize();
  return written !== null;
}
/** Stores each release file once under `t/<tenant>/blobs/<sha256>` before dispatch. */
export async function storeReleaseFiles(
  store: SiteObjectStore, tenantId: string, release: VerifiedRelease,
): Promise<ReadonlySet<string>> {
  const unique = new Map(release.files.map((file) => [file.sha256, file]));
  await forEachLimited([...unique.values()], STORE_CONCURRENCY, async (file) => {
    await ensureBlobStored(store, siteObjectKeys.blob(tenantId, file.sha256), release.bytes.get(file.path)!, "application/octet-stream");
  });
  return new Set(unique.keys());
}
export const createBlobReader = (store: Pick<SiteObjectStore, "get">, tenantId: string): SiteBlobReader => ({
  async read(digest) {
    const p = sha256HexSchema.safeParse(digest);
    if (!p.success) throw validationError("The spec names an invalid picture digest",
      [{ path: ["spec"], message: "A blob digest is 64 lowercase hex characters" }]);
    const obj = await wrapStore(store.get(siteObjectKeys.blob(tenantId, p.data)));
    if (!obj) throw missingBlob(p.data);
    if (sha256Hex(obj.body) !== p.data) throw new Error("A stored blob does not match its digest");
    return obj.body;
  },
});
export const noBlobs: SiteBlobReader = { async read(digest) { throw missingBlob(digest); } };
export async function putSiteBlob(
  store: Pick<SiteObjectStore, "head" | "put">, tenantId: string, digest: unknown, bytes: Uint8Array,
): Promise<SiteBlob> {
  const p = sha256HexSchema.safeParse(digest);
  if (!p.success) throw validationError("Invalid request", [{ path: ["sha256"], message: "Lowercase hex SHA-256" }]);
  if (!bytes.byteLength || bytes.byteLength > SITE_BLOB_MAX_BYTES) throw new ValidationFailed("Picture size is not allowed");
  const mediaType = sniffBlobType(bytes);
  if (!mediaType) throw new ValidationFailed("Not a supported picture");
  if (sha256Hex(bytes) !== p.data) throw new ValidationFailed("The bytes do not match the SHA-256 in the path");
  const created = await ensureBlobStored(store, siteObjectKeys.blob(tenantId, p.data), bytes, mediaType, wrapStore);
  return { sha256: p.data, bytes: bytes.byteLength, mediaType, created };
}
