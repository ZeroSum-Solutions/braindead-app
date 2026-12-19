// Test stand-in for Supabase Auth (GoTrue): serves last emailed link at GET /__test/last-link?email=.
import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { jwtVerify, SignJWT } from "jose";

export interface FakeUser { id: string; email: string; appMetadata: Record<string, unknown> }
export interface AuthStore {
  userByEmail(email: string): Promise<FakeUser | null>;
  userById(id: string): Promise<FakeUser | null>;
  startSession(userId: string): Promise<string>;
  sessionIsLive(sessionId: string): Promise<boolean>;
  endSession(sessionId: string): Promise<void>;
  endUserSessions(userId: string, keep?: string): Promise<void>;
}
export function memoryAuthStore(users: FakeUser[]): AuthStore & { sessions: Map<string, string> } {
  const sessions = new Map<string, string>();
  return {
    sessions,
    userByEmail: async (email) => users.find((u) => u.email === email.toLowerCase()) ?? null,
    userById: async (id) => users.find((u) => u.id === id) ?? null,
    startSession: async (userId) => { const id = randomUUID(); sessions.set(id, userId); return id; },
    sessionIsLive: async (id) => sessions.has(id),
    endSession: async (id) => { sessions.delete(id); },
    endUserSessions: async (userId, keep) => {
      for (const [id, owner] of sessions) if (owner === userId && id !== keep) sessions.delete(id);
    },
  };
}
export interface FakeGoTrueOptions {
  jwtSecret: string; issuer: string; anonKey: string; store: AuthStore; ttlSeconds?: number; now?: () => number;
}
export interface FakeGoTrue {
  handle(request: Request): Promise<Response>;
  fetch: typeof fetch;
  lastLink(email: string): string | null;
  calls: { method: string; path: string }[];
  signIn(user: FakeUser): Promise<{ accessToken: string; refreshToken: string; sessionId: string }>;
}
const json = (status: number, body: unknown) => Response.json(body, { status });
const err = (status: number, code: string, msg: string) => json(status, { code: status, error_code: code, msg });

export function createFakeGoTrue(options: FakeGoTrueOptions): FakeGoTrue {
  const ttl = options.ttlSeconds ?? 3600;
  const now = options.now ?? (() => Math.floor(Date.now() / 1000));
  const key = new TextEncoder().encode(options.jwtSecret);
  const links = new Map<string, { userId: string; expiresAt: number }>();
  const lastLinks = new Map<string, string>();
  const refreshTokens = new Map<string, { sessionId: string; userId: string }>();
  const calls: FakeGoTrue["calls"] = [];
  const userJson = (u: FakeUser) => ({
    id: u.id, aud: "authenticated", role: "authenticated", email: u.email, email_confirmed_at: "2026-01-01T00:00:00Z",
    app_metadata: u.appMetadata, user_metadata: {}, identities: [],
    created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z", is_anonymous: false,
  });
  async function sessionFor(user: FakeUser, sessionId: string) {
    const iat = now();
    const accessToken = await new SignJWT({
      role: "authenticated", session_id: sessionId, email: user.email, app_metadata: user.appMetadata,
      user_metadata: {}, aal: "aal1", is_anonymous: false,
    }).setProtectedHeader({ alg: "HS256", typ: "JWT" }).setSubject(user.id).setAudience("authenticated")
      .setIssuer(options.issuer).setIssuedAt(iat).setExpirationTime(iat + ttl).sign(key);
    const refreshToken = randomBytes(16).toString("hex");
    refreshTokens.set(refreshToken, { sessionId, userId: user.id });
    return {
      access_token: accessToken, token_type: "bearer", expires_in: ttl, expires_at: iat + ttl,
      refresh_token: refreshToken, user: userJson(user),
    };
  }
  async function claimsOf(req: Request) {
    const token = /^Bearer (.+)$/.exec(req.headers.get("authorization") ?? "")?.[1];
    if (!token) return null;
    try {
      const { payload } = await jwtVerify(token, key, { issuer: options.issuer, audience: "authenticated" });
      return payload as { sub: string; session_id: string };
    } catch { return null; }
  }
  async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const { method } = req;
    const path = url.pathname;
    calls.push({ method, path });
    if (path === "/__test/last-link" && method === "GET") {
      const link = lastLinks.get((url.searchParams.get("email") ?? "").toLowerCase());
      return link ? json(200, { link }) : json(404, { error: "no_link" });
    }
    if (req.headers.get("apikey") !== options.anonKey) return err(401, "no_api_key", "Invalid API key");
    const body = method === "POST" ? ((await req.json().catch(() => ({}))) as Record<string, unknown>) : {};
    if (path === "/auth/v1/otp" && method === "POST") {
      const email = String(body.email ?? "").toLowerCase();
      const user = await options.store.userByEmail(email);
      if (!user) {
        return body.create_user === false
          ? err(422, "otp_disabled", "Signups not allowed for otp")
          : err(400, "unsupported", "The fake never creates users");
      }
      const tokenHash = randomBytes(28).toString("hex");
      links.set(tokenHash, { userId: user.id, expiresAt: now() + 3600 });
      const link = new URL(url.searchParams.get("redirect_to") ?? "http://localhost/");
      link.searchParams.set("token_hash", tokenHash);
      link.searchParams.set("type", "email");
      lastLinks.set(email, link.href);
      return json(200, {});
    }
    if (path === "/auth/v1/verify" && method === "POST") {
      const link = links.get(String(body.token_hash ?? ""));
      links.delete(String(body.token_hash ?? ""));
      const user = link && link.expiresAt > now() ? await options.store.userById(link.userId) : null;
      if (!user || !["email", "magiclink"].includes(String(body.type))) {
        return err(403, "otp_expired", "Email link is invalid or has expired");
      }
      return json(200, await sessionFor(user, await options.store.startSession(user.id)));
    }
    if (path === "/auth/v1/token" && url.searchParams.get("grant_type") === "refresh_token" && method === "POST") {
      const tok = String(body.refresh_token ?? "");
      const entry = refreshTokens.get(tok);
      refreshTokens.delete(tok);
      const user = entry && (await options.store.sessionIsLive(entry.sessionId)) ? await options.store.userById(entry.userId) : null;
      if (!entry || !user) return err(400, "refresh_token_not_found", "Invalid Refresh Token: Refresh Token Not Found");
      return json(200, await sessionFor(user, entry.sessionId));
    }
    if (path === "/auth/v1/logout" && method === "POST") {
      const claims = await claimsOf(req);
      if (!claims || !(await options.store.sessionIsLive(claims.session_id))) {
        return err(404, "session_not_found", "Session not found");
      }
      const scope = url.searchParams.get("scope") ?? "global";
      if (scope === "local") await options.store.endSession(claims.session_id);
      else await options.store.endUserSessions(claims.sub, scope === "others" ? claims.session_id : undefined);
      for (const [tok, entry] of refreshTokens) {
        if (!(await options.store.sessionIsLive(entry.sessionId))) refreshTokens.delete(tok);
      }
      return new Response(null, { status: 204 });
    }
    if (path === "/auth/v1/user" && method === "GET") {
      const claims = await claimsOf(req);
      const user = claims && (await options.store.sessionIsLive(claims.session_id)) ? await options.store.userById(claims.sub) : null;
      return user ? json(200, userJson(user)) : err(403, "session_not_found", "Session not found");
    }
    return err(404, "not_found", "Not found");
  }
  return {
    handle, calls,
    fetch: (input, init) => handle(new Request(input, init)),
    lastLink: (email) => lastLinks.get(email.toLowerCase()) ?? null,
    async signIn(user) {
      const sessionId = await options.store.startSession(user.id);
      const s = await sessionFor(user, sessionId);
      return { accessToken: s.access_token, refreshToken: s.refresh_token, sessionId };
    },
  };
}

export async function serveFakeGoTrue(fake: FakeGoTrue): Promise<{ url: string; close(): Promise<void> }> {
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
      const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
      const init: RequestInit = { method: req.method ?? "GET", headers, ...(body ? { body } : {}) };
      fake.handle(new Request(`http://${req.headers.host}${req.url}`, init)).then(async (r) => {
        res.writeHead(r.status, Object.fromEntries(r.headers)).end(Buffer.from(await r.arrayBuffer()));
      }, () => res.writeHead(500).end());
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("fake GoTrue did not get a port");
  return { url: `http://127.0.0.1:${addr.port}`, close: () => new Promise((r) => server.close(() => r())) };
}
