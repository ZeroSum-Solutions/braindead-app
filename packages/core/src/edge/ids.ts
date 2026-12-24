import { createHash } from "node:crypto";

/** Deterministic RFC 9562 v8 UUID so retries rebuild the exact stored command. */
export function derivedId(...parts: readonly string[]): string {
  const hex = createHash("sha256").update(parts.join("\u0000")).digest("hex");
  const variant = ((Number.parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** connections.md C-33: the ID of a matched order reply's first proposal. No caller can choose an approval ID, so only that draft writes it. */
export const orderReplyApprovalId = (tenantId: string, replyId: string) => derivedId(tenantId, replyId, "order-reply-approval");
