// Manage tokens (booking-self-service.md BS-1). Signed tenant+booking bearer token.
import { createHmac, timingSafeEqual } from "node:crypto";

export interface ManageSecrets {
  readonly current: string;
  readonly previous?: string | undefined; // Verifies only during rotation.
}
export interface ManageRef {
  readonly tenantId: string;
  readonly bookingId: string;
  readonly expiresAt: number; // Unix seconds; dead from this instant on.
}

export const uuidBytes = (uuid: string): Buffer => Buffer.from(uuid.replaceAll("-", ""), "hex");
export const uuidText = (bytes: Buffer): string => {
  const h = bytes.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
};

/** Shared canonical base64url HMAC token codec (checks every secret in constant time). */
export function hmacCodec(
  prefix: string, pattern: RegExp, payloadBytes: number, tagBytes: number,
  derive: (secret: string) => string | Buffer = (s) => s,
) {
  const tag = (secret: string, msg: string) =>
    createHmac("sha256", derive(secret)).update(msg).digest().subarray(0, tagBytes);
  return {
    sign: (secret: string, parts: Buffer[], msg: string) =>
      prefix + Buffer.concat([...parts, tag(secret, msg)]).toString("base64url"),
    open: <R>(secrets: ManageSecrets, token: string, decode: (bytes: Buffer) => { msg: string; ref: R }): R | null => {
      if (!pattern.test(token)) return null;
      const body = token.slice(prefix.length);
      const bytes = Buffer.from(body, "base64url");
      // Re-encoding proves canonical base64url text (no stray trailing bits).
      if (bytes.length !== payloadBytes + tagBytes || bytes.toString("base64url") !== body) return null;
      const { msg, ref } = decode(bytes);
      const given = bytes.subarray(payloadBytes);
      let valid = false;
      for (const s of [secrets.current, secrets.previous])
        if (s !== undefined && timingSafeEqual(given, tag(s, msg))) valid = true;
      return valid ? ref : null;
    },
  };
}

// BS-1: derive signing key from the booking-key secret so no new secret is deployed.
const CODEC = hmacCodec("zsm1_", /^zsm1_[A-Za-z0-9_-]{70}$/, 36, 16,
  (s) => createHmac("sha256", s).update("zs:booking-manage:v1").digest());

/** Whole second >= booking start; clamped to uint32 (year 2106) so signing never throws post-commit. */
export const manageExpiry = (startsAt: Date | string): number =>
  Math.min(0xffffffff, Math.ceil(new Date(startsAt).getTime() / 1000));

export function signManageToken(secret: string, ref: ManageRef): string {
  const tenantId = ref.tenantId.toLowerCase(), bookingId = ref.bookingId.toLowerCase();
  if (!Number.isInteger(ref.expiresAt) || ref.expiresAt < 0 || ref.expiresAt > 0xffffffff)
    throw new RangeError("Token expiry out of range");
  const expiry = Buffer.alloc(4);
  expiry.writeUInt32BE(ref.expiresAt);
  return CODEC.sign(secret, [uuidBytes(tenantId), uuidBytes(bookingId), expiry],
    `zsm1:${tenantId}:${bookingId}:${ref.expiresAt}`);
}

export const verifyManageToken = (secrets: ManageSecrets, token: string): ManageRef | null =>
  CODEC.open(secrets, token, (b) => {
    const tenantId = uuidText(b.subarray(0, 16)), bookingId = uuidText(b.subarray(16, 32));
    const expiresAt = b.readUInt32BE(32);
    return { msg: `zsm1:${tenantId}:${bookingId}:${expiresAt}`, ref: { tenantId, bookingId, expiresAt } };
  });
