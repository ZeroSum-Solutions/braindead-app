import { spawn, type ChildProcess } from "node:child_process";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SignJWT, decodeJwt } from "jose";
import pg from "pg";
import { createFakeGoogle } from "../../../../packages/core/test/calendar/fake-google";
import { findBundleLeaks } from "../../scripts/bundle-secrets";
import { assertThrowawayDatabaseEnv, childEnv, type Env } from "./child-env";
import { LIVE, SECOND_COMPANY } from "./env";
import { createFakeGoTrue, serveFakeGoTrue } from "./fake-gotrue";
import { bindPort, stopChild } from "./helpers";
import { pgAuthStore } from "./pg-auth-store";
import { redactingLog } from "./redact";
import { SNAPSHOT_SQL } from "./reset";
import { serveSignUpWorker } from "./sign-up-worker";

const ISSUER = "https://zs-e2e-live.local/auth/v1";
const MAX_TTL = 3600;
const dashboardDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const apiDir = path.resolve(dashboardDir, "../api");
const logDir = path.join(dashboardDir, "test-results", "live");
const hex32 = () => randomBytes(32).toString("hex");

function adminUrl(): URL {
  const url = new URL(process.env.ZS_TEST_DATABASE_URL ?? "postgres://postgres@127.0.0.1:55432/postgres");
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname.toLowerCase());
  if (!loopback || !url.port || ["5432", "54322"].includes(url.port) || url.search) {
    throw new Error("e2e:live only runs against the local test cluster (127.0.0.1:55432)");
  }
  return url;
}

function run(name: string, cmd: string, args: string[], opts: { cwd: string; env: Env }): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "pipe"] });
    const log = redactingLog(path.join(logDir, `${name}.log`));
    let out = "";
    child.stdout.on("data", (c: Buffer) => { out += c; log.write(c); });
    child.stderr.on("data", (c: Buffer) => log.write(c));
    child.once("error", reject).once("exit", (code) => {
      log.end();
      if (code === 0) resolve(out);
      else reject(new Error(`${name} exited with ${code}; see test-results/live/${name}.log`));
    });
  });
}

function start(name: string, cmd: string, args: string[], opts: { cwd: string; env: Env }): ChildProcess {
  const log = redactingLog(path.join(logDir, `${name}.log`));
  const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env as NodeJS.ProcessEnv, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout!.pipe(log);
  child.stderr!.pipe(log);
  return child;
}

async function waitFor(url: string, child: ChildProcess, name: string, timeoutMs: number) {
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline;) {
    if (child.exitCode !== null) throw new Error(`${name} stopped early; see test-results/live/${name}.log`);
    if (await fetch(url).then((r) => r.ok, () => false)) return;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`${name} did not answer ${url} within ${timeoutMs / 1000}s`);
}

async function withClient<T>(url: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try { return await fn(client); } finally { await client.end(); }
}

export default async function globalSetup() {
  mkdirSync(logDir, { recursive: true });
  await Promise.all([bindPort(LIVE.apiPort), bindPort(LIVE.webPort)]);
  const admin = adminUrl();
  const database = `zs_e2e_${Date.now().toString(36)}_${randomBytes(3).toString("hex")}`;
  const databaseUrl = Object.assign(new URL(admin), { pathname: `/${database}` });
  const runtimeUrl = Object.assign(new URL(databaseUrl), { username: "zs_runtime", password: "" });
  const [jwtSecret, bookingKeySecret, signInLimiterSecret, googleStateSecret, googleChannelSecret, signUpSecret, serviceKey] =
    [hex32(), hex32(), hex32(), hex32(), hex32(), hex32(), hex32()];
  const sealPair = generateKeyPairSync("x25519");
  const sealKeys = {
    publicKey: sealPair.publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    privateKey: sealPair.privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"),
  };
  const children: ChildProcess[] = [];
  const closers: (() => Promise<void>)[] = [];
  const teardown = async (keepLogs = process.env.ZS_LIVE_KEEP_LOGS === "1") => {
    for (const c of children.reverse()) await stopChild(c);
    for (const close of closers.reverse()) await close();
    await withClient(admin.href, (c) => c.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`));
    rmSync(path.join(dashboardDir, ".next-live"), { recursive: true, force: true });
    if (!keepLogs) rmSync(logDir, { recursive: true, force: true });
  };

  await withClient(admin.href, (c) => c.query(`CREATE DATABASE "${database}"`));
  try {
    const envFor = (set: Record<string, string>) => { const e = childEnv(set); assertThrowawayDatabaseEnv(e, database); return e; };
    const seedOut = await run("seed", "pnpm", ["run", "seed:demo"], {
      cwd: apiDir, env: envFor({ DATABASE_URL: databaseUrl.href, RUNTIME_DATABASE_URL: runtimeUrl.href, JWT_SECRET: jwtSecret }),
    });
    const token = /Dev JWT[^\n]*:\n(\S+)/.exec(seedOut)?.[1];
    if (!token) throw new Error("seed:demo did not print a dev JWT; see test-results/live/seed.log");
    await withClient(databaseUrl.href, (c) => c.query(SNAPSHOT_SQL));

    const claims = decodeJwt(token) as { sub?: string; app_metadata?: { tenant_id?: string } };
    const [ownerId, tenantId] = [claims.sub, claims.app_metadata?.tenant_id];
    if (!ownerId || !tenantId) throw new Error("Dev JWT has no user or tenant");

    const authPool = new pg.Pool({ connectionString: databaseUrl.href, max: 4 });
    closers.push(() => authPool.end());
    const store = pgAuthStore(authPool);
    const owner = await store.userById(ownerId);
    if (!owner) throw new Error("seed:demo did not add the owner to the auth stub");

    const secondTenantId = randomUUID();
    await authPool.query("INSERT INTO public.tenants (tenant_id, name) VALUES ($1, $2)", [secondTenantId, SECOND_COMPANY.name]);
    const addUser = async (email: string, role?: "owner" | "staff", tenant = tenantId, invitedBy: string | null = ownerId) => {
      const id = randomUUID();
      await authPool.query(
        "INSERT INTO auth.users (id, email, raw_app_meta_data) VALUES ($1, $2, $3::jsonb)",
        [id, email, JSON.stringify({ tenant_id: tenant })],
      );
      if (role) {
        await authPool.query(
          `INSERT INTO public.tenant_members (tenant_id, id, email, user_id, role, invited_by, created_at, updated_at)
           VALUES ($1, gen_random_uuid(), $2, $3, $4, $5, now(), now())`, [tenant, email, id, role, invitedBy],
        );
      }
      return id;
    };
    const [staffId, outsiderId] = [await addUser("staff@example.com", "staff"), await addUser("outsider@example.com")];
    await addUser(SECOND_COMPANY.email, "owner", secondTenantId, null);
    const anonKey = randomBytes(24).toString("base64url");
    const auth = await serveFakeGoTrue(createFakeGoTrue({ jwtSecret, issuer: ISSUER, anonKey, serviceKey, store, ttlSeconds: MAX_TTL }));
    closers.push(auth.close);
    const signUp = await serveSignUpWorker({ databaseUrl: databaseUrl.href, authUrl: auth.url, serviceKey, secret: signUpSecret });
    closers.push(signUp.close);
    const google = await createFakeGoogle({ clock: { now: () => new Date() } });
    closers.push(google.close);

    const now = Math.floor(Date.now() / 1000);
    const sign = async (sub: string, opts: { role: string; iss?: string; sessionId?: string }, ttl = MAX_TTL, withIat = true) => {
      const sessionId = opts.sessionId ?? (await store.startSession(sub));
      let jwt = new SignJWT({ role: opts.role, session_id: sessionId, app_metadata: { tenant_id: tenantId } })
        .setProtectedHeader({ alg: "HS256", typ: "JWT" }).setSubject(sub).setAudience("authenticated").setExpirationTime(now + ttl);
      if (withIat) jwt = jwt.setIssuedAt(now);
      return (opts.iss ? jwt.setIssuer(opts.iss) : jwt).sign(new TextEncoder().encode(jwtSecret));
    };
    const [ownerToken, otherToken, outsiderToken] = await Promise.all([
      sign(ownerId, { role: "authenticated", iss: ISSUER }), sign(staffId, { role: "authenticated", iss: ISSUER }),
      sign(outsiderId, { role: "authenticated", iss: ISSUER }),
    ]);
    const endedSession = await store.startSession(ownerId);
    const refusedTokens = {
      anonRole: await sign(ownerId, { role: "anon", iss: ISSUER }), noIssuer: await sign(ownerId, { role: "authenticated" }),
      noIssuedAt: await sign(ownerId, { role: "authenticated", iss: ISSUER }, MAX_TTL, false),
      tooLong: await sign(ownerId, { role: "authenticated", iss: ISSUER }, MAX_TTL + 1),
      signedOut: await sign(ownerId, { role: "authenticated", iss: ISSUER, sessionId: endedSession }), seedSevenDay: token,
    };
    await store.endSession(endedSession);

    const api = start("api", "pnpm", ["run", "start"], {
      cwd: apiDir,
      env: envFor({
        DATABASE_URL: runtimeUrl.href, JWT_VERIFIER: "hs256", JWT_SECRET: jwtSecret, JWT_ISSUER: ISSUER,
        JWT_MAX_TTL_SECONDS: String(MAX_TTL), JWT_CLOCK_SKEW_SECONDS: "60", SESSION_CHECK: "supabase",
        SUPABASE_URL: auth.url, SUPABASE_ANON_KEY: anonKey, SESSION_CACHE_SECONDS: "0", PORT: String(LIVE.apiPort),
        PUBLIC_BOOKING_KEY_SECRET: bookingKeySecret, SIGN_IN_LIMITER_SECRET: signInLimiterSecret,
        PUBLIC_BASE_URL: LIVE.apiUrl, SITES_STORE: "memory",
        SIGN_UP_WORKER_URL: signUp.url, SIGN_UP_ENV: "preview", SIGN_UP_INTERNAL_SECRET: signUpSecret,
        GOOGLE_CLIENT_ID: google.clientId, GOOGLE_CLIENT_SECRET: google.clientSecret,
        GOOGLE_OAUTH_BASE_URL: google.baseUrl, GOOGLE_TOKEN_BASE_URL: google.baseUrl, GOOGLE_API_BASE_URL: google.baseUrl,
        GOOGLE_REDIRECT_URL: `${LIVE.webUrl}/api/calendar/google/callback`, GOOGLE_RETURN_URL: `${LIVE.webUrl}/account/connections`,
        GOOGLE_STATE_SECRET: googleStateSecret, GOOGLE_TOKEN_PUBLIC_KEY: sealKeys.publicKey, GOOGLE_CHANNEL_SECRET: googleChannelSecret,
      }),
    });
    children.push(api);
    await waitFor(`${LIVE.apiUrl}/healthz`, api, "api", 30_000);

    const webEnv = envFor({
      NEXT_DIST_DIR: ".next-live", ZS_API_URL: LIVE.apiUrl, SUPABASE_URL: auth.url, SUPABASE_ANON_KEY: anonKey,
      DASHBOARD_SIGN_IN_PER_ADDRESS: "10000", DASHBOARD_SIGN_IN_GLOBAL: "10000",
      DASHBOARD_SIGN_IN_LIMITER_SECRET: signInLimiterSecret, DASHBOARD_SIGN_UP: "on", NEXT_TELEMETRY_DISABLED: "1",
    });
    await run("build", "pnpm", ["exec", "next", "build", "--webpack"], { cwd: dashboardDir, env: webEnv });
    const leaks = findBundleLeaks(path.join(dashboardDir, ".next-live"), [
      ownerToken, otherToken, outsiderToken, token, jwtSecret, anonKey,
      bookingKeySecret, signInLimiterSecret, googleStateSecret, googleChannelSecret, sealKeys.privateKey, signUpSecret, serviceKey,
    ]);
    if (leaks.length > 0) {
      throw new Error(`The dashboard build ships a token or secret: ${leaks.map((l) => `${l.kind} in ${l.file}`).join(", ")}`);
    }
    const web = start("web", "pnpm", ["exec", "next", "start", "--hostname", "127.0.0.1", "--port", String(LIVE.webPort)], {
      cwd: dashboardDir, env: webEnv,
    });
    children.push(web);
    await waitFor(LIVE.webUrl, web, "web", 60_000);

    Object.assign(process.env, {
      ZS_LIVE_TOKEN: ownerToken, ZS_LIVE_OTHER_TOKEN: otherToken, ZS_LIVE_OUTSIDER_TOKEN: outsiderToken,
      ZS_LIVE_REFUSED_TOKENS: JSON.stringify(refusedTokens), ZS_LIVE_AUTH_URL: auth.url, ZS_LIVE_SIGN_UP_WORKER_URL: signUp.url,
      ZS_LIVE_OWNER_EMAIL: owner.email, ZS_LIVE_RESET_DB_URL: databaseUrl.href,
    });
  } catch (error) {
    await teardown(true);
    throw error;
  }
  return teardown;
}
