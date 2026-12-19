import { randomUUID } from "node:crypto";
import { SignJWT } from "jose";
import { startAuthSession, upsertAuthUser, type TestDatabase, type TwoTenantFixture } from "@zs/db/testing";

export async function signToken(
  m: { tenantId: string; actorId: string; sessionId: string }, secret: string, now = new Date(), ttl = 3600,
) {
  const iat = Math.floor(now.getTime() / 1000);
  return new SignJWT({ role: "authenticated", session_id: m.sessionId, app_metadata: { tenant_id: m.tenantId } })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" }).setSubject(m.actorId).setAudience("authenticated")
    .setIssuedAt(iat).setExpirationTime(iat + ttl).sign(new TextEncoder().encode(secret));
}

export async function signedInMember(
  db: TestDatabase, fx: TwoTenantFixture, tenantId: string, role: "owner" | "staff" | null, secret: string,
  now = new Date(), ttl = 3600,
) {
  const memberId = randomUUID(), email = `${role ?? "outsider"}-${memberId.slice(0, 8)}@example.com`;
  const actorId = await upsertAuthUser(db.pool, { email, appMetadata: { tenant_id: tenantId } });
  const sessionId = await startAuthSession(db.pool, actorId);
  if (role) {
    await fx.service((tx) => tx.query(
      "INSERT INTO tenant_members (tenant_id,id,email,user_id,role,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$6)",
      [tenantId, memberId, email, actorId, role, now.toISOString()],
    ));
  }
  const m = { tenantId, actorId, sessionId, memberId };
  return { ...m, token: await signToken(m, secret, now, ttl) };
}
