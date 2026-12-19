import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { describe, expect, it } from "vitest";
import { withTestDatabase } from "@zs/db/testing";
import {
  dataApiRequest, evaluateDataApiReply, readMigrationTables, runDataApiProbes,
  tablesInMigrations, tablesToProbe, type DataApiTable,
} from "../src/data-api-probe.js";
const migrations = new URL("../../../supabase/migrations/", import.meta.url);
const [SUPABASE_URL, ANON_KEY, USER_TOKEN] = ["https://abcdefghijklmnopqrst.supabase.co", "anon-key-for-tests", "user.token.for-tests"];
const ctx = { supabaseUrl: SUPABASE_URL, anonKey: ANON_KEY, tenantA: randomUUID(), tenantB: randomUUID() };
interface Seen { method: string; url: URL; headers: Record<string, string>; body: unknown }
type Answer = { status: number; body?: unknown; html?: boolean };
const tableOf = (r: Seen) => decodeURIComponent(r.url.pathname.split("/").at(-1)!);
const isRpc = (r: Seen) => r.url.pathname.startsWith("/rest/v1/rpc/");
const isControl = (r: Seen) => r.url.pathname.startsWith("/rest/v1/rpc/zs_probe_missing_");
const isUser = (r: Seen) => r.headers.Authorization === `Bearer ${USER_TOKEN}`;
const withRpcs = (fn: (r: Seen) => Answer) => (r: Seen): Answer =>
  isControl(r) ? { status: 404, body: { code: "PGRST202", message: "Could not find the function" } }
    : isRpc(r) ? { status: isUser(r) ? 403 : 401, body: { code: "42501", message: "permission denied" } } : fn(r);
const fakePostgrest = (answer: (r: Seen) => Answer) => {
  const seen: Seen[] = [];
  const fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const req: Seen = { method: init.method ?? "GET", url: new URL(String(input)), headers: init.headers as Record<string, string>,
      body: typeof init.body === "string" ? JSON.parse(init.body) : null };
    seen.push(req);
    const rep = answer(req);
    return rep.html ? new Response("<html>Bad gateway</html>", { status: rep.status, headers: { "Content-Type": "text/html" } })
      : new Response(rep.body === undefined ? null : JSON.stringify(rep.body), { status: rep.status });
  }) as typeof globalThis.fetch;
  return { fetch, seen };
};
const CATALOG_SQL = `SELECT n.nspname AS schema, c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
  WHERE n.nspname IN ('public','zs_internal') AND c.relkind IN ('r','p','v','m','f') ORDER BY 1,2`;
async function coverageGaps(pool: Pool, fromMig: readonly DataApiTable[]) {
  const { tables, missingFromCatalog } = tablesToProbe(fromMig, (await pool.query<DataApiTable>(CATALOG_SQL)).rows);
  const parsed = new Set(fromMig.map((t) => `${t.schema}.${t.name}`));
  return [...missingFromCatalog.map((n) => `migration table not in catalog: ${n}`),
    ...tables.map((t) => `${t.schema}.${t.name}`).filter((n) => !parsed.has(n) && n !== "zs_internal.schema_migrations")
      .map((n) => `catalog table not in migrations: ${n}`)];
}
async function exposureViolations(pool: Pool) {
  const { rows } = await pool.query<{ violation: string }>(`WITH t AS (
      SELECT c.oid, n.nspname AS schema, format('%s.%s', n.nspname, c.relname) AS name, c.relrowsecurity, c.relforcerowsecurity
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname IN ('public','zs_internal') AND c.relkind IN ('r','p','v','m','f')),
    grantees AS (
      SELECT DISTINCT t.name, CASE WHEN acl.grantee=0 THEN 'PUBLIC' ELSE pg_get_userbyid(acl.grantee)::text END AS grantee
      FROM t, LATERAL (SELECT (aclexplode(c.relacl)).grantee FROM pg_class c WHERE c.oid=t.oid
        UNION ALL SELECT (aclexplode(a.attacl)).grantee FROM pg_attribute a WHERE a.attrelid=t.oid AND NOT a.attisdropped) acl
      WHERE acl.grantee=0 OR pg_get_userbyid(acl.grantee)='anon'
        OR (t.schema='zs_internal' AND pg_get_userbyid(acl.grantee) IN ('authenticated','service_role')))
    SELECT name || ': RLS not enabled' AS violation FROM t WHERE schema='public' AND NOT relrowsecurity
    UNION ALL SELECT name || ': RLS not forced' FROM t WHERE schema='public' AND NOT relforcerowsecurity
    UNION ALL SELECT name || ': granted to ' || grantee FROM grantees`);
  return rows.map((r) => r.violation).sort();
}
const R = (status: number, rows: number | null, code: string | null) => ({ status, rows, code });
const REPLY_CASES = ([
  [true, "refused", [["select", 404, null, "PGRST205"], ["insert", 406, null, "PGRST106"], ["update", 401, null, "42501"],
    ["delete", 403, null, "42501"], ["select", 404, null, "42P01"], ["rpc", 403, null, "42501"], ["rpc", 406, null, "PGRST106"]]],
  [false, "credentials rejected", [["select", 401, null, "PGRST301"], ["insert", 401, null, "PGRST302"],
    ["delete", 401, null, "PGRST303"], ["update", 500, null, "PGRST300"], ["rpc", 401, null, "PGRST301"],
    ["select", 401, null, null]]],
  [false, "unexpected reply", [["select", 404, null, "PGRST202"], ["rpc", 404, null, "PGRST202"], ["select", 400, null, "PGRST100"],
    ["select", 403, null, "PGRST106"], ["update", 406, null, "PGRST116"], ["update", 204, null, null], ["select", 503, null, null],
    ["select", 404, null, null], ["insert", 400, null, "23502"], ["select", 0, null, null]]],
  [true, "empty", [["select", 200, 0, null], ["update", 200, 0, null], ["delete", 200, 0, null]]],
  [false, "rows returned", [["select", 200, 3, null], ["delete", 200, 1, null]]],
  [false, "write accepted", [["insert", 201, 1, null], ["insert", 201, 0, null], ["rpc", 200, null, null]]],
] as const).flatMap(([denied, reason, list]) => list.map(([op, s, rows, code]) => [op, s, rows, code, denied, reason] as const));
describe("tables, catalog RLS invariants, requests and reply classification", () => {
  it("matches migrations to catalog, enforces forced RLS / no PUBLIC/anon grants, parses DDL", async () => {
    const tables = await readMigrationTables(migrations);
    expect(tables).toContainEqual({ schema: "public", name: "tenant_members" });
    await withTestDatabase(async (db) => {
      expect([await coverageGaps(db.pool, tables), await exposureViolations(db.pool)]).toEqual([[], []]);
      await db.pool.query("SELECT 1 AS id INTO public.zs_probe_unparsed");
      expect(await coverageGaps(db.pool, tables)).toEqual(["catalog table not in migrations: public.zs_probe_unparsed"]);
      await db.pool.query("DROP TABLE public.zs_probe_unparsed");
      await db.pool.query("CREATE TABLE public.zs_probe_exposed (tenant_id uuid);"
        + " GRANT SELECT ON public.zs_probe_exposed TO PUBLIC; GRANT SELECT ON zs_internal.schema_migrations TO authenticated");
      expect(await exposureViolations(db.pool)).toEqual([
        "public.zs_probe_exposed: RLS not enabled", "public.zs_probe_exposed: RLS not forced",
        "public.zs_probe_exposed: granted to PUBLIC", "zs_internal.schema_migrations: granted to authenticated",
      ].sort());
    });
    expect(tablesInMigrations([`-- CREATE TABLE public.commented_out (id int);
      /* CREATE TABLE ghost (id int); */ CREATE TABLE IF NOT EXISTS zs_internal.ledger (id int);
      create table "Quoted" (id int); CREATE TABLE plain(id int);
      EXECUTE format($f$CREATE TABLE public.%I (id int)$f$, t);
      CREATE TABLE public.part_2026 PARTITION OF public.parent FOR VALUES IN (1);`])).toEqual([
      { schema: "public", name: "part_2026" }, { schema: "public", name: "plain" },
      { schema: "public", name: "quoted" }, { schema: "zs_internal", name: "ledger" },
    ]);
    expect(tablesToProbe([{ schema: "public", name: "tenants" }, { schema: "public", name: "tenant_members" }],
      [{ schema: "public", name: "tenants" }, { schema: "zs_internal", name: "schema_migrations" }])).toEqual({
      tables: [{ schema: "public", name: "tenant_members" }, { schema: "public", name: "tenants" },
        { schema: "zs_internal", name: "schema_migrations" }], missingFromCatalog: ["public.tenant_members"],
    });
    const t = { schema: "public", name: "tenant_members" };
    const [sel, ins, upd, del] = (["select", "insert", "update", "delete"] as const)
      .map((op) => dataApiRequest(t, op, op === "select" ? USER_TOKEN : ANON_KEY, ctx));
    expect(sel!.url).toBe(`${SUPABASE_URL}/rest/v1/tenant_members?select=*&limit=5`);
    expect(sel!.init).toMatchObject({ method: "GET",
      headers: { apikey: ANON_KEY, Authorization: `Bearer ${USER_TOKEN}`, "Accept-Profile": "public" } });
    expect(ins!.init).toMatchObject({ method: "POST", headers: { "Content-Profile": "public", Prefer: "return=representation" } });
    expect([JSON.parse(String(ins!.init.body)), upd!.url, upd!.init.method, JSON.parse(String(upd!.init.body)),
      del!.url, del!.init.method, del!.init.body]).toEqual([
      { tenant_id: ctx.tenantB }, `${SUPABASE_URL}/rest/v1/tenant_members?tenant_id=eq.${ctx.tenantA}`, "PATCH", { tenant_id: ctx.tenantA },
      `${SUPABASE_URL}/rest/v1/tenant_members?tenant_id=eq.${ctx.tenantB}`, "DELETE", undefined,
    ]);
  });
  it.each(REPLY_CASES)("evaluateDataApiReply %s %i/%s/%s -> %s (%s)", (op, status, rows, code, denied, reason) => {
    expect(evaluateDataApiReply(op, R(status, rows, code))).toEqual({ denied, reason });
  });
});
describe("runDataApiProbes against fake PostgREST", () => {
  const tablesP = readMigrationTables(migrations);
  const run = async (answer: (r: Seen) => Answer, extra: { missingFromCatalog?: string[]; tables?: DataApiTable[] } = {}) => {
    const pg = fakePostgrest(answer);
    return { ...(await runDataApiProbes({ ...ctx, fetch: pg.fetch, userToken: USER_TOKEN, generateId: randomUUID,
      tables: extra.tables ?? await tablesP, ...(extra.missingFromCatalog ? { missingFromCatalog: extra.missingFromCatalog } : {}) })),
    seen: pg.seen };
  };
  const nf = () => ({ status: 404, body: { code: "PGRST205" } });
  it("passes on graphql_public or RLS-protected public; fails on leaks, writes, outages, tokens, RPCs", async () => {
    const tables = (await tablesP).length;
    const g = await run(() => ({ status: 406, body: { code: "PGRST106", message: "Invalid schema" } }));
    expect([g.ok, tables > 0, g.detail.probed, g.seen.length, g.seen.filter(isUser).length])
      .toEqual([true, true, tables, 4 + tables * 8, 2 + tables * 4]);
    for (const op of ["GET", "POST", "PATCH", "DELETE"])
      expect(g.seen.filter((r) => !isRpc(r) && r.method === op)).toHaveLength(tables * 2);
    expect(g.seen.every((r) => r.headers.apikey === ANON_KEY && (r.headers["Accept-Profile"] ?? r.headers["Content-Profile"]) === "public"))
      .toBe(true);
    expect([g.detail.control, g.detail.tables["public.tenant_members"]!.authenticated.select]).toEqual([
      { anon: "406 PGRST106: token accepted", authenticated: "406 PGRST106: token accepted" }, "406 PGRST106: refused",
    ]);
    const pub = await run(withRpcs((r) => r.method === "POST"
      ? { status: 403, body: { code: "42501", message: "rls" } } : { status: 200, body: [] }));
    expect([pub.ok, pub.detail.control, pub.detail.actionRpc]).toEqual([true,
      { anon: "404 PGRST202: token accepted", authenticated: "404 PGRST202: token accepted" },
      { anon: "401 42501: refused", authenticated: "403 42501: refused" }]);
    const leak = await run(withRpcs((r) => isUser(r) && r.method === "GET" && tableOf(r) === "tenant_members"
      ? { status: 200, body: [{ tenant_id: ctx.tenantA, email: "owner@example.com" }] } : nf()));
    expect([leak.ok, leak.detail.failures]).toEqual([false, ["authenticated select public.tenant_members (200 1 rows: rows returned)"]]);
    const ins = await run(withRpcs((r) => r.method === "POST" && tableOf(r) === "crm_contacts" && !isUser(r)
      ? { status: 201, body: [{}] } : { status: 401, body: { code: "42501" } }));
    expect([ins.ok, ins.detail.failures]).toEqual([false, ["anon insert public.crm_contacts (201 1 rows: write accepted)"]]);
    const out = await run(() => ({ status: 502, html: true }));
    expect([out.ok, out.detail.failures.length]).toEqual([false, 4 + tables * 8]);
    const thr = await runDataApiProbes({ ...ctx, userToken: USER_TOKEN, generateId: randomUUID,
      tables: [{ schema: "public", name: "tenants" }], fetch: (async () => { throw new TypeError("fetch failed"); }) as typeof fetch });
    expect([thr.ok, thr.detail.failures.includes("anon select public.tenants (0 -: unexpected reply)")]).toEqual([false, true]);
    expect([(await run(withRpcs(nf), { missingFromCatalog: ["public.tenant_members"] })).ok, (await run(withRpcs(nf), { tables: [] })).ok])
      .toEqual([false, false]);
    const exp = await run((r) => (isUser(r) ? { status: 401, body: { code: "PGRST301", message: "JWT expired" } } : withRpcs(nf)(r)));
    expect([exp.ok, exp.detail.control.authenticated, exp.detail.failures[0],
      exp.detail.failures.includes("authenticated select public.tenant_members (401 PGRST301: credentials rejected)"),
      exp.detail.failures.filter((f) => f.startsWith("anon"))]).toEqual([false, "401 PGRST301: credentials rejected",
      "authenticated control: the Data API did not accept the token (401 PGRST301: credentials rejected)", true, []]);
    const ctrl = await run((r) => (isControl(r) && !isUser(r) ? { status: 200, body: [] } : withRpcs(nf)(r)));
    expect([ctrl.ok, ctrl.detail.failures]).toEqual([false,
      ["anon control: the Data API did not accept the token (200 0 rows: unexpected reply)"]]);
    const rpc = await run((r) => (tableOf(r) === "record_action_and_event" && isUser(r)
      ? { status: 200, body: { id: "x" } } : withRpcs(nf)(r)));
    expect([rpc.ok, rpc.detail.failures]).toEqual([false, ["authenticated rpc public.record_action_and_event (200 -: write accepted)"]]);
    const calls = rpc.seen.filter((r) => tableOf(r) === "record_action_and_event");
    expect([calls.length, calls.map(isUser).sort(), rpc.seen.filter(isControl).every((r) => r.headers["Content-Profile"] === "public")])
      .toEqual([2, [false, true], true]);
    for (const c of calls) {
      expect([c.method, c.headers.apikey, c.headers["Content-Profile"], c.headers["Accept-Profile"]])
        .toEqual(["POST", ANON_KEY, "public", "public"]);
      expect(Object.keys(c.body as object).sort()).toEqual(["p_actor", "p_approval", "p_created_at", "p_event_id", "p_event_payload",
        "p_event_type", "p_id", "p_key", "p_payload", "p_result", "p_target", "p_tenant", "p_type"]);
      expect(c.body).toMatchObject({ p_tenant: ctx.tenantA, p_target: { tenantId: ctx.tenantA }, p_approval: { tenantId: ctx.tenantA } });
    }
  });
});
