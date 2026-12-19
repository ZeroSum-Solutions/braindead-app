// G-2: signed staged grant awaiting same-origin owner confirmation before connecting.
import { createHash } from "node:crypto";
import { connectGoogleCalendarInputSchema } from "@zs/contracts";
import { signTupleToken, verifyTupleToken, type OAuthStateSecrets } from "./oauth-state.js";

const PREFIX = "zgg1.";
export const PENDING_GRANT_LIFETIME_MS = 600_000;
export const MAX_PENDING_GRANT_LENGTH = 3500;
export interface PendingGrant {
  readonly tenantId: string; readonly actorId: string; readonly resourceId: string; readonly connectionId: string;
  readonly accountEmail: string | null; readonly scope: string; readonly refreshTokenSealed: string; readonly expiresAt: number;
}
export const pendingGrantId = (token: string) => createHash("sha256").update(token, "utf8").digest("base64url");
export const signPendingGrant = (secret: string, g: PendingGrant): string | null => {
  const token = signTupleToken(PREFIX, secret, [
    g.tenantId.toLowerCase(), g.actorId.toLowerCase(), g.resourceId.toLowerCase(), g.connectionId.toLowerCase(),
    g.accountEmail, g.scope, g.refreshTokenSealed, g.expiresAt,
  ]);
  return token.length <= MAX_PENDING_GRANT_LENGTH ? token : null;
};
export function verifyPendingGrant(secrets: OAuthStateSecrets, token: string | undefined, now: Date): PendingGrant | null {
  const f = verifyTupleToken(PREFIX, secrets, token, MAX_PENDING_GRANT_LENGTH, 8, now);
  if (!f) return null;
  const input = connectGoogleCalendarInputSchema.safeParse({
    connectionId: f[3], resourceId: f[2], accountEmail: f[4], scope: f[5], refreshTokenSealed: f[6],
  });
  return input.success ? { tenantId: f[0] as string, actorId: f[1] as string, ...input.data, expiresAt: f[7] as number } : null;
}
