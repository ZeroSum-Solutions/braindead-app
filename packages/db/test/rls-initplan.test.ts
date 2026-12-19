import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { listMigrations, MIGRATIONS_DIR, useDb } from "./helpers.js";

/** Supabase advisor lints cleared by 20261108300000_rls_initplan_fk_indexes.sql & 20261108600000_fk_full_indexes.sql. */
const t = useDb();
const COLS_SQL = "(SELECT array_agg(a.attname::text ORDER BY k.ord) FROM unnest(c.conkey) WITH ORDINALITY k(attnum,ord)"
  + " JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=k.attnum)";
const FULL_FK_INDEXES: readonly [string, string, readonly string[], string, string?][] = [
  ["agent_followups", "agent_followups_tenant_id_contact_id_idx", ["tenant_id", "contact_id"], "crm_contacts"],
  ["agent_followups", "agent_followups_tenant_id_intake_item_id_idx", ["tenant_id", "intake_item_id"], "intake_items", "created_at"],
  ["calendar_connections", "calendar_connections_tenant_id_resource_id_idx", ["tenant_id", "resource_id"], "booking_resources"],
  ["wallet_ledger", "wallet_ledger_tenant_id_reservation_id_idx", ["tenant_id", "reservation_id"], "wallet_reservations"],
];

it("wraps policy settings in scalar subselects, indexes every FK, and pins the four full FK indexes", async () => {
  const pol = (await t.db.pool.query<{ tablename: string; policyname: string; qual: string | null; with_check: string | null }>(
    "SELECT tablename, policyname, qual, with_check FROM pg_policies WHERE schemaname='public' ORDER BY 1,2")).rows;
  expect(pol.length).toBeGreaterThan(80);
  const wrapped = /\(\s*SELECT\s+(?:current_setting|auth\.[a-z_]+)\(/gi, call = /(?:current_setting|auth\.[a-z_]+)\(/i;
  expect(pol.flatMap((r) => [r.qual, r.with_check].filter((x): x is string => x !== null && call.test(x.replace(wrapped, "(")))
    .map(() => `${r.tablename}.${r.policyname}`))).toEqual([]);
  expect(pol.find((r) => r.tablename === "actions" && r.policyname === "tenant_scope")?.qual)
    .toMatch(/SELECT current_setting\('app\.tenant_id'::text, true\)/);
  expect((await t.db.pool.query("SELECT c.conrelid::regclass::text AS rel, c.conname FROM pg_constraint c"
    + " WHERE c.contype='f' AND c.connamespace='public'::regnamespace AND NOT EXISTS (SELECT 1 FROM pg_index i"
    + " WHERE i.indrelid=c.conrelid AND i.indisvalid AND i.indnkeyatts>=cardinality(c.conkey)"
    + " AND (i.indkey::int2[])[0:cardinality(c.conkey)-1] @> c.conkey"
    + " AND c.conkey @> (i.indkey::int2[])[0:cardinality(c.conkey)-1]) ORDER BY 1,2")).rows).toEqual([]);
  const partial = (await t.db.pool.query<{ rel: string; conname: string; cols: string[]; preds: (string | null)[] | null }>(
    `SELECT c.conrelid::regclass::text AS rel, c.conname, ${COLS_SQL} AS cols,`
    + " (SELECT array_agg(pg_get_expr(i.indpred,i.indrelid) ORDER BY i.indexrelid) FROM pg_index i"
    + "  WHERE i.indrelid=c.conrelid AND i.indisvalid AND i.indpred IS NOT NULL AND i.indnkeyatts>=cardinality(c.conkey)"
    + "  AND (i.indkey::int2[])[0:cardinality(c.conkey)-1]=c.conkey) AS preds FROM pg_constraint c"
    + " WHERE c.contype='f' AND c.connamespace='public'::regnamespace AND NOT EXISTS (SELECT 1 FROM pg_index i"
    + " WHERE i.indrelid=c.conrelid AND i.indisvalid AND i.indpred IS NULL AND i.indnkeyatts>=cardinality(c.conkey)"
    + " AND (i.indkey::int2[])[0:cardinality(c.conkey)-1]=c.conkey) ORDER BY 1,2")).rows;
  expect(partial.filter((r) => !(r.preds ?? []).some(
    (p) => p !== null && new RegExp(`^\\(?(${r.cols.join("|")}) IS NOT NULL\\)?$`).test(p)))
    .map((r) => `${r.rel}.${r.conname} (${r.cols.join(",")}): partial predicates ${JSON.stringify(r.preds)}`)).toEqual([]);
  for (const [tb, name, cols, parent, extra] of FULL_FK_INDEXES) {
    const def = `CREATE INDEX ${name} ON public.${tb} USING btree (${(extra ? [...cols, extra] : cols).join(", ")})`;
    expect((await t.db.pool.query("SELECT x.indexdef, i.indisvalid, pg_get_expr(i.indpred,i.indrelid) AS indpred"
      + " FROM pg_indexes x JOIN pg_class ic ON ic.relname=x.indexname AND ic.relnamespace='public'::regnamespace"
      + " JOIN pg_index i ON i.indexrelid=ic.oid WHERE x.schemaname='public' AND x.tablename=$1 AND x.indexname=$2",
    [tb, name])).rows, name).toEqual([{ indexdef: def, indisvalid: true, indpred: null }]);
    const fkRows = (await t.db.pool.query<{ cols: string[] }>(`SELECT ${COLS_SQL} AS cols FROM pg_constraint c`
      + " WHERE c.contype='f' AND c.conrelid=format('public.%I',$1::text)::regclass"
      + " AND c.confrelid=format('public.%I',$2::text)::regclass", [tb, parent])).rows;
    expect(fkRows.some((r) => cols.every((c, n) => r.cols[n] === c)), `${tb} -> ${parent}`).toBe(true);
  }
  const kept = (await t.db.pool.query<{ indexdef: string }>(
    "SELECT indexdef FROM pg_indexes WHERE schemaname='public' AND indexname=ANY($1::text[]) ORDER BY indexname",
    [["wallet_ledger_one_capture", "agent_followups_contact_drafted", "calendar_connections_one_per_resource"]])).rows;
  expect(kept.map((r) => r.indexdef.replace(/^CREATE (UNIQUE )?INDEX \S+ ON public\.\S+ USING btree /, "$1 "))).toEqual([
    " (tenant_id, contact_id, created_at) WHERE (outcome = 'drafted'::text)",
    "UNIQUE  (tenant_id, resource_id) WHERE (status = ANY (ARRAY['active'::calendar_connection_status,"
    + " 'reauthorize'::calendar_connection_status]))",
    "UNIQUE  (tenant_id, reservation_id) WHERE (kind = 'capture'::text)",
  ]);
  for (const file of await listMigrations((n) => n !== "20261108600000_fk_full_indexes.sql")) {
    const text = readFileSync(new URL(file, MIGRATIONS_DIR), "utf8");
    for (const [, name] of FULL_FK_INDEXES) expect(text.includes(name), `${file} uses ${name}`).toBe(false);
  }
});
