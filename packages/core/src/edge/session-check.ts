// Live Supabase session check via GET /auth/v1/user (sign-out deletes auth.sessions).
import { createHash } from "node:crypto";
import { z } from "zod";
import type { Transaction } from "@zs/db";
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
export const DEFAULT_SESSION_CACHE_SECONDS = 5;
export const MAX_SESSION_CACHE_SECONDS = 30;
const userSchema = z.object({ id: z.string(), banned_until: z.string().nullish(), deleted_at: z.string().nullish() });

export function createSupabaseSessionCheck(opts: SupabaseSessionCheckOptions): SessionCheck {
  const cacheSeconds = opts.cacheSeconds ?? DEFAULT_SESSION_CACHE_SECONDS;
  if (!Number.isInteger(cacheSeconds) || cacheSeconds < 0 || cacheSeconds > MAX_SESSION_CACHE_SECONDS)
    throw new Error(`Session cache must be 0 to ${MAX_SESSION_CACHE_SECONDS} whole seconds`);
  const maxEntries = opts.maxCacheEntries ?? 10_000;
  const endpoint = new URL("/auth/v1/user", opts.supabaseUrl).href;
  const doFetch = opts.fetch ?? fetch;
  // SHA-256 keys keep usable credentials out of memory cache.
  const live = new Map<string, number>();
  const now = () => opts.clock.now().getTime();
  async function ask(input: SessionCheckInput): Promise<boolean> {
    let res: Response;
    try {
      res = await doFetch(endpoint, {
        headers: { Authorization: `Bearer ${input.token}`, apikey: opts.anonKey, Accept: "application/json" },
        redirect: "error", signal: AbortSignal.timeout(opts.timeoutMs ?? 5_000),
      });
    } catch { throw new AuthUnavailable(); }
    if (res.status !== 200) {
      void res.body?.cancel().catch(() => undefined);
      if (res.status === 401 || res.status === 403 || res.status === 404) return false;
      throw new AuthUnavailable();
    }
    let user: z.infer<typeof userSchema>;
    try { user = userSchema.parse(await res.json()); } catch { throw new AuthUnavailable(); }
    return user.id === input.actorId && !user.deleted_at && (!user.banned_until || Date.parse(user.banned_until) <= now());
  }
  return {
    async isLive(input) {
      const key = createHash("sha256").update(input.token).digest("base64url");
      const cached = live.get(key);
      if (cached !== undefined) { if (cached > now()) return true; live.delete(key); }
      const answer = await ask(input);
      const until = Math.min(now() + cacheSeconds * 1000, input.expiresAt * 1000);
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
  db: { tenant<T>(tenantId: string, work: (tx: Transaction) => Promise<T>): Promise<T> },
  clock: { now(): Date },
): SessionCheck => ({
  isLive: async (input) => (await db.tenant(input.tenantId, async (tx) => (await tx.query<{ live: boolean }>(
    "SELECT zs_local_auth.session_is_live($1, $2, $3) AS live",
    [input.sessionId, input.actorId, clock.now()])).rows[0]))?.live === true,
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
    const message = "SUPABASE_ANON_KEY is required when SESSION_CHECK=supabase";
    ctx.addIssue({ code: "custom", path: ["SUPABASE_ANON_KEY"], message });
    ok = false;
  }
  if (!ok) return z.NEVER;
  return {
    method: "supabase", supabaseUrl: env.SUPABASE_URL!, anonKey: env.SUPABASE_ANON_KEY!, cacheSeconds: env.SESSION_CACHE_SECONDS,
  };
});
export function parseSessionCheckEnv(env: Readonly<Record<string, string | undefined>>): SessionCheckConfig {
  const parsed = sessionCheckEnvSchema.safeParse(env);
  if (!parsed.success) throw new Error(formatEnvIssues(parsed.error.issues));
  return parsed.data;
}
export const createSessionCheckFromConfig = (
  cfg: SessionCheckConfig,
  deps: { db: Parameters<typeof createLocalStubSessionCheck>[0]; clock: { now(): Date }; fetch?: typeof fetch },
): SessionCheck => cfg.method === "local-stub" ? createLocalStubSessionCheck(deps.db, deps.clock)
  : createSupabaseSessionCheck({
      supabaseUrl: cfg.supabaseUrl, anonKey: cfg.anonKey, cacheSeconds: cfg.cacheSeconds, clock: deps.clock,
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
    });
