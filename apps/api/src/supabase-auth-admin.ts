// GoTrue /auth/v1/admin client for owner-run hosted scripts; never echoes service keys or arbitrary bodies.
import { z } from "zod";
import { PROJECT_REF, refuser } from "./hosted.js";
import type { AuthAdmin } from "./provision-owner.js";

const ERROR_CODE = /^[a-z0-9_]{1,64}$/;
const refuse: (reason: string) => never = refuser("run");

export function assertServiceKey(value: string | undefined, projectRef: string): string {
  if (!PROJECT_REF.test(projectRef)) refuse("ZS_TARGET_REF must be a Supabase project ref");
  const key = value?.trim() ?? "";
  if (!key) refuse("SUPABASE_SERVICE_ROLE_KEY is required");
  if (/^sb_secret_[A-Za-z0-9_-]{16,}$/.test(key)) return key;
  const parts = key.split(".");
  if (parts.length === 3 && parts.every((p) => /^[A-Za-z0-9_-]+$/.test(p))) {
    let claims: { role?: unknown; ref?: unknown } = {};
    try { claims = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as typeof claims; } catch { /* fall through */ }
    if (claims.role === "service_role" && claims.ref === projectRef) return key;
    refuse(`SUPABASE_SERVICE_ROLE_KEY is not the service_role key of project ${projectRef}`);
  }
  refuse("SUPABASE_SERVICE_ROLE_KEY is not a Supabase service_role JWT or sb_secret_ key");
}

export class AuthAdminError extends Error {
  constructor(operation: string, problem: string) { super(`Supabase Auth admin ${operation} failed: ${problem}`); this.name = "AuthAdminError"; }
}

const userSchema = z.object({
  id: z.uuid(), email: z.string().nullish(),
  app_metadata: z.record(z.string(), z.unknown()).nullish(), deleted_at: z.string().nullish(),
});
type AdminUser = z.infer<typeof userSchema>;
const userListSchema = z.object({ users: z.array(userSchema) });

export interface SupabaseAuthAdminOptions {
  readonly projectRef: string; readonly serviceKey: string; readonly fetch?: typeof fetch;
  readonly timeoutMs?: number; readonly perPage?: number; readonly maxPages?: number;
}
export interface SupabaseAuthAdmin extends AuthAdmin {
  readTenantClaim(userId: string): Promise<string | null>;
  createUser(input: { email: string; password: string; appMetadata?: Record<string, unknown> }): Promise<string>;
  deleteUser(userId: string): Promise<void>;
  generateLink(input: { email: string; confirmUrl: string }): Promise<string | null>;
}

async function jsonFetch(
  doFetch: typeof fetch, url: string,
  init: { method?: string | undefined; headers: Record<string, string>; body?: unknown; timeoutMs?: number | undefined },
): Promise<{ status: number; body: unknown }> {
  const response = await doFetch(url, {
    method: init.method ?? "GET",
    headers: { Accept: "application/json", ...(init.body === undefined ? {} : { "Content-Type": "application/json" }), ...init.headers },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    redirect: "error", signal: AbortSignal.timeout(init.timeoutMs ?? 10_000),
  });
  return { status: response.status, body: (await response.json().catch(() => null)) as unknown };
}

function tenantClaimOf(user: AdminUser, operation: string): string | null {
  const claim = user.app_metadata?.tenant_id;
  if (claim === undefined || claim === null) return null;
  if (typeof claim !== "string") throw new AuthAdminError(operation, "the user's app_metadata.tenant_id is not a string");
  return claim;
}

export function createSupabaseAuthAdmin(options: SupabaseAuthAdminOptions): SupabaseAuthAdmin {
  if (!PROJECT_REF.test(options.projectRef)) refuse("ZS_TARGET_REF must be a Supabase project ref");
  const root = `https://${options.projectRef}.supabase.co/auth/v1/admin`;
  const base = `${root}/users`;
  const [doFetch, perPage, maxPages] = [options.fetch ?? fetch, options.perPage ?? 200, options.maxPages ?? 100];
  const failure = (op: string, reply: { status: number; body: unknown }) => {
    const rec = (reply.body ?? {}) as { error_code?: unknown; code?: unknown };
    const code = [rec.error_code, rec.code].find((v): v is string => typeof v === "string" && ERROR_CODE.test(v));
    return new AuthAdminError(op, `HTTP ${reply.status}${code ? ` (${code})` : ""}`);
  };
  const call = async (op: string, url: string, init: { method?: string; body?: unknown; statuses?: number[] } = {}) => {
    let reply: { status: number; body: unknown };
    try {
      reply = await jsonFetch(doFetch, url, {
        ...init, headers: { apikey: options.serviceKey, Authorization: `Bearer ${options.serviceKey}` }, timeoutMs: options.timeoutMs,
      });
    } catch { throw new AuthAdminError(op, "no answer from Supabase Auth"); }
    if (init.statuses && !init.statuses.includes(reply.status)) throw failure(op, reply);
    return reply;
  };
  const parseUser = (op: string, body: unknown) => {
    const parsed = userSchema.safeParse(body);
    if (!parsed.success) throw new AuthAdminError(op, "the reply is not a user");
    return parsed.data;
  };
  const userUrl = (userId: string) => `${base}/${encodeURIComponent(z.uuid().parse(userId))}`;

  return {
    async findUser(email) {
      const wanted = email.trim().toLowerCase();
      const matches: AdminUser[] = [];
      for (let page = 1; ; page += 1) {
        if (page > maxPages) throw new AuthAdminError("find user", `more than ${maxPages} pages of users; refusing to guess`);
        const reply = await call("find user", `${base}?page=${page}&per_page=${perPage}&filter=${encodeURIComponent(wanted)}`, { statuses: [200] });
        const list = userListSchema.safeParse(reply.body);
        if (!list.success) throw new AuthAdminError("find user", "the reply is not a user list");
        matches.push(...list.data.users.filter((u) => !u.deleted_at && u.email?.trim().toLowerCase() === wanted));
        if (list.data.users.length < perPage) break;
      }
      if (matches.length > 1) throw new AuthAdminError("find user", "more than one user has this email");
      return matches[0] ? { id: matches[0].id, tenantId: tenantClaimOf(matches[0], "find user") } : null;
    },
    async setTenantClaim(userId, tenantId) {
      const reply = await call("set tenant claim", userUrl(userId), { method: "PUT", body: { app_metadata: { tenant_id: tenantId } }, statuses: [200] });
      if (tenantClaimOf(parseUser("set tenant claim", reply.body), "set tenant claim") !== tenantId)
        throw new AuthAdminError("set tenant claim", "the user returned does not carry the new claim");
    },
    async readTenantClaim(userId) {
      const reply = await call("read user", userUrl(userId), { statuses: [200, 404] });
      if (reply.status === 404) return null;
      const user = parseUser("read user", reply.body);
      return user.deleted_at ? null : tenantClaimOf(user, "read user");
    },
    async createUser(input) {
      const reply = await call("create user", base, {
        method: "POST", body: { email: input.email, password: input.password, email_confirm: true, app_metadata: input.appMetadata ?? {} }, statuses: [200, 201],
      });
      return parseUser("create user", reply.body).id;
    },
    async generateLink(input) {
      let target: URL;
      try { target = new URL(input.confirmUrl); } catch { return null; }
      if (target.protocol !== "https:") return null;
      const reply = await call("generate link", `${root}/generate_link`, { method: "POST", body: { type: "magiclink", email: input.email } });
      const hashed = reply.status === 200 ? (reply.body as { hashed_token?: unknown } | null)?.hashed_token : null;
      if (typeof hashed !== "string" || hashed.length === 0 || hashed.length > 512) return null;
      target.search = ""; target.hash = "";
      target.searchParams.set("token_hash", hashed); target.searchParams.set("type", "magiclink"); target.searchParams.set("next", "/");
      return target.toString();
    },
    async deleteUser(userId) { await call("delete user", userUrl(userId), { method: "DELETE", statuses: [200, 204] }); },
  };
}

export async function signInWithPassword(
  options: { projectRef: string; anonKey: string; fetch?: typeof fetch; timeoutMs?: number }, email: string, password: string,
): Promise<string> {
  const reply = await jsonFetch(options.fetch ?? fetch, `https://${options.projectRef}.supabase.co/auth/v1/token?grant_type=password`, {
    method: "POST", headers: { apikey: options.anonKey }, body: { email, password }, timeoutMs: options.timeoutMs,
  }).catch(() => { throw new Error("Supabase Auth sign-in failed: no answer"); });
  const token = (reply.body as { access_token?: unknown } | null)?.access_token;
  if (reply.status !== 200 || typeof token !== "string") throw new Error(`Supabase Auth sign-in failed: HTTP ${reply.status}`);
  return token;
}
