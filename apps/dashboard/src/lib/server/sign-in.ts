/** Supabase Auth email links (POST /api/sign-in, POST /api/sign-up, GET /auth/confirm) and sign-out (POST /api/sign-out). */
import { isAuthRetryableFetchError, type AuthError } from "@supabase/supabase-js";
import { contactEmailInputSchema, SIGN_UP_START_PATH } from "@zs/contracts";
import { z } from "zod";
import { safeNextUrl } from "../safe-next";
import { readBoundedBody, type BodyTiming } from "./body";
import { emptyNoStore, fetchUpstream, isJsonRequest, parseJsonObject, redirect303 } from "./http";
import { isHttps, jsonAnswer, publicOrigin, reportSetupProblem, trustProxyFromEnv, type LiveConfig, type LiveSetup } from "./live-config";
import { isSameOrigin } from "./origin";
import { clientAddress, type Admission, type SignInLimiter } from "./rate-limit";
import { retryAfterOf, type SignUp } from "./sign-up";
import { authFor, expiredCookies, hasSessionCookie, lookupSession, refuseOtherTab } from "./supabase";

const SignInBody = z.object({ email: contactEmailInputSchema, next: z.string().max(512).optional() });
const MAX_BODY_BYTES = 2048, BODY_DEADLINE_MS = 10_000, LINK_TYPES = new Set(["email", "magiclink"]);
const BODY_ERROR = { too_large: [413, "too_large"], timeout: [408, "timeout"], failed: [400, "bad_request"] } as const;

const nextPath = (next: string | null | undefined): string => {
  const url = new URL(safeNextUrl(next, "http://dashboard.invalid"));
  return `${url.pathname}${url.search}${url.hash}`;
};
const refusal = (a: Admission): Response | null => a.ok ? null
  : "unavailable" in a ? unavailable()
  : jsonAnswer(429, { error: "rate_limited" }, { "Retry-After": String(a.retryAfterSeconds) });

/** Checks both link requests share, before anything is read, charged or sent. */
function linkConfig(req: Request, setup: LiveSetup | null): LiveConfig | Response {
  if (!setup) return jsonAnswer(404, { error: "not_found" });
  if (!setup.ok) { reportSetupProblem(setup.problem); return jsonAnswer(503, { error: "misconfigured" }); }
  if (req.method !== "POST") return jsonAnswer(405, { error: "method_not_allowed" }, { Allow: "POST" });
  if (!isSameOrigin(req, setup.config.trustProxy)) return jsonAnswer(403, { error: "forbidden" });
  if (!isJsonRequest(req)) return jsonAnswer(415, { error: "unsupported_media_type" });
  return setup.config;
}
async function readLinkBody(req: Request, timing: BodyTiming): Promise<z.infer<typeof SignInBody> | Response> {
  const raw = await readBoundedBody(req, { maxBytes: MAX_BODY_BYTES, deadlineMs: BODY_DEADLINE_MS, ...timing });
  if (!raw.ok) { const [status, error] = BODY_ERROR[raw.reason]; return jsonAnswer(status, { error }); }
  const parsed = SignInBody.safeParse(parseJsonObject(raw.bytes));
  return parsed.success ? parsed.data : jsonAnswer(400, { error: "invalid_email" });
}
const unavailable = () => jsonAnswer(502, { error: "unavailable" });
/** Supabase spaces out two links to one user and then names the wait; its hourly limit comes without one. */
const linkJustSent = (error: AuthError) => error.status === 429 && /after \d+ seconds?/.test(error.message);
const HOURLY_LIMIT_WAIT_SECONDS = "900";
async function sendLink(
  req: Request, config: LiveConfig, { email, next }: z.infer<typeof SignInBody>, flow: "sign-in" | "sign-up",
): Promise<Response> {
  const auth = authFor(req, config);
  const { error } = await auth.client.auth.signInWithOtp({ email, options: {
    shouldCreateUser: false,
    emailRedirectTo: `${publicOrigin(req, config.trustProxy)}/auth/confirm?next=${encodeURIComponent(nextPath(next))}`,
  } });
  // Only an address that already had an account can have got a link before this request (from a sign-in), so a sign-up
  // answers 204 here too. That is true: the last link is less than a minute old.
  if (error && flow === "sign-up" && !linkJustSent(error)) {
    // Every address has a user by now, so any other refusal says nothing about who has an account. It must not read as "sent".
    console.warn("Supabase did not send a sign-up link", { status: error.status ?? null, code: error.code ?? null });
    return auth.finish(error.status === 429
      ? jsonAnswer(429, { error: "rate_limited" }, { "Retry-After": HOURLY_LIMIT_WAIT_SECONDS }) : unavailable());
  }
  if (error && (isAuthRetryableFetchError(error) || (error.status ?? 500) >= 500)) return auth.finish(unavailable());
  // Mask 429 and unknown accounts as 204 so responses cannot enumerate users.
  if (error?.status === 429) console.warn("Supabase rate-limited a link request; answered 204 like any other");
  return auth.finish(emptyNoStore(204));
}

export async function requestSignInLink(
  req: Request, setup: LiveSetup | null, limiter: SignInLimiter, timing: BodyTiming = {},
): Promise<Response> {
  const config = linkConfig(req, setup);
  if (config instanceof Response) return config;
  // Charge before reading the body so malformed or oversized attempts remain charged.
  const refused = refusal(await limiter.admit(clientAddress(req, config.trustProxy), req.signal));
  if (refused) return refused;
  const body = await readLinkBody(req, timing);
  return body instanceof Response ? body : sendLink(req, config, body, "sign-in");
}

/** POST /api/sign-up (SU-11): the API counts the request and makes the user if need be, then the usual link goes out. */
export async function requestSignUpLink(
  req: Request, setup: LiveSetup | null, signUp: SignUp | null, timing: BodyTiming = {},
): Promise<Response> {
  const config = linkConfig(req, signUp && setup);
  if (config instanceof Response) return config;
  const body = await readLinkBody(req, timing);
  if (body instanceof Response) return body;
  if (!signUp?.secret) return unavailable();
  const started = await fetchUpstream(`${config.apiUrl}${SIGN_UP_START_PATH}`, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${signUp.secret}` },
    body: JSON.stringify({ address: clientAddress(req, config.trustProxy), email: body.email }), cache: "no-store",
  }, config.fetch, config.timeoutMs, req.signal);
  if (started?.status === 204) return sendLink(req, config, body, "sign-up");
  await started?.body?.cancel().catch(() => undefined);
  if (started?.status === 429) return jsonAnswer(429, { error: "rate_limited" }, { "Retry-After": String(retryAfterOf(started)) });
  return started?.status === 400 ? jsonAnswer(400, { error: "invalid_email" }) : unavailable();
}

/** GET /auth/confirm. A person without a workspace gets it from the page this opens, not here (`finishSignUp`). */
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
