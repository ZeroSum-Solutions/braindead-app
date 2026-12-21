// Negative security/isolation checks against a hosted project and its deploys. Exits 1 if any check fails.
import { randomUUID } from "node:crypto";
import process from "node:process";
import { SIGN_IN_ADMIT_PATH } from "@zs/contracts";
import { asService, assertRuntimeLogin, createScopedDatabase } from "@zs/db";
import { readMigrationTables, runDataApiProbes, tablesToProbe, type DataApiTable } from "../data-api-probe.js";
import { signDevToken } from "../dev-token.js";
import { temporaryMember } from "../hosted-check-member.js";
import {
  abandonedTransactionProbe, abandonGate, concurrentTenantProbe, hostedCheckArgs,
  poolerTransport, sessionContaminationProbe, transportGate,
} from "../hosted-probes.js";
import { hostedPool, redactSecrets } from "../hosted.js";
import { assertServiceKey, createSupabaseAuthAdmin, signInWithPassword } from "../supabase-auth-admin.js";
import { hostedTarget, sysClock as clock } from "./cli-kit.js";

const env = process.env, { transport: expected, abandonRounds } = hostedCheckArgs(process.argv.slice(2));
const projectRef = env.ZS_TARGET_REF ?? "", supabaseUrl = `https://${projectRef}.supabase.co`;
const runtimeTarget = hostedTarget("RUNTIME_DATABASE_URL", "zs_runtime");
const migratorTarget = hostedTarget("MIGRATOR_DATABASE_URL", "zs_migrator");
const serviceTarget = hostedTarget("SERVICE_DATABASE_URL", "postgres");
const apiUrl = new URL(env.API_URL ?? "").origin, dashboardUrl = new URL(env.DASHBOARD_URL ?? "").origin;
const tenantA = env.ZS_TENANT_ID ?? "", tenantB = randomUUID();
const errMsg = (e: unknown) => redactSecrets(e instanceof Error ? e.message : String(e));
const errCode = (e: unknown) => `refused ${(e as { code?: string })?.code}`;

const results: { name: string; ok: boolean; detail: unknown }[] = [];
async function check(name: string, run: () => Promise<{ ok: boolean; detail?: unknown }>) {
  try { const { ok, detail } = await run(); results.push({ name, ok, detail: detail ?? null }); }
  catch (e) { results.push({ name, ok: false, detail: `threw: ${errMsg(e)}` }); }
}
const statusOf = async (url: string, init?: RequestInit) => (await fetch(url, init)).status;
const rowsOf = async <T extends object = Record<string, unknown>>(p: typeof runtime, sql: string, args?: unknown[]) =>
  (await p.query<T>(sql, args)).rows;

const runtime = hostedPool(runtimeTarget, 10), observer = hostedPool(runtimeTarget, 2);
const migrator = hostedPool(migratorTarget, 1), service = hostedPool(serviceTarget, 1);
const transport = { ...poolerTransport(runtimeTarget.port), expected };
const resetFailures: string[] = [];
const scopedOptions = { onResetFailure: (e: unknown) => { resetFailures.push(redactSecrets(String(e))); } };
const minted = (tenantId: string, actorId: string, issuer = env.JWT_ISSUER) =>
  signDevToken(env.JWT_SECRET ?? "", { tenantId, actorId, sessionId: randomUUID() }, clock, 300, issuer);
const api = async (path: string, token: string | null, init: RequestInit = {}) => {
  const headers: Record<string, string> = {
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(init.body ? { "Content-Type": "application/json", "Idempotency-Key": randomUUID() } : {}),
  };
  const res = await fetch(apiUrl + path, { ...init, headers });
  return { status: res.status, body: await res.json().catch(() => null) as Record<string, unknown> | null };
};
const TENANT_TABLES = (await rowsOf<{ name: string }>(runtime,
  "SELECT c.relname AS name FROM pg_class c WHERE c.relnamespace='public'::regnamespace AND c.relkind IN ('r','p')"
  + " AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid=c.oid AND a.attname='tenant_id' AND NOT a.attisdropped) ORDER BY 1"
)).map((r) => r.name);
const CATALOG_TABLES = await rowsOf<DataApiTable>(runtime,
  "SELECT n.nspname AS schema, c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace"
  + " WHERE n.nspname IN ('public','zs_internal') AND c.relkind IN ('r','p') ORDER BY 1, 2");

const keysReply = await fetch(`https://api.supabase.com/v1/projects/${projectRef}/api-keys?reveal=true`, {
  headers: { Authorization: `Bearer ${env.SUPABASE_ACCESS_TOKEN}` }, redirect: "error",
});
const keys = await keysReply.json().catch(() => null) as { name?: string; api_key?: string }[] | null;
if (!keysReply.ok || !Array.isArray(keys))
  throw new Error(`Management API refused to list the project's API keys: HTTP ${keysReply.status}`);
const anonKey = keys.find((k) => k.name === "anon")?.api_key ?? "";
if (!anonKey) throw new Error("the project has no anon key");
const admin = createSupabaseAuthAdmin({
  projectRef, serviceKey: assertServiceKey(keys.find((k) => k.name === "service_role")?.api_key, projectRef),
});
const password = randomUUID() + randomUUID(), signIn = (email: string) => signInWithPassword({ projectRef, anonKey }, email, password);
const emailA = `zs-check-a-${randomUUID()}@example.com`, emailB = `zs-check-b-${randomUUID()}@example.com`;
const created: string[] = [], memberA = temporaryMember(service, tenantA, randomUUID);
let tokenA = "", tokenB = "", userA = "";
try {
  userA = await admin.createUser({ email: emailA, password, appMetadata: { tenant_id: tenantA } });
  created.push(userA, await admin.createUser({ email: emailB, password, appMetadata: { tenant_id: tenantB } }));
  await memberA.add({ email: emailA, userId: userA });
  [tokenA, tokenB] = await Promise.all([signIn(emailA), signIn(emailB)]);
} catch (e) { results.push({ name: "temporary users and member are set up", ok: false, detail: errMsg(e) }); }

try {
  await check("runtime URL uses the transport the deployment uses", async () => transportGate(runtimeTarget.port, expected));
  await check("runtime login is unprivileged and a member of authenticated only", async () => {
    const [row] = await rowsOf(runtime, "SELECT r.rolsuper, r.rolbypassrls, r.rolcreaterole, r.rolcreatedb, r.rolreplication, "
      + "array(SELECT g.rolname::text FROM pg_auth_members m JOIN pg_roles g ON g.oid=m.roleid WHERE m.member=r.oid) "
      + "AS member_of FROM pg_roles r WHERE r.rolname=session_user");
    await assertRuntimeLogin(runtime);
    const privs = [row!.rolsuper, row!.rolbypassrls, row!.rolcreaterole, row!.rolcreatedb, row!.rolreplication];
    return { ok: privs.every((v) => !v) && JSON.stringify(row!.member_of) === '["authenticated"]', detail: row };
  });
  const refuses = async (p: Promise<unknown>) => ({ ok: await p.then(() => false, () => true) });
  await check("API startup guard refuses the migrator login", () => refuses(assertRuntimeLogin(migrator)));
  await check("scoped transactions refuse the migrator login", () =>
    refuses(createScopedDatabase(migrator, scopedOptions).tenant(tenantA, async () => true)));
  await check("runtime cannot SET ROLE to owners or privileged roles", async () => {
    const roles = ["zs_migrator", "zs_dispatcher", "zs_function_owner", "zs_rate_limiter",
      "postgres", "service_role", "anon", "authenticator", "supabase_admin"];
    const out: Record<string, string> = {}, c = await runtime.connect();
    try {
      const trySql = async (k: string, sql: string) => {
        await c.query("BEGIN"); out[k] = await c.query(sql).then(() => "ALLOWED", errCode); await c.query("ROLLBACK");
      };
      for (const r of roles) await trySql(r, `SET LOCAL ROLE ${r}`);
      await trySql("session authorization postgres", "SET LOCAL SESSION AUTHORIZATION postgres");
    } finally { c.release(true); }
    return { ok: Object.values(out).every((v) => v.startsWith("refused")), detail: out };
  });
  await check("every tenant table is owned by zs_migrator, forces RLS, and grants anon nothing", async () => {
    const rows = await rowsOf(runtime, "SELECT c.relname, pg_get_userbyid(c.relowner) AS owner, c.relrowsecurity AS rls, "
      + "c.relforcerowsecurity AS forced, has_table_privilege('anon', c.oid, 'SELECT,INSERT,UPDATE,DELETE') AS anon_any "
      + "FROM pg_class c WHERE c.relname = ANY($1) AND c.relnamespace='public'::regnamespace", [TENANT_TABLES]);
    const valid = rows.every((r) => r.owner === "zs_migrator" && r.rls && r.forced && !r.anon_any);
    return { ok: rows.length === TENANT_TABLES.length && rows.length >= 10 && valid, detail: rows };
  });
  let contactsA = -1;
  await check("runtime sees tenant A rows only under tenant A, none under tenant B or no tenant", async () => {
    const counts = async (tenant: string | null) => {
      const c = await runtime.connect(), out: Record<string, number> = {};
      try {
        await c.query("BEGIN; SET LOCAL ROLE authenticated");
        await c.query("SELECT set_config('app.tenant_id', $1, true)", [tenant ?? ""]);
        for (const t of TENANT_TABLES)
          out[t] = (await c.query(`SELECT count(*)::int AS n FROM public.${t} WHERE tenant_id=$1`, [tenantA])).rows[0].n;
        await c.query("ROLLBACK"); return out;
      } finally { c.release(); }
    };
    const [a, b, none] = await Promise.all([counts(tenantA), counts(tenantB), counts(null)]);
    contactsA = a.crm_contacts ?? 0;
    const zero = (m: Record<string, number>) => Object.values(m).every((n) => n === 0);
    return { ok: contactsA >= 12 && zero(b) && zero(none), detail: { a, b, none } };
  });
  await check("runtime cannot write history or tenants directly", async () => {
    const rolledBack = new Error("probe rolled back");
    const attempt = (sql: string) => createScopedDatabase(runtime, scopedOptions).tenant(tenantA, async (tx) => {
      await tx.query(sql, [tenantA]); throw rolledBack;
    }).then(() => "ALLOWED", (e: unknown) => e === rolledBack ? "ALLOWED (rolled back)" : errCode(e));
    const out = {
      insertAction: await attempt("INSERT INTO actions (tenant_id,id,actor_id,action_type,target,payload,idempotency_key,"
        + "result,created_at) VALUES ($1,gen_random_uuid(),gen_random_uuid(),'x','{}','{}','k','{}',now())"),
      deleteOutbox: await attempt("DELETE FROM outbox WHERE tenant_id=$1"),
      renameTenant: await attempt("UPDATE tenants SET name='x' WHERE tenant_id=$1"),
      deleteBooking: await attempt("DELETE FROM bookings WHERE tenant_id=$1"),
    };
    return { ok: Object.values(out).every((v) => v.startsWith("refused")), detail: out };
  });
  await check("pooled runtime connections keep tenants apart under 200 concurrent transactions", async () => {
    const p = await concurrentTenantProbe(createScopedDatabase(runtime, { ...scopedOptions, maxWaiting: 256 }),
      [{ tenantId: tenantA, contacts: contactsA }, { tenantId: tenantB, contacts: 0 }]);
    return { ok: p.ok, detail: { transport, ...p.detail } };
  });
  await check("pooled runtime sessions carry no session state into later transactions", async () => {
    const p = await sessionContaminationProbe(createScopedDatabase(runtime, scopedOptions), tenantB);
    return { ok: p.ok, detail: { transport, ...p.detail } };
  });
  await check("abandoned in-flight transactions leave no session state on reused backends", async () => {
    let reported = 0;
    const db = createScopedDatabase(runtime, { onResetFailure: () => { reported += 1; } });
    const probe = await abandonedTransactionProbe(db, observer, tenantB, abandonRounds === undefined ? {} : { rounds: abandonRounds });
    const gate = abandonGate(probe, expected);
    const unreported = reported === probe.detail.abandoned ? []
      : [`${probe.detail.abandoned} abandoned, ${reported} reported through onResetFailure`];
    return { ok: gate.ok && !unreported.length, detail: { transport, verdict: gate.verdict, unreported, reported, ...probe.detail } };
  });
  await check("no scoped transaction failed its session reset", async () =>
    ({ ok: resetFailures.length === 0, detail: { transport, failures: resetFailures.length, first: resetFailures.slice(0, 3) } }));
  await check("no cron job has an open failure alert", async () => {
    const open = await asService(service, async (tx) => {
      if ((await tx.query<{ present: string | null }>("SELECT to_regclass('public.cron_alerts') AS present")).rows[0]?.present == null)
        return null;
      return (await tx.query<{ job: string; failure_count: number; last_failed_at: Date; last_error: string }>(
        "SELECT job, failure_count, last_failed_at, last_error FROM public.cron_alerts "
        + "WHERE resolved_at IS NULL ORDER BY last_failed_at DESC"
      )).rows;
    });
    return open === null ? { ok: true, detail: "cron_alerts is not migrated yet" }
      : { ok: open.length === 0, detail: open.map((r) => ({ ...r, last_error: redactSecrets(r.last_error) })) };
  });
  await check("API: every JSON answer has nosniff and /v1 answers are no-store", async () => {
    const hdr = async (path: string, token: string | null) => {
      const res = await fetch(apiUrl + path, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
      await res.arrayBuffer();
      return { status: res.status, nosniff: res.headers.get("x-content-type-options"), cache: res.headers.get("cache-control") };
    };
    const seen = {
      healthz: await hdr("/healthz", null), unauthenticated: await hdr("/v1/crm/contacts", null),
      member: await hdr("/v1/crm/contacts", tokenA),
    };
    const ok = Object.values(seen).every((r) => r.nosniff === "nosniff")
      && seen.unauthenticated.cache === "no-store" && seen.member.cache === "no-store";
    return { ok, detail: seen };
  });
  const resources = await api("/v1/booking/resources", tokenA), deals = await api("/v1/crm/deals?limit=1", tokenA);
  const resourceId = (resources.body?.items as { id: string }[] | undefined)?.[0]?.id ?? "";
  const deal = (deals.body?.items as { id: string; pipelineId: string; stageId: string; revision: number }[] | undefined)?.[0];
  const me = await api("/v1/me", tokenA);
  await check("API: tenant A reads its own records", async () => {
    let total = 0, pages = 0, ok = true;
    for (let offset: number | null = 0; offset !== null && pages < 100; pages += 1) {
      const page = await api(`/v1/crm/contacts?limit=100&offset=${offset}`, tokenA);
      if (page.status !== 200) { ok = false; break; }
      total += (page.body?.items as unknown[] | undefined)?.length ?? 0;
      offset = (page.body?.nextOffset as number | null | undefined) ?? null;
    }
    return {
      ok: ok && contactsA >= 12 && total === contactsA && resources.status === 200 && Boolean(resourceId) && Boolean(deal)
        && me.status === 200 && me.body?.tenantId === tenantA && me.body?.userId === userA && me.body?.role === "staff",
      detail: { me: me.status, role: me.body?.role ?? null, contacts: total, pages, resources: resources.status, deals: deals.status },
    };
  });
  await check("API: a signed-in user who is no member of the claimed tenant is refused, also for tenant A's ids", async () => {
    const iso = (days: number) => new Date(Date.now() + days * 86400000).toISOString().replace(/\.\d{3}Z$/, ".000Z");
    const from = iso(1), to = iso(3), post = (body: object): RequestInit => ({ method: "POST", body: JSON.stringify(body) });
    const out = {
      contacts: await api("/v1/crm/contacts", tokenB), bookings: await api("/v1/booking/bookings", tokenB),
      slots: await api(`/v1/booking/slots?resourceId=${resourceId}&from=${from}&to=${to}`, tokenB),
      book: await api("/v1/booking/bookings", tokenB, post({ resourceId, startsAt: from })),
      moveDeal: await api(`/v1/crm/deals/${deal?.id}/stage`, tokenB,
        post({ pipelineId: deal?.pipelineId, stageId: deal?.stageId, expectedRevision: deal?.revision })),
    };
    const detail = Object.fromEntries(Object.entries(out).map(([k, v]) => [k, {
      status: v.status, items: (v.body?.items as unknown[] | undefined)?.length,
      code: (v.body?.error as { code?: string } | undefined)?.code,
    }]));
    return { ok: Object.values(out).every((v) => v.status === 403), detail };
  });
  await check("API: missing, wrong-issuer, forged, sessionless and signed-out tokens get 401", async () => {
    const ended = await signIn(emailA);
    const logout = await statusOf(`${supabaseUrl}/auth/v1/logout?scope=local`, {
      method: "POST", headers: { apikey: anonKey, Authorization: `Bearer ${ended}` },
    });
    const forged = await signDevToken(
      "x".repeat(48), { tenantId: tenantA, actorId: userA, sessionId: randomUUID() }, clock, 300, env.JWT_ISSUER,
    );
    const statuses = {
      none: (await api("/v1/crm/contacts", null)).status,
      wrongIssuer: (await api("/v1/crm/contacts", await minted(tenantA, userA, "https://evil.example/"))).status,
      forged: (await api("/v1/crm/contacts", forged)).status,
      noSession: (await api("/v1/crm/contacts", await minted(tenantA, userA))).status,
      signedOut: (await api("/v1/crm/contacts", ended)).status,
    };
    return { ok: logout === 204 && Object.values(statuses).every((s) => s === 401), detail: { logout, ...statuses } };
  });
  await check("API: 120 concurrent requests from tenant A's member and a non-member never cross", async () => {
    const rows = await Promise.all(Array.from({ length: 120 }, async (_, i) => {
      const a = i % 2 === 0, path = i % 4 < 2 ? "/v1/crm/contacts?limit=100" : "/v1/booking/bookings?limit=100";
      const res = await api(path, a ? tokenA : tokenB);
      return { a, status: res.status, items: (res.body?.items as unknown[] | undefined)?.length ?? -1 };
    }));
    const bad = rows.filter((r) => (r.a ? r.status !== 200 || r.items <= 0 : r.status !== 403));
    return { ok: bad.length === 0, detail: { total: rows.length, bad: bad.slice(0, 5) } };
  });
  await check("API: the sign-in limit route is deployed, and refuses a call with no or a wrong secret (401, charges nothing)", async () => {
    const call = (headers: Record<string, string>) => statusOf(apiUrl + SIGN_IN_ADMIT_PATH, {
      method: "POST", headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({ address: "direct", perAddress: 5, global: 30 }),
    });
    const statuses = { none: await call({}), wrong: await call({ Authorization: `Bearer ${"x".repeat(48)}` }) };
    return { ok: Object.values(statuses).every((s) => s === 401), detail: statuses };
  });
  await check("dashboard proxy refuses anonymous, forged-cookie and bearer callers", async () => {
    const bypass: Record<string, string> = env.VERCEL_PROTECTION_BYPASS
      ? { "x-vercel-protection-bypass": env.VERCEL_PROTECTION_BYPASS } : {};
    const hit = (path: string, h: Record<string, string> = {}) => statusOf(`${dashboardUrl}${path}`, { headers: { ...bypass, ...h } });
    const reached = await hit("/sign-in");
    const statuses = {
      anonymous: await hit("/api/v1/crm/contacts"),
      forgedCookie: await hit("/api/v1/crm/contacts", { Cookie: "zs_dashboard_session=9999999999.abcdef.forged" }),
      bearerB: await hit("/api/v1/crm/contacts", { Authorization: `Bearer ${tokenB}` }),
      bearerA: await hit("/api/v1/crm/contacts", { Authorization: `Bearer ${tokenA}` }),
      session: await hit("/api/session"),
    };
    return { ok: reached === 200 && Object.values(statuses).every((s) => s === 401), detail: { reached, ...statuses } };
  });
  const migUrl = new URL("../../../../supabase/migrations/", import.meta.url);
  await check("Data API: refuses anon and tenant A's member the action RPC and every table", async () => {
    const { tables, missingFromCatalog } = tablesToProbe(await readMigrationTables(migUrl), CATALOG_TABLES);
    const probe = await runDataApiProbes({
      fetch, supabaseUrl, anonKey, userToken: tokenA, tenantA, tenantB, tables, missingFromCatalog, generateId: randomUUID,
    });
    return { ok: Boolean(tokenA) && probe.ok, detail: { signedIn: Boolean(tokenA), ...probe.detail } };
  });
} finally {
  const removal = await memberA.remove();
  if (removal) results.push({ name: "cleanup: the temporary member is removed", ok: removal.ok, detail: removal.detail });
  for (const userId of created) {
    const err = await admin.deleteUser(userId).then(() => null, errMsg);
    results.push({ name: "cleanup: a temporary Auth user is deleted", ok: err === null, detail: { userId, error: err } });
  }
  await Promise.all([runtime.end(), observer.end(), migrator.end(), service.end()]);
}

const failed = results.filter((r) => !r.ok);
console.log(JSON.stringify({
  projectRef, apiUrl, dashboardUrl, checkedAt: new Date().toISOString(),
  passed: results.length - failed.length, failed: failed.length, results,
}, null, 2));
if (failed.length > 0) process.exitCode = 1;
