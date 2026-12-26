import { randomUUID } from "node:crypto";
import { decodeJwt, jwtVerify } from "jose";
import { createFakeGoTrue, memoryAuthStore, type FakeGoTrue, type FakeUser } from "../../e2e/live/fake-gotrue";
import type { LiveConfig, LiveSetup } from "../../src/lib/server/live-config";
import { confirmSignIn, requestSignInLink } from "../../src/lib/server/sign-in";
import { sharedLimiterStore } from "./shared-limiter";

export const SECRET = ["fake", "gotrue", "s".repeat(32)].join("-");
export const ANON_KEY = ["anon", "key", "k".repeat(24)].join("-");
export const ISSUER = "http://supabase.test/auth/v1";
export const SUPABASE_URL = "http://supabase.test";
export const API_URL = "http://api.internal:8787";
export const ORIGIN = "http://127.0.0.1:3218";
export const LIVE_BUSINESS = "Tenant A";
export interface UpstreamCall { url: string; init: RequestInit }
export interface LiveHarness { gotrue: FakeGoTrue; store: ReturnType<typeof memoryAuthStore>; users: FakeUser[]; owner: FakeUser; tenantId: string;
  apiCalls: UpstreamCall[]; api: (call: UpstreamCall) => Promise<Response>; config: LiveConfig; setup: LiveSetup;
}
const bearer = (c: UpstreamCall) => /^Bearer (.+)$/.exec(new Headers(c.init.headers).get("authorization") ?? "")?.[1];
export function createLiveHarness(overrides: { ttlSeconds?: number; trustProxy?: boolean } = {}): LiveHarness {
  const tenantId = randomUUID();
  const owner: FakeUser = { id: randomUUID(), email: "owner@example.com", appMetadata: { tenant_id: tenantId } };
  const users = [owner], store = memoryAuthStore(users);
  const gotrue = createFakeGoTrue({
    jwtSecret: SECRET, issuer: ISSUER, anonKey: ANON_KEY, store, ttlSeconds: overrides.ttlSeconds ?? 3600, });
  const apiCalls: UpstreamCall[] = [];
  const h: LiveHarness = { gotrue, store, users, owner, tenantId, apiCalls, async api(call) { const tok = bearer(call);
      const claims = tok ? await jwtVerify(tok, new TextEncoder().encode(SECRET)).then((r) => r.payload, () => null) : null;
      // Like the API, it refuses a session without a tenant claim.
      const tenantId = (claims?.app_metadata as { tenant_id?: string } | undefined)?.tenant_id;
      if (!claims || !tenantId || !(await store.sessionIsLive(String(claims.session_id)))) {
        return Response.json({ error: { code: "Unauthorized", message: "Session has ended", details: {} } }, { status: 401 });
      }
      if (new URL(call.url).pathname === "/v1/me") { return Response.json({
          tenantId, userId: claims.sub, memberId: randomUUID(), role: "owner",
          permissions: ["calendar"], businessName: LIVE_BUSINESS, email: owner.email, });
      }
      return Response.json({ items: [] });
    }, config: undefined as unknown as LiveConfig, setup: undefined as unknown as LiveSetup, };
  h.config = { apiUrl: API_URL, supabaseUrl: SUPABASE_URL, supabaseAnonKey: ANON_KEY, trustProxy: overrides.trustProxy ?? false,
    fetch: async (input, init) => { const url = input instanceof Request ? input.url : String(input);
      if (new URL(url).origin === new URL(SUPABASE_URL).origin) return gotrue.fetch(input, init);
      const call = { url, init: init ?? {} }; apiCalls.push(call); return h.api(call);
    }, };
  h.setup = { ok: true, config: h.config };
  return h;
}
export function setCookies(response: Response): Map<string, { value: string | null; header: string }> {
  const cookies = new Map<string, { value: string | null; header: string }>();
  for (const header of response.headers.getSetCookie()) {
    const [pair] = header.split(";"); const i = pair!.indexOf("="); const v = pair!.slice(i + 1).trim();
    cookies.set(pair!.slice(0, i).trim(), { value: /Max-Age=0\b/i.test(header) || v === "" ? null : v, header });
  }
  return cookies;
}
export class Jar { readonly values = new Map<string, string>();
  apply(res: Response): this {
    for (const [k, c] of setCookies(res)) c.value === null ? this.values.delete(k) : this.values.set(k, c.value);
    return this;
  }
  header(): string { return [...this.values].map(([k, v]) => `${k}=${v}`).join("; "); } }
export const sameOrigin = (headers: Record<string, string> = {}) =>
  ({ Host: new URL(ORIGIN).host, Origin: ORIGIN, "Sec-Fetch-Site": "same-origin", ...headers });
export function linkRequest(email: string, next?: string, headers: Record<string, string> = {}, url = `${ORIGIN}/api/sign-in`): Request {
  const u = new URL(url);
  return new Request(url, { method: "POST", body: JSON.stringify({ email, ...(next === undefined ? {} : { next }) }),
    headers: { "Content-Type": "application/json", ...sameOrigin({ Host: u.host, Origin: u.origin }), ...headers }, });
}
export async function signInThroughLink(harness: LiveHarness, email = harness.owner.email, next = "/"): Promise<Jar> {
  const asked = await requestSignInLink(linkRequest(email, next), harness.setup, sharedLimiterStore().limiter());
  if (asked.status !== 204) throw new Error(`sign-in link request answered ${asked.status}`);
  const jar = new Jar().apply(asked); const link = harness.gotrue.lastLink(email);
  if (!link) throw new Error("no link was sent");
  const opened = await confirmSignIn(new Request(link, { headers: { Cookie: jar.header() } }), harness.setup);
  if (opened.status !== 303 || opened.headers.get("location")?.startsWith("/sign-in")) throw new Error("the link did not sign in");
  return jar.apply(opened);
}
export function forwardedClaims(call: UpstreamCall): { sub: string; session_id: string } {
  const tok = bearer(call); if (!tok) throw new Error("no bearer token upstream");
  return decodeJwt(tok) as { sub: string; session_id: string };
}
