/** Public sign-up (sign-up.md SU-11): the switch, and the workspace a person gets once their link worked. */
import { idSchema, SIGN_UP_COMPLETE_PATH, signUpCompleteResponseSchema } from "@zs/contracts";
import { OTHER_SIGN_IN, SIGN_UP_USER_HEADER } from "../opened-for";
import { fetchUpstream, parseJsonObject } from "./http";
import { jsonAnswer, type LiveConfig, type LiveSetup } from "./live-config";
import { limiterAccessFromEnv } from "./rate-limit";
import { requireLiveSession } from "./supabase";

/** Sign-up is on. Without a usable secret it is closed: people see an outage, never an open route. */
export interface SignUp { readonly secret: string | null }
type Vars = Record<string, string | undefined>;

/** SU-1: null (off) unless DASHBOARD_SIGN_UP is exactly "on", and always null on a production deployment. */
export function signUpFromEnv(vars: Vars = process.env, report?: (m: string) => void): SignUp | null {
  if (vars.DASHBOARD_SIGN_UP?.trim() !== "on" || vars.VERCEL_ENV?.trim() === "production" || !vars.ZS_API_URL?.trim()) return null;
  return { secret: limiterAccessFromEnv(vars, report).secret };
}

/** Routing and tab checks only. The API independently verifies the bearer. */
function claimsOf(accessToken: string) {
  return parseJsonObject(Buffer.from(accessToken.split(".")[1] ?? "", "base64url"));
}
export function signUpUser(accessToken: string): string | null {
  return idSchema.safeParse(claimsOf(accessToken)?.sub).data ?? null;
}
export function hasWorkspace(accessToken: string): boolean {
  const app = claimsOf(accessToken)?.app_metadata as { tenant_id?: unknown } | null | undefined;
  return idSchema.safeParse(app?.tenant_id).success;
}

const DEFAULT_WAIT_SECONDS = 3600;
export const retryAfterOf = (res: Response): number => {
  const wait = Number(res.headers.get("retry-after"));
  return Number.isInteger(wait) && wait >= 1 ? wait : DEFAULT_WAIT_SECONDS;
};

/** Unknown counts as "not set up": /setup shows what is applied, so it is the safe page for both. */
async function needsSetup(config: LiveConfig, token: string): Promise<boolean> {
  const res = await fetchUpstream(`${config.apiUrl}/v1/setup`,
    { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } }, config.fetch, config.timeoutMs);
  // Only whether something is applied counts, so a template this dashboard does not know yet does not matter.
  const setup = res?.ok ? ((await res.json().catch(() => null)) as { applied?: unknown } | null) : null;
  return typeof setup?.applied !== "object" || setup.applied === null;
}

/**
 * POST /api/sign-up/finish (SU-11): makes the workspace of a person whose link worked, then refreshes the session so that
 * its token names it. Safe to repeat. Only a page's own POST gets here: opening the link, as mail scanners do, makes nothing.
 */
export async function finishSignUp(req: Request, setup: LiveSetup | null, signUp: SignUp | null): Promise<Response> {
  const session = await requireLiveSession(req, signUp && setup, "POST");
  if (session instanceof Response) return session;
  const { auth, config, bearer } = session;
  const expected = req.headers.get(SIGN_UP_USER_HEADER);
  if (!expected || expected !== signUpUser(bearer)) return jsonAnswer(412, { error: OTHER_SIGN_IN });
  const answer = (status: number, body: object, headers = {}) => auth.finish(jsonAnswer(status, body, headers));
  if (hasWorkspace(bearer)) return answer(200, { setUp: await needsSetup(config, bearer) });
  const res = await fetchUpstream(`${config.apiUrl}${SIGN_UP_COMPLETE_PATH}`,
    { method: "POST", headers: { Authorization: `Bearer ${bearer}`, Accept: "application/json" } }, config.fetch, config.timeoutMs);
  if (res?.status === 429) return answer(429, { error: "rate_limited" }, { "Retry-After": String(retryAfterOf(res)) });
  if (res?.status === 401) { auth.clearAll(); return answer(401, { error: "expired" }); }
  const made = res?.ok ? signUpCompleteResponseSchema.safeParse(await res.json().catch(() => null)) : null;
  if (!made?.success) return answer(502, { error: "unavailable" });
  if (made.data.outcome === "email_in_use") {
    await auth.client.auth.signOut({ scope: "local" });
    auth.clearAll();
    return answer(409, { error: "email_in_use" });
  }
  const { data } = await auth.client.auth.refreshSession();
  const fresh = data.session?.access_token;
  if (fresh === undefined || !hasWorkspace(fresh)) return answer(502, { error: "unavailable" });
  return answer(200, { setUp: made.data.outcome === "created" || await needsSetup(config, fresh) });
}
