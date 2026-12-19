// Connections C-4: rate_limit_receipt_refund migration is idempotent and lock-safe.
import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { MIGRATIONS_DIR, useDb } from "./helpers.js";

const file = new URL("20261108900000_rate_limit_receipt_refund.sql", MIGRATIONS_DIR);
const t = useDb();

it("can be applied again over an applied database and changes nothing", async () => {
  const sql = await readFile(file, "utf8");
  const shape = async () => (await t.db.pool.query<{ shape: string }>(
    "SELECT string_agg(x, '|' ORDER BY x) AS shape FROM ("
    + " SELECT 'fn:' || p.oid::regprocedure::text || ':' || pg_get_userbyid(p.proowner) || ':' || p.prosecdef::text AS x"
    + "   FROM pg_proc p WHERE p.proname IN ('rate_limit_receipt_take','rate_limit_refund') AND p.pronamespace='public'::regnamespace"
    + " UNION ALL SELECT 'policy:' || policyname FROM pg_policies WHERE tablename='rate_limit_receipts'"
    + " UNION ALL SELECT 'index:' || indexname FROM pg_indexes WHERE tablename='rate_limit_receipts'"
    + " UNION ALL SELECT 'rls:' || relrowsecurity::text || relforcerowsecurity::text FROM pg_class"
    + "   WHERE oid='public.rate_limit_receipts'::regclass) t")).rows[0]!.shape;
  const before = await shape();
  expect(before).toContain("fn:rate_limit_receipt_take(");
  expect(before).toContain("fn:rate_limit_refund(");
  await t.db.pool.query(`BEGIN; SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '15s'; ${sql}; COMMIT;`);
  expect(await shape()).toBe(before);
});

it("creates no object an existing caller already holds a lock on: only new objects, plus the two functions' grants", async () => {
  const sql = await readFile(file, "utf8");
  expect(sql).not.toMatch(/ALTER TABLE (?!public\.rate_limit_receipts)/);
  expect(sql).not.toMatch(/(CREATE OR REPLACE|DROP) FUNCTION public\.rate_limit_take/);
  expect(sql).not.toMatch(/\bLOCK TABLE\b/i);
});
