// M5 Google OAuth callback (google-calendar.md G-2, G-3): verifies browser-bound state, seals token, stages grant.
import { NotFound, TenantDenied } from "@zs/contracts";
import { readClock } from "../booking/slots.js";
import {
  GOOGLE_EVENTS_SCOPE, GoogleRequestFailed, PENDING_GRANT_LIFETIME_MS, browserKeyMatches, getCalendarConnection,
  googleConnectIdempotencyKey, pkceVerifier, sealRefreshToken, signPendingGrant, verifyConnectState,
  type GoogleTokenGrant,
} from "../calendar/index.js";
import { requireMember } from "../members/access.js";
import type { EdgeDependencies } from "./session.js";

export type OAuthCallbackReason =
  | "browser_mismatch" | "denied" | "exchange_failed" | "no_refresh_token" | "scope_missing" | "forbidden" | "conflict";
export interface OAuthCallbackInput {
  readonly state?: string | undefined; readonly code?: string | undefined;
  readonly error?: string | undefined; readonly browserKey?: string | undefined;
}
export type OAuthCallbackOutcome =
  | { readonly ok: false; readonly status: 400 }
  | { readonly ok: true; readonly connected: true; readonly tenantId: string; readonly connectionId: string }
  | { readonly ok: true; readonly connected: false; readonly pendingGrant: string }
  | { readonly ok: true; readonly connected: false; readonly reason: OAuthCallbackReason };
export { googleConnectIdempotencyKey };
type Existing = "none" | "active" | "other";
export function createOAuthCallbackSession(deps: EdgeDependencies) {
  return {
    async complete(input: OAuthCallbackInput, signal?: AbortSignal): Promise<OAuthCallbackOutcome> {
      const { calendar } = deps;
      if (!calendar) throw new NotFound();
      const now = new Date(readClock(deps.clock)), token = input.state ?? "";
      const state = verifyConnectState(calendar.stateSecrets, token, now);
      if (!state) return { ok: false, status: 400 };
      const signer = verifyConnectState({ current: calendar.stateSecrets.current }, token, now) !== null
        ? calendar.stateSecrets.current : calendar.stateSecrets.previous!;
      const { tenantId, actorId, connectionId } = state;
      const fail = (reason: OAuthCallbackReason): OAuthCallbackOutcome => ({ ok: true, connected: false, reason });
      const connected: OAuthCallbackOutcome = { ok: true, connected: true, tenantId, connectionId };
      // Check browser binding before touching Google or leaking connection status.
      if (!browserKeyMatches(state, input.browserKey)) return fail("browser_mismatch");
      if (input.error !== undefined) return fail("denied");
      const existing = () => deps.db.tenant(tenantId, async (tx): Promise<Existing> => {
        await requireMember(tx, tenantId, actorId, "publish");
        const found = await getCalendarConnection(tx, tenantId, connectionId);
        return !found ? "none" : found.status === "active" && found.resourceId === state.resourceId ? "active" : "other";
      });
      try {
        const found = await existing();
        if (found !== "none") return found === "active" ? connected : fail("conflict");
      } catch (err) {
        if (err instanceof TenantDenied) return fail("forbidden");
        throw err;
      }
      if (!input.code || input.code.length > 2048) return fail("exchange_failed");
      let grant: GoogleTokenGrant;
      try {
        grant = await calendar.google.exchangeCode(
          { code: input.code, codeVerifier: pkceVerifier(signer, connectionId) }, signal ? { signal } : {});
      } catch (err) {
        if (!(err instanceof GoogleRequestFailed)) throw err;
        const found = await existing().catch((): Existing => "none");
        return found === "active" ? connected : fail(found === "other" ? "conflict" : "exchange_failed");
      }
      // Never revoke unusable grants; Google revokes the entire client grant including live connections.
      if (!grant.refreshToken) return fail("no_refresh_token");
      if (!grant.scope.split(/\s+/).includes(GOOGLE_EVENTS_SCOPE)) return fail("scope_missing");
      let refreshTokenSealed: string;
      try { refreshTokenSealed = sealRefreshToken(calendar.tokenPublicKey, { tenantId, connectionId }, grant.refreshToken); }
      catch { return fail("exchange_failed"); }
      const pendingGrant = signPendingGrant(signer, {
        tenantId, actorId, resourceId: state.resourceId, connectionId,
        accountEmail: grant.email !== null && grant.email.length >= 3 && grant.email.length <= 254 ? grant.email : null,
        scope: grant.scope.slice(0, 2000), refreshTokenSealed, expiresAt: now.getTime() + PENDING_GRANT_LIFETIME_MS,
      });
      return pendingGrant === null ? fail("exchange_failed") : { ok: true, connected: false, pendingGrant };
    },
  };
}
export type OAuthCallbackSession = ReturnType<typeof createOAuthCallbackSession>;
