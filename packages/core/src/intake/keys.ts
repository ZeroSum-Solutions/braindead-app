// Public booking keys (public-intake.md P-2): signed tenant+page identifier.
import { hmacCodec, uuidBytes, uuidText, type ManageSecrets } from "../booking/manage-token.js";

export type BookingKeySecrets = ManageSecrets;
export interface BookingPageRef { readonly tenantId: string; readonly pageId: string }

const CODEC = hmacCodec("zsb1_", /^zsb1_[A-Za-z0-9_-]{64}$/, 32, 16);

export function signBookingKey(secret: string, ref: BookingPageRef): string {
  const tenantId = ref.tenantId.toLowerCase(), pageId = ref.pageId.toLowerCase();
  return CODEC.sign(secret, [uuidBytes(tenantId), uuidBytes(pageId)], `zsb1:${tenantId}:${pageId}`);
}

export const verifyBookingKey = (secrets: BookingKeySecrets, key: string): BookingPageRef | null =>
  CODEC.open(secrets, key, (b) => {
    const tenantId = uuidText(b.subarray(0, 16)), pageId = uuidText(b.subarray(16, 32));
    return { msg: `zsb1:${tenantId}:${pageId}`, ref: { tenantId, pageId } };
  });
