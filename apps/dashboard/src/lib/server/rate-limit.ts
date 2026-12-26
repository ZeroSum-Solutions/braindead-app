/** Shared sign-in rate limiter (POST /public/v1/sign-in/admit). Fails closed when unconfigured or unreachable. */
import {
  SIGN_IN_ADMIT_PATH, SIGN_IN_DEFAULT_LIMITS, SIGN_IN_DIRECT_ADDRESS, signInLimiterSecretSchema, type SignInAdmitBody,
} from "@zs/contracts";

export interface AttemptLimits { perAddress: number; global: number }
const DEFAULT_ATTEMPT_LIMITS: AttemptLimits = { ...SIGN_IN_DEFAULT_LIMITS };
export const DIRECT_ADDRESS = SIGN_IN_DIRECT_ADDRESS;
type Vars = Record<string, string | undefined>;
export type Admission = { readonly ok: true } | { readonly ok: false; readonly retryAfterSeconds: number }
  | { readonly ok: false; readonly unavailable: true };
export interface SignInLimiter { admit(address: string, signal?: AbortSignal): Promise<Admission> }
interface SharedLimiterConfig { apiUrl: string; secret: string | null; limits: AttemptLimits; fetch?: typeof fetch; timeoutMs?: number }

const DEFAULT_TIMEOUT_MS = 5000, MAX_ADDRESS_LENGTH = 64, LOOPBACK_HOSTS = new Set(["localhost", "[::1]"]);
const boundedAddress = (a: string) => (a.length === 0 || a.length > MAX_ADDRESS_LENGTH ? SIGN_IN_DIRECT_ADDRESS : a);

export function attemptLimitsFromEnv(vars: Vars = process.env): AttemptLimits {
  const read = (name: string, fallback: number) => {
    const v = Number(vars[name]?.trim() || fallback);
    return Number.isInteger(v) && v >= 1 && v <= 10_000 ? v : fallback;
  };
  return {
    perAddress: read("DASHBOARD_SIGN_IN_PER_ADDRESS", DEFAULT_ATTEMPT_LIMITS.perAddress),
    global: read("DASHBOARD_SIGN_IN_GLOBAL", DEFAULT_ATTEMPT_LIMITS.global),
  };
}

export function createSharedSignInLimiter(config: SharedLimiterConfig): SignInLimiter {
  const send = config.fetch ?? fetch;
  return {
    async admit(address, signal) {
      if (!config.secret) return { ok: false, unavailable: true };
      const body: SignInAdmitBody = {
        address: boundedAddress(address), perAddress: config.limits.perAddress, global: config.limits.global,
      };
      const deadline = AbortSignal.timeout(config.timeoutMs ?? DEFAULT_TIMEOUT_MS);
      try {
        const res = await send(`${config.apiUrl}${SIGN_IN_ADMIT_PATH}`, {
          method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${config.secret}` },
          body: JSON.stringify(body), cache: "no-store", redirect: "error",
          signal: signal === undefined ? deadline : AbortSignal.any([signal, deadline]),
        });
        if (res.status === 204) return { ok: true };
        if (res.status === 429) {
          const wait = Number(res.headers.get("retry-after"));
          return { ok: false, retryAfterSeconds: Number.isInteger(wait) && wait >= 1 ? wait : 60 };
        }
        await res.body?.cancel().catch(() => undefined);
        return { ok: false, unavailable: true };
      } catch { return { ok: false, unavailable: true }; }
    },
  };
}

/** Requires https outside loopback so the bearer secret never crosses a network in clear. */
export function limiterApiUrl(raw: string | undefined): { readonly url: string } | { readonly problem: string } {
  const value = raw?.trim() ?? "";
  if (value === "") return { problem: "ZS_API_URL is not set" };
  let parsed: URL;
  try { parsed = new URL(value); } catch { return { problem: "ZS_API_URL is not a URL" }; }
  const loopback = LOOPBACK_HOSTS.has(parsed.hostname) || /^127(?:\.\d{1,3}){3}$/.test(parsed.hostname);
  if (parsed.protocol === "http:" && !loopback) return { problem: "ZS_API_URL must be https (plain http is allowed only for localhost)" };
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return { problem: "ZS_API_URL must be an https URL" };
  return { url: value.replace(/\/+$/, "") };
}

const reported = new Set<string>();
export const resetSignInLimiterReports = (): void => { reported.clear(); };
/** The API and the bearer this server uses for the two public link routes. A null secret keeps both closed. */
export function limiterAccessFromEnv(vars: Vars = process.env, report: (m: string) => void = (m) => console.error(m)) {
  const problems: string[] = [];
  const rawSecret = vars.DASHBOARD_SIGN_IN_LIMITER_SECRET;
  const secret = signInLimiterSecretSchema.safeParse(rawSecret ?? "");
  if (rawSecret === undefined || rawSecret.trim() === "") problems.push("DASHBOARD_SIGN_IN_LIMITER_SECRET is not set");
  else if (!secret.success) problems.push(`DASHBOARD_SIGN_IN_LIMITER_SECRET ${secret.error.issues[0]?.message ?? "is not valid"}`);
  const api = limiterApiUrl(vars.ZS_API_URL);
  if ("problem" in api) problems.push(api.problem);
  for (const p of problems) {
    if (reported.has(p)) continue;
    reported.add(p);
    report(`Sign-in is closed: ${p}. Set it on the dashboard (and SIGN_IN_LIMITER_SECRET on the API, deployed first).`);
  }
  return "url" in api ? { apiUrl: api.url, secret: secret.success ? secret.data : null } : { apiUrl: "", secret: null };
}
export const signInLimiterFromEnv = (vars: Vars = process.env, report?: (m: string) => void): SignInLimiter =>
  createSharedSignInLimiter({ ...limiterAccessFromEnv(vars, report), limits: attemptLimitsFromEnv(vars) });

/** Right-most X-Forwarded-For entry only behind a trusted proxy; otherwise shared DIRECT_ADDRESS. */
export function clientAddress(req: Request, trustProxy: boolean): string {
  if (!trustProxy) return DIRECT_ADDRESS;
  const entries = req.headers.get("x-forwarded-for")?.split(",").map((e) => e.trim()).filter(Boolean) ?? [];
  return entries.at(-1) ?? DIRECT_ADDRESS;
}
