import type { SiteObjectReader } from "@zs/contracts";

// Structural subset of Cloudflare's R2Bucket so no Workers type package is required.
export interface R2ObjectBodyLike {
  arrayBuffer(): Promise<ArrayBuffer>;
  readonly httpMetadata?: { readonly contentType?: string | undefined } | undefined;
  readonly etag?: string | undefined;
  readonly httpEtag?: string | undefined;
}
export interface R2BucketLike { get(key: string): Promise<R2ObjectBodyLike | null> }

export const r2Reader = (bucket: R2BucketLike): SiteObjectReader => ({
  async get(key) {
    const object = await bucket.get(key);
    return object ? {
      body: new Uint8Array(await object.arrayBuffer()),
      contentType: object.httpMetadata?.contentType ?? null,
      etag: object.etag ?? object.httpEtag ?? "",
    } : null;
  },
});
