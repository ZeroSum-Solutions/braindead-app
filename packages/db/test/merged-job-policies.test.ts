import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { expect, it } from "vitest";
import { createTwoTenantFixture, withTestDatabase } from "../src/testing.js";
import { MIGRATIONS_DIR, withClient } from "./helpers.js";

const { Client } = pg;
const TENANT = "tenant_id = nullif((select current_setting('app.tenant_id', true)), '')::uuid";
const PLATFORM = "(select current_setting('app.platform', true)) = 'on'";
const OLD = (tb: string) => `DROP POLICY tenant_or_platform_read ON public.${tb}; DROP POLICY tenant_or_platform_update ON public.${tb};
  DROP POLICY tenant_scope_insert ON public.${tb}; DROP POLICY tenant_scope_delete ON public.${tb};
  CREATE POLICY tenant_scope ON public.${tb} FOR ALL TO authenticated USING (${TENANT}) WITH CHECK (${TENANT});
  CREATE POLICY platform_claim_read ON public.${tb} FOR SELECT TO authenticated USING (${PLATFORM});
  CREATE POLICY platform_claim_lease ON public.${tb} FOR UPDATE TO authenticated USING (${PLATFORM}) WITH CHECK (${PLATFORM});`;
const MIG = readFileSync(new URL("20261108800000_merge_permissive_job_policies.sql", MIGRATIONS_DIR), "utf8");
const AT = "2026-11-08T08:00:00.000Z";
const TABLES = {
  transcription_jobs: { insert: "INSERT INTO transcription_jobs (tenant_id,id,source_kind,declared_bytes,next_attempt_at,"
    + "created_at,updated_at) VALUES ($1,$2,'media_upload',10,$3,$3,$3)", touch: "updated_at=updated_at" },
  document_intake_jobs: { insert: "INSERT INTO document_intake_jobs (tenant_id,id,filename,file_sha256,byte_length,status,"
    + `created_by,created_at) VALUES ($1,$2,'list.pdf','${"c".repeat(64)}',100,'queued','${randomUUID()}',$3)`,
  touch: "filename=filename" },
} as const;
type Tb = keyof typeof TABLES;
const NAMES = Object.keys(TABLES) as Tb[];

it("merged job policies grant exactly what the three old policies granted", () =>
  withTestDatabase(async (db) => {
    const { a, b } = await createTwoTenantFixture(db);
    const ids = { transcription_jobs: { a: randomUUID(), b: randomUUID() }, document_intake_jobs: { a: randomUUID(), b: randomUUID() } };
    for (const tb of NAMES) for (const [t, id] of [[a.tenantId, ids[tb].a], [b.tenantId, ids[tb].b]] as const)
      await db.pool.query(TABLES[tb].insert, [t, id, AT]);
    const label = (id: string) => Object.values(ids).flatMap((r) => [[r.a, "A"], [r.b, "B"]]).find(([x]) => x === id)?.[1] ?? "new";
    type S = { role: string; tenant?: string; platform?: string };
    const auth = (tenant?: string, platform?: string): S => ({ role: "authenticated",
      ...(tenant !== undefined ? { tenant } : {}), ...(platform !== undefined ? { platform } : {}) });
    const sessions: Record<string, S> = {
      tenantA: auth(a.tenantId, ""), tenantB: auth(b.tenantId, ""), none: auth("", ""), unset: auth(),
      tenantAPlatformUnset: auth(a.tenantId), malformedTenant: auth("not-a-uuid", ""), platform: auth("", "on"),
      platformUnsetTenant: auth(undefined, "on"), platformUpperCase: auth("", "ON"), platformTrue: auth("", "true"),
      tenantAndPlatform: auth(a.tenantId, "on"), dispatcherTenantA: { role: "zs_dispatcher", tenant: a.tenantId, platform: "on" },
      serviceRole: { role: "service_role", tenant: a.tenantId, platform: "on" },
    };
    const probe = async (s: S, sql: string, p: unknown[] = [], mode: "rows" | "count" = "rows") => {
      const run = async (c: pg.ClientBase) => {
        try {
          await c.query("BEGIN"); await c.query("SELECT set_config('role',$1,true)", [s.role]);
          for (const [k, v] of [["app.tenant_id", s.tenant], ["app.platform", s.platform]] as const)
            if (v !== undefined) await c.query(`SELECT set_config('${k}',$1,true)`, [v]);
          const res = await c.query<{ id: string }>(sql, p);
          return mode === "count" ? `count ${res.rowCount}` : res.rows.map((r) => label(r.id)).sort().join(",") || "none";
        } catch (e) { return `error ${(e as { code?: string }).code}`; }
        finally { await c.query("ROLLBACK"); }
      };
      if (s.tenant !== undefined && s.platform !== undefined) return withClient(db.pool, run);
      const c = new Client(db.pool.options); await c.connect();
      try { return await run(c); } finally { await c.end(); }
    };
    const matrix = async () => {
      const out: Record<string, string> = {};
      for (const tb of NAMES) {
        const t = TABLES[tb], up = `${t.insert} ON CONFLICT (tenant_id, id) DO UPDATE SET created_at=$3`;
        for (const [sn, s] of Object.entries(sessions)) {
          for (const [pn, sql, p, mode] of [
            ["select", `SELECT id FROM ${tb}`, []], ["update", `UPDATE ${tb} SET ${t.touch} RETURNING id`, []],
            ["blind update", `UPDATE ${tb} SET created_at=$1`, [AT], "count"],
            ["move A to B", `UPDATE ${tb} SET tenant_id=$1 WHERE id=$2 RETURNING id`, [b.tenantId, ids[tb].a]],
            ["move B to A", `UPDATE ${tb} SET tenant_id=$1 WHERE id=$2 RETURNING id`, [a.tenantId, ids[tb].b]],
            ["blind move to B", `UPDATE ${tb} SET tenant_id=$1`, [b.tenantId], "count"],
            ["insert A", `${t.insert} RETURNING id`, [a.tenantId, randomUUID(), AT]],
            ["insert B", `${t.insert} RETURNING id`, [b.tenantId, randomUUID(), AT]],
            ["blind insert A", t.insert, [a.tenantId, randomUUID(), AT], "count"],
            ["upsert A", `${up} RETURNING id`, [a.tenantId, ids[tb].a, AT]],
            ["blind upsert B", up, [b.tenantId, ids[tb].b, AT], "count"],
            ["delete", `DELETE FROM ${tb} RETURNING id`, []], ["blind delete", `DELETE FROM ${tb}`, [], "count"],
          ] as [string, string, unknown[], ("rows" | "count")?][]) out[`${tb} ${sn} ${pn}`] = await probe(s, sql, p, mode);
        }
      }
      return out;
    };
    const merged = await matrix();
    expect((await db.pool.query("SELECT tablename, policyname, permissive, roles::text AS roles, cmd FROM pg_policies"
      + " WHERE schemaname='public' AND tablename=ANY($1) ORDER BY 1,2", [NAMES])).rows).toEqual([...NAMES].sort().flatMap((tb) => [
      ["tenant_or_platform_read", "SELECT"], ["tenant_or_platform_update", "UPDATE"],
      ["tenant_scope_delete", "DELETE"], ["tenant_scope_insert", "INSERT"],
    ].map(([policyname, cmd]) => ({ tablename: tb, policyname, permissive: "PERMISSIVE", roles: "{authenticated}", cmd }))));
    for (const tb of NAMES) await db.pool.query(OLD(tb));
    expect(await matrix()).toEqual(merged);
    for (const tb of NAMES) await db.pool.query(`GRANT ALL ON public.${tb} TO authenticated, zs_dispatcher, service_role`);
    const oldOnly = await matrix(); await db.pool.query(MIG); const mergedOnly = await matrix();
    expect(mergedOnly).toEqual(oldOnly);
    const want: Record<string, string> = {
      "tenantA select": "A", "tenantA update": "A", "tenantA delete": "A", "tenantA move A to B": "error 42501",
      "tenantA move B to A": "none", "tenantA insert B": "error 42501", "none select": "none", "none insert A": "error 42501",
      "platform select": "A,B", "platform update": "A,B", "platform move A to B": "A", "platform insert A": "error 42501",
      "platform delete": "none", "tenantAndPlatform delete": "A", "tenantAndPlatform insert A": "new",
      "tenantA blind update": "count 1", "platform blind update": "count 2", "none blind update": "count 0",
      "tenantA blind move to B": "error 42501", "platform blind move to B": "count 2", "tenantA upsert A": "A",
      "tenantA blind upsert B": "error 42501", "platform blind delete": "count 0", "tenantA blind delete": "count 1",
      "unset select": "none", "tenantAPlatformUnset select": "A", "platformUnsetTenant select": "A,B",
      "malformedTenant select": "error 22P02", "platformUpperCase select": "none", "platformTrue update": "none",
      "dispatcherTenantA select": "none",
    };
    for (const tb of NAMES) for (const [k, v] of Object.entries(want)) expect(mergedOnly[`${tb} ${k}`], `${tb} ${k}`).toBe(v);
  }));
