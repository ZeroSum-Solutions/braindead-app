/** Supabase Auth email-link sign-in (POST /api/sign-in, GET /auth/confirm) and sign-out (POST /api/sign-out). */
import { isAuthRetryableFetchError } from "@supabase/supabase-js";
import { contactEmailInputSchema } from "@zs/contracts";
import { z } from "zod";
import { safeNextUrl } from "../safe-next";
import { readBoundedBody, type BodyTiming } from "./body";
import { emptyNoStore, isJsonRequest, parseJsonObject, redirect303 } from "./http";
import { isHttps, jsonAnswer, publicOrigin, reportSetupProblem, trustProxyFromEnv, type LiveSetup } from "./live-config";
import { isSameOrigin } from "./origin";
import { clientAddress, type Admission, type SignInLimiter } from "./rate-limit";
import { authFor, expiredCookies, hasSessionCookie, lookupSession, refuseOtherTab } from "./supabase";

const SignInBody = z.object({ email: contactEmailInputSchema, next: z.string().max(512).optional() });
const MAX_BODY_BYTES = 2048, BODY_DEADLINE_MS = 10_000, LINK_TYPES = new Set(["email", "magiclink"]);
const BODY_ERROR = { too_large: [413, "too_large"], timeout: [408, "timeout"], failed: [400, "bad_request"] } as const;

const nextPath = (next: string | null | undefined): string => {
  const url = new URL(safeNextUrl(next, "http://dashboard.invalid"));
  return `${url.pathname}${url.search}${url.hash}`;
};
const refusal = (a: Admission): Response | null => a.ok ? null
  : "unavailable" in a ? jsonAnswer(502, { error: "unavailable" })
  : jsonAnswer(429, { error: "rate_limited" }, { "Retry-After": String(a.retryAfterSeconds) });

export async function requestSignInLink(
  req: Request, setup: LiveSetup | null, limiter: SignInLimiter, timing: BodyTiming = {},
): Promise<Response> {
  if (!setup) return jsonAnswer(404, { error: "not_found" });
  if (!setup.ok) { reportSetupProblem(setup.problem); return jsonAnswer(503, { error: "misconfigured" }); }
  const { config } = setup;
  if (req.method !== "POST") return jsonAnswer(405, { error: "method_not_allowed" }, { Allow: "POST" });
  if (!isSameOrigin(req, config.trustProxy)) return jsonAnswer(403, { error: "forbidden" });
  if (!isJsonRequest(req)) return jsonAnswer(415, { error: "unsupported_media_type" });
  // Charge before reading the body so malformed or oversized attempts remain charged.
  const refused = refusal(await limiter.admit(clientAddress(req, config.trustProxy), req.signal));
  if (refused) return refused;
  const raw = await readBoundedBody(req, { maxBytes: MAX_BODY_BYTES, deadlineMs: BODY_DEADLINE_MS, ...timing });
  if (!raw.ok) { const [status, error] = BODY_ERROR[raw.reason]; return jsonAnswer(status, { error }); }
  const parsed = SignInBody.safeParse(parseJsonObject(raw.bytes));
  if (!parsed.success) return jsonAnswer(400, { error: "invalid_email" });
  const auth = authFor(req, config);
  const { error } = await auth.client.auth.signInWithOtp({ email: parsed.data.email, options: {
    shouldCreateUser: false,
    emailRedirectTo: `${publicOrigin(req, config.trustProxy)}/auth/confirm?next=${encodeURIComponent(nextPath(parsed.data.next))}`,
  } });
  if (error && (isAuthRetryableFetchError(error) || (error.status ?? 500) >= 500)) {
    return auth.finish(jsonAnswer(502, { error: "unavailable" }));
  }
  // Mask 429 and unknown accounts as 204 so responses cannot enumerate users.
  if (error?.status === 429) console.warn("Supabase rate-limited a sign-in link request; answered 204 like any other");
  return auth.finish(emptyNoStore(204));
}

export async function confirmSignIn(req: Request, setup: LiveSetup | null): Promise<Response> {
  if (!setup) return redirect303("/");
  const params = new URL(req.url).searchParams;
  const next = nextPath(params.get("next"));
  const failed = () => redirect303(`/sign-in?error=link${next === "/" ? "" : `&next=${encodeURIComponent(next)}`}`);
  if (!setup.ok) { reportSetupProblem(setup.problem); return failed(); }
  const tokenHash = params.get("token_hash");
  const type = params.get("type") ?? "";
  if (!tokenHash || tokenHash.length > 512 || !LINK_TYPES.has(type)) return failed();
  const auth = authFor(req, setup.config);
  const { data, error } = await auth.client.auth.verifyOtp({ token_hash: tokenHash, type: type as "email" | "magiclink" });
  return auth.finish(error || !data.session ? failed() : redirect303(next));
}

/** Keeps cookies on 502/503 so retries can still revoke the session. */
export async function signOut(req: Request, setup: LiveSetup | null): Promise<Response> {
  const trustProxy = setup?.ok ? setup.config.trustProxy : trustProxyFromEnv();
  if (req.method !== "POST") return jsonAnswer(405, { error: "method_not_allowed" }, { Allow: "POST" });
  if (!isSameOrigin(req, trustProxy)) return jsonAnswer(403, { error: "forbidden" });
  if (!setup?.ok) {
    if (hasSessionCookie(req)) return jsonAnswer(503, { error: "sign_out_unavailable" });
    return emptyNoStore(204, expiredCookies(req, isHttps(req, trustProxy)));
  }
  const auth = authFor(req, setup.config);
  const lookup = await lookupSession(auth);
  let revoked = lookup.status === "signed_out";
  if (lookup.status === "signed_in") {
    const other = refuseOtherTab(req, auth, lookup.session.access_token);
    if (other) return other;
    const rollback = auth.checkpoint();
    const { error } = await auth.client.auth.signOut({ scope: "local" });
    revoked = !error;
    if (!revoked) rollback();
  }
  if (!revoked) return auth.finish(jsonAnswer(502, { error: "unavailable" }));
  auth.clearAll();
  return auth.finish(emptyNoStore(204));
}
