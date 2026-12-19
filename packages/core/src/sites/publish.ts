import { siteObjectKeys, type SiteObjectStore } from "@zs/contracts";
import { ensureBlobStored } from "./blobs.js";
import type { VerifiedRelease } from "./compiler.js";
import { forEachLimited, STORE_CONCURRENCY } from "./limit.js";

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
