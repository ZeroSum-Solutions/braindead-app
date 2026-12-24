// In-memory Supabase Auth admin API (/auth/v1/admin/users) stand-in for tests.
import { randomUUID } from "node:crypto";

export const FAKE_REF = "abcdefghijklmnopqrst";
export const FAKE_SERVICE_KEY = `sb_secret_${"f".repeat(32)}`;
export interface FakeUser { id: string; email: string; app_metadata: Record<string, unknown>; deleted_at?: string | null; }
export interface FakeRequest {
  readonly method: string; readonly url: string; readonly headers: Record<string, string>; readonly body: unknown;
}
export function fakeGoTrue(options: { ref?: string; serviceKey?: string } = {}) {
  const [ref, key] = [options.ref ?? FAKE_REF, options.serviceKey ?? FAKE_SERVICE_KEY];
  const [users, requests] = [new Map<string, FakeUser>(), [] as FakeRequest[]];
  let failWith: number | null = null;
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const entries = Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]);
    const headers = Object.fromEntries(entries);
    const [method, body] = [init.method ?? "GET", typeof init.body === "string" ? JSON.parse(init.body) : null];
    requests.push({ method, url: url.href, headers, body });
    if (url.origin !== `https://${ref}.supabase.co` || !url.pathname.startsWith("/auth/v1/admin/users"))
      return json(404, { code: "not_found" });
    if (failWith !== null) return json(failWith, { code: "unexpected_failure", msg: `echo ${headers.apikey}` });
    if (headers.apikey !== key || headers.authorization !== `Bearer ${key}`) return json(401, { error_code: "no_authorization" });
    const id = url.pathname.split("/")[5];
    if (!id) {
      if (method === "POST") {
        const taken = [...users.values()].some((x) => !x.deleted_at && x.email.toLowerCase() === String(body.email).toLowerCase());
        if (taken) return json(422, { error_code: "email_exists" });
        const u: FakeUser = { id: randomUUID(), email: String(body.email).toLowerCase(),
          app_metadata: { provider: "email", ...body.app_metadata } };
        users.set(u.id, u); return json(200, u);
      }
      const [pg, per] = [Number(url.searchParams.get("page") ?? "1"), Number(url.searchParams.get("per_page") ?? "50")];
      const all = [...users.values()].filter((u) => u.email.includes(url.searchParams.get("filter") ?? ""));
      return json(200, { aud: "authenticated", users: all.slice((pg - 1) * per, pg * per) });
    }
    const u = users.get(id);
    if (!u) return json(404, { error_code: "user_not_found" });
    if (method === "GET") return json(200, u);
    if (method === "PUT") { u.app_metadata = { ...u.app_metadata, ...body.app_metadata }; return json(200, u); }
    if (method === "DELETE") { users.delete(id); return json(200, {}); }
    return json(405, { code: "method_not_allowed" });
  }) as typeof globalThis.fetch;
  return {
    fetch, users, requests, failAll: (s: number | null) => { failWith = s; },
    addUser(email: string, appMetadata: Record<string, unknown> = {}) {
      const u: FakeUser = { id: randomUUID(), email, app_metadata: { provider: "email", providers: ["email"], ...appMetadata } };
      users.set(u.id, u); return u.id;
    },
    claimOf: (userId: string): unknown => users.get(userId)?.app_metadata.tenant_id,
  };
}
