// Single auth gate: verify token (401), confirm live session (401/503), confirm membership (403).
import { TenantDenied } from "@zs/contracts";
import { findMembership } from "../members/access.js";
import type { TokenVerifier } from "./auth.js";
import { Unauthenticated } from "./errors.js";
import type { SessionCheck } from "./session-check.js";
import { createSession, type EdgeDependencies, type Session } from "./session.js";

const BEARER_TOKEN = /^[A-Za-z0-9_\-.]+$/;
export async function authenticate(
  deps: EdgeDependencies, verifier: TokenVerifier, sessionCheck: SessionCheck, bearerToken: string,
): Promise<Session> {
  if (!BEARER_TOKEN.test(bearerToken)) throw new Unauthenticated();
  const token = await verifier.verify(bearerToken);
  if (!(await sessionCheck.isLive({ token: bearerToken, ...token }))) throw new Unauthenticated("Session has ended");
  if (!(await deps.db.tenant(token.tenantId, (tx) => findMembership(tx, token.tenantId, token.actorId))))
    throw new TenantDenied();
  return createSession(deps, { tenantId: token.tenantId, actorId: token.actorId });
}
