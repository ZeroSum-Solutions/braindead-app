// Connections C-24, S8: constant-time base64 HMAC-SHA256 verification on raw Shopify webhook bytes.
import { verifyHmacTags } from "../connections/shared.js";

export const verifyWebhookHmac = (
  secrets: { readonly current: string; readonly previous?: string },
  rawBody: Uint8Array,
  header: string | null | undefined,
): boolean => header !== null && header !== undefined && verifyHmacTags(secrets, rawBody, header, "base64", false);
