// Live Supabase session check via GET /auth/v1/user (sign-out deletes auth.sessions).
import { createHash } from "node:crypto";
import { z } from "zod";
import type { Transaction } from "@zs/db";
import { qFirst } from "../common.js";
import { formatEnvIssues, secureUrlProblem } from "./auth.js";
import { AuthUnavailable } from "./errors.js";

export { AuthUnavailable };
export interface SessionCheckInput {
  readonly token: string; readonly tenantId: string; readonly actorId: string;
  readonly sessionId: string; readonly expiresAt: number;
}
export interface SessionCheck { isLive(input: SessionCheckInput): Promise<boolean> }
export interface SupabaseSessionCheckOptions {
  readonly supabaseUrl: string; readonly anonKey: string; readonly clock: { now(): Date };
  readonly fetch?: typeof fetch; readonly cacheSeconds?: number; readonly timeoutMs?: number; readonly maxCacheEntries?: number;
}
export const DEFAULT_SESSION_CACHE_SECONDS = 5, MAX_SESSION_CACHE_SECONDS = 30;
/** All that the session check of every route reads, so an odd value in another field never closes them. */
const checkedSchema = z.object({ id: z.string(), banned_until: z.string().nullish(), deleted_at: z.string().nullish() });
const timeSchema = z.string().refine((v) => !Number.isNaN(Date.parse(v)));
/** Who may sign up depends on these too, so an answer with an odd value in one of them is no answer (sign-up.md SU-9). */
const liveUserSchema = checkedSchema.extend({
  banned_until: timeSchema.nullish(), email: z.string().nullish(), email_confirmed_at: timeSchema.nullish(),
  is_anonymous: z.boolean().nullish(), app_metadata: z.record(z.string(), z.unknown()).nullish(),
});
export type LiveUser = z.infer<typeof liveUserSchema>;
type AuthOptions = Pick<SupabaseSessionCheckOptions, "supabaseUrl" | "anonKey" | "clock" | "fetch" | "timeoutMs">;
const userUrl = (supabaseUrl: string) => new URL("/auth/v1/user", supabaseUrl).href;
/** Asks Supabase Auth for the token's user. Null: the session has ended, or the user is banned or deleted. */
export const readLiveUser = (opts: AuthOptions, token: string, signal?: AbortSignal): Promise<LiveUser | null> =>
  askAuth(liveUserSchema, opts, token, signal);
async function askAuth<T extends z.infer<typeof checkedSchema>>(
  schema: z.ZodType<T>, opts: AuthOptions, token: string, signal?: AbortSignal,
): Promise<T | null> {
  const timeout = AbortSignal.timeout(opts.timeoutMs ?? 5_000), url = userUrl(opts.supabaseUrl);
  let res: Response;
  try {
    res = await (opts.fetch ?? fetch)(url, {
      headers: { Authorization: `Bearer ${token}`, apikey: opts.anonKey, Accept: "application/json" },
      redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch { throw new AuthUnavailable(); }
  if (res.status !== 200) {
    void res.body?.cancel().catch(() => undefined);
    if (res.status === 401 || res.status === 403 || res.status === 404) return null;
    throw new AuthUnavailable();
  }
  let user: T;
  try { user = schema.parse(await res.json()); } catch { throw new AuthUnavailable(); }
  return !user.deleted_at && (!user.banned_until || Date.parse(user.banned_until) <= opts.clock.now().getTime()) ? user : null;
}
export function createSupabaseSessionCheck(opts: SupabaseSessionCheckOptions): SessionCheck {
  const cacheSeconds = opts.cacheSeconds ?? DEFAULT_SESSION_CACHE_SECONDS;
  if (!Number.isInteger(cacheSeconds) || cacheSeconds < 0 || cacheSeconds > MAX_SESSION_CACHE_SECONDS)
    throw new Error(`Session cache must be 0 to ${MAX_SESSION_CACHE_SECONDS} whole seconds`);
  userUrl(opts.supabaseUrl); // A bad URL stops the start, not every request.
  const maxEntries = opts.maxCacheEntries ?? 10_000, live = new Map<string, number>(), now = () => opts.clock.now().getTime();
  const ask = async (input: SessionCheckInput) => (await askAuth(checkedSchema, opts, input.token))?.id === input.actorId;
  return {
    async isLive(input) {
      const key = createHash("sha256").update(input.token).digest("base64url"), cached = live.get(key);
      if (cached !== undefined) { if (cached > now()) return true; live.delete(key); }
      const answer = await ask(input), until = Math.min(now() + cacheSeconds * 1000, input.expiresAt * 1000);
      if (answer && cacheSeconds > 0 && until > now()) {
        if (live.size >= maxEntries) live.delete(live.keys().next().value!);
        live.set(key, until);
      }
      return answer;
    },
  };
}
/** Local-only check against @zs/db/testing auth stub; entry points forbid outside loopback DB. */
export const createLocalStubSessionCheck = (
  db: { tenant<T>(tenantId: string, work: (tx: Transaction) => Promise<T>): Promise<T> }, clock: { now(): Date },
): SessionCheck => ({
  isLive: async (input) => (await db.tenant(input.tenantId, (tx) => qFirst<{ live: boolean }>(tx,
    "SELECT zs_local_auth.session_is_live($1, $2, $3) AS live", [input.sessionId, input.actorId, clock.now()])))?.live === true,
});
export const SESSION_CHECKS = ["supabase", "local-stub"] as const;
export type SessionCheckConfig =
  | { readonly method: "supabase"; readonly supabaseUrl: string; readonly anonKey: string; readonly cacheSeconds: number }
  | { readonly method: "local-stub" };
export const sessionCheckEnvSchema = z.object({
  SESSION_CHECK: z.enum(SESSION_CHECKS, { error: "SESSION_CHECK must be supabase or local-stub" }),
  SUPABASE_URL: z.string().optional(), SUPABASE_ANON_KEY: z.string().optional(),
  SESSION_CACHE_SECONDS: z.coerce.number().int().min(0).max(MAX_SESSION_CACHE_SECONDS).default(DEFAULT_SESSION_CACHE_SECONDS),
}).transform((env, ctx): SessionCheckConfig => {
  if (env.SESSION_CHECK === "local-stub") return { method: "local-stub" };
  let ok = true;
  const problem = env.SUPABASE_URL === undefined
    ? "SUPABASE_URL is required when SESSION_CHECK=supabase" : secureUrlProblem("SUPABASE_URL", env.SUPABASE_URL);
  if (problem) { ctx.addIssue({ code: "custom", path: ["SUPABASE_URL"], message: problem }); ok = false; }
  if (!env.SUPABASE_ANON_KEY) {
    ctx.addIssue({ code: "custom", path: ["SUPABASE_ANON_KEY"], message: "SUPABASE_ANON_KEY is required when SESSION_CHECK=supabase" });
    ok = false;
  }
  return ok ? { method: "supabase", supabaseUrl: env.SUPABASE_URL!, anonKey: env.SUPABASE_ANON_KEY!,
    cacheSeconds: env.SESSION_CACHE_SECONDS } : z.NEVER;
});
export function parseSessionCheckEnv(env: Readonly<Record<string, string | undefined>>): SessionCheckConfig {
  const parsed = sessionCheckEnvSchema.safeParse(env);
  if (!parsed.success) throw new Error(formatEnvIssues(parsed.error.issues));
  return parsed.data;
}
export const createSessionCheckFromConfig = (
  cfg: SessionCheckConfig, deps: { db: Parameters<typeof createLocalStubSessionCheck>[0]; clock: { now(): Date }; fetch?: typeof fetch },
): SessionCheck => cfg.method === "local-stub" ? createLocalStubSessionCheck(deps.db, deps.clock)
  : createSupabaseSessionCheck({ supabaseUrl: cfg.supabaseUrl, anonKey: cfg.anonKey, cacheSeconds: cfg.cacheSeconds,
    clock: deps.clock, ...(deps.fetch ? { fetch: deps.fetch } : {}) });
