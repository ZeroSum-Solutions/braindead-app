import { getTableConfig, isPgEnum, PgDialect, PgTable } from "drizzle-orm/pg-core";
import { is, SQL } from "drizzle-orm";
import { randomBytes } from "node:crypto";
import type { Pool } from "pg";
import * as schema from "../src/schema/index.js";

export const EXCLUSION_CONSTRAINTS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  bookings: { bookings_resource_occupied_excl: "EXCLUDE USING gist (tenant_id WITH =, resource_id WITH =,"
    + " tstzrange(occupied_starts_at, occupied_ends_at, '[)'::text) WITH &&) WHERE ((status = 'confirmed'::text))" },
};
export const UNMIRRORED_PARENT_FKS: Readonly<Record<string, Readonly<Record<string, { parent: string; columns: string }>>>> = {
  bookings: { bookings_intake_item_fk: { parent: "intake_items",
    columns: "(tenant_id, intake_item_id) REFERENCES intake_items(tenant_id, id)" } },
  booking_external_blocks: { booking_external_blocks_connection_fk: { parent: "calendar_connections",
    columns: "(tenant_id, connection_id) REFERENCES calendar_connections(tenant_id, id)" } },
};

const q = (n: string) => `"${n.replaceAll('"', '""')}"`, cols = (cs: { name: string }[]) => cs.map((c) => q(c.name)).join(", ");
export const mirroredTables = (Object.values(schema) as unknown[]).filter((v): v is PgTable => is(v, PgTable));
const enums = (Object.values(schema) as unknown[]).filter(isPgEnum), dialect = new PgDialect();
const render = (v: SQL) => dialect.sqlToQuery(v).sql;
export const normaliseIndexDef = (def: string) => def
  .replace(/^CREATE (UNIQUE )?INDEX \S+ ON \S+ /, "$1ON ").split(/('(?:[^']|'')*')/)
  .map((part, i) => (i % 2 === 1 ? part : part.replace(/\b(?:public|zs_drift\w*)\./g, ""))).join("");
const renderDefault = (v: unknown) => is(v, SQL) ? render(v)
  : typeof v === "string" ? `'${v.replaceAll("'", "''")}'`
  : typeof v === "number" || typeof v === "boolean" ? String(v) : `'${JSON.stringify(v).replaceAll("'", "''")}'`;
const by = <T>(arr: T[], k: (x: T) => string) => new Map(arr.map((x) => [k(x), x] as const));
interface CRow { conname: string; def: string; convalidated: boolean }
interface PRow { policyname: string; permissive: string; roles: string[]; cmd: string; qual: string | null; with_check: string | null }
interface IRow { indexname: string; def: string }
interface ColRow { name: string; type: string; notnull: boolean; identity: string; generated: string; def: string | null }

export async function collectDrift(db: Pool): Promise<string[]> {
  const problems: string[] = [], SCRATCH = `zs_drift_${randomBytes(4).toString("hex")}`;
  const qry = async <T extends object>(sql: string, p?: unknown[]) => (await db.query<T>(sql, p)).rows;
  const cOf = async (s: string, t: string, types: string[]) => by(await qry<CRow>(
    "SELECT conname, convalidated, pg_get_constraintdef(oid) AS def FROM pg_constraint"
    + " WHERE conrelid=$1::regclass AND contype=ANY($2::\"char\"[])", [`${s}.${q(t)}`, types]), (r) => r.conname);
  const diff = <M, R>(
    t: string, mine: Map<string, M>, real: Map<string, R>, what: string,
    onBoth: (n: string, m: M, r: R) => void, allow = (_n: string) => false, extra = (_r: R) => "",
  ) => {
    for (const [n, m] of mine) {
      const r = real.get(n);
      if (!r) problems.push(`${t}: ${what} ${n} is in Drizzle, not in the database`);
      else onBoth(n, m, r);
    }
    for (const [n, r] of real)
      if (!mine.has(n) && !allow(n)) problems.push(`${t}: ${what} ${n} is in the database, not in Drizzle${extra(r)}`);
  };
  const cmp = (t: string, mine: Map<string, CRow>, real: Map<string, CRow>, what: string, allow = (_n: string) => false) =>
    diff(t, mine, real, what, (n, m, r) => {
      if (r.def !== m.def || r.convalidated !== m.convalidated)
        problems.push(`${t}: ${what} ${n}:\n  Drizzle  ${m.def}\n  database ${r.def}${r.convalidated ? "" : " (not validated)"}`);
    }, allow);
  try {
    await db.query(`CREATE SCHEMA ${SCRATCH}`);
    for (const en of enums) {
      const got = (await qry<{ label: string }>(
        "SELECT enumlabel AS label FROM pg_enum WHERE enumtypid=to_regtype($1) ORDER BY enumsortorder",
        [`public.${q(en.enumName)}`])).map((r) => r.label);
      if (got.join() !== en.enumValues.join()) problems.push(`enum ${en.enumName}: Drizzle {${en.enumValues}}, database {${got}}`);
    }
    for (const table of mirroredTables) {
      const cfg = getTableConfig(table), t = cfg.name, at = (m: string) => `${t}: ${m}`;
      const real = `public.${q(t)}`, scratch = `${SCRATCH}.${q(t)}`;
      await db.query(`CREATE TABLE ${scratch} (LIKE ${real} INCLUDING GENERATED)`);
      const dbCols = by(await qry<ColRow>(
        "SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS notnull, a.attidentity AS identity,"
        + " a.attgenerated AS generated, pg_get_expr(d.adbin, d.adrelid) AS def FROM pg_attribute a LEFT JOIN pg_attrdef d ON"
        + " d.adrelid=a.attrelid AND d.adnum=a.attnum WHERE a.attrelid=$1::regclass AND a.attnum>0 AND NOT a.attisdropped"
        + " ORDER BY a.attnum", [real]), (r) => r.name);
      const dCols = by(cfg.columns, (c) => c.name);
      const chk = (lbl: string, d: unknown, r: unknown) => { if (d !== r) problems.push(at(`${lbl}: Drizzle ${d}, database ${r}`)); };
      diff(t, dCols, dbCols, "column", () => undefined);
      for (const [n, c] of dCols) {
        const r = dbCols.get(n); if (!r) continue;
        const nn = c.notNull || c.primary, id = c.generatedIdentity?.type === "always" ? "a"
          : c.generatedIdentity?.type === "byDefault" ? "d" : "";
        chk(`column ${n} type`, c.getSQLType(), r.type); chk(`column ${n} not null`, nn, r.notnull);
        chk(`column ${n} identity`, id, r.identity); chk(`column ${n} generated`, c.generated !== undefined, r.generated !== "");
        let def: string | null = null;
        if (c.hasDefault && c.default !== undefined) {
          await db.query(`ALTER TABLE ${scratch} ALTER COLUMN ${q(n)} SET DEFAULT ${renderDefault(c.default)}`);
          def = (await qry<{ def: string }>("SELECT pg_get_expr(adbin, adrelid) AS def FROM pg_attrdef WHERE adrelid=$1::regclass"
            + " AND adnum=(SELECT attnum FROM pg_attribute WHERE attrelid=$1::regclass AND attname=$2)", [scratch, n]))[0]!.def;
        }
        if (r.identity === "") chk(`column ${n} default`, def, r.def);
      }
      if ([...dbCols.keys()].join() !== [...dCols.keys()].join())
        problems.push(at(`column order: Drizzle ${[...dCols.keys()]}, database ${[...dbCols.keys()]}`));

      const fl = (await qry<{ rls: boolean; f: boolean }>(
        "SELECT relrowsecurity AS rls, relforcerowsecurity AS f FROM pg_class WHERE oid=$1::regclass", [real]))[0]!;
      if (fl.rls !== cfg.enableRLS) problems.push(at(`RLS enabled: Drizzle ${cfg.enableRLS}, database ${fl.rls}`));
      if (cfg.enableRLS && !fl.f) problems.push(at("FORCE ROW LEVEL SECURITY is off in the database"));
      const pOf = async (s: string) => by(await qry<PRow>("SELECT policyname, permissive, roles::text[] AS roles, cmd, qual, with_check"
        + " FROM pg_policies WHERE schemaname=$1 AND tablename=$2", [s, t]), (r) => r.policyname);
      for (const p of cfg.policies) {
        const to = p.to as unknown;
        const roles = (Array.isArray(to) ? to : to ? [to] : ["public"]).map((r: string | { name: string }) =>
          typeof r === "string" ? r : r.name);
        await db.query(`CREATE POLICY ${q(p.name)} ON ${scratch} AS ${(p.as ?? "permissive").toUpperCase()}`
          + ` FOR ${(p.for ?? "all").toUpperCase()} TO ${roles.map(q).join(", ")}`
          + `${p.using ? ` USING (${render(p.using)})` : ""}${p.withCheck ? ` WITH CHECK (${render(p.withCheck)})` : ""}`);
      }
      diff(t, await pOf(SCRATCH), await pOf("public"), "policy", (n, m, o) => {
        for (const k of ["permissive", "cmd", "qual", "with_check"] as const)
          if (m[k] !== o[k]) problems.push(at(`policy ${n} ${k}:\n  Drizzle  ${m[k]}\n  database ${o[k]}`));
        if ([...m.roles].sort().join() !== [...o.roles].sort().join())
          problems.push(at(`policy ${n} roles: Drizzle {${m.roles}}, database {${o.roles}}`));
      });

      const pk = cfg.primaryKeys[0]?.columns ?? cfg.columns.filter((c) => c.primary);
      if (pk.length) await db.query(`ALTER TABLE ${scratch} ADD PRIMARY KEY (${cols(pk)})`);
      for (const u of cfg.uniqueConstraints) {
        const un = u.name ?? u.getName() ?? `${t}_${u.columns.map((c) => c.name).join("_")}_key`;
        await db.query(`ALTER TABLE ${scratch} ADD CONSTRAINT ${q(un)}`
          + ` UNIQUE ${u.nullsNotDistinct ? "NULLS NOT DISTINCT " : ""}(${cols(u.columns)})`);
      }
      for (const c of cfg.checks) await db.query(`ALTER TABLE ${scratch} ADD CONSTRAINT ${q(c.name)} CHECK (${render(c.value)})`);
      cmp(t, await cOf(SCRATCH, t, ["p", "u", "c"]), await cOf("public", t, ["p", "u", "c"]), "constraint");
      for (const fk of cfg.foreignKeys) {
        const ref = fk.reference(), parent = getTableConfig(ref.foreignTable).name;
        await db.query(`ALTER TABLE ${scratch} ADD CONSTRAINT ${q(fk.getName())} FOREIGN KEY (${cols(ref.columns)})`
          + ` REFERENCES public.${q(parent)} (${cols(ref.foreignColumns)})`
          + `${fk.onDelete ? ` ON DELETE ${fk.onDelete}` : ""}${fk.onUpdate ? ` ON UPDATE ${fk.onUpdate}` : ""}`);
      }
      const realFks = await cOf("public", t, ["f"]);
      cmp(t, await cOf(SCRATCH, t, ["f"]), realFks, "foreign key", (n) => {
        const k = UNMIRRORED_PARENT_FKS[t]?.[n]; if (!k) return false;
        const r = realFks.get(n)!;
        if (!r.def.includes(k.columns) || !r.convalidated || /DEFERRABLE|MATCH FULL/.test(r.def))
          problems.push(at(`foreign key ${n} to unmirrored ${k.parent} changed: ${r.def}`));
        return true;
      });
      for (const [n, k] of Object.entries(UNMIRRORED_PARENT_FKS[t] ?? {}))
        if (!realFks.has(n)) problems.push(at(`foreign key ${n} to unmirrored ${k.parent} is missing from the database`));
      const excl = await cOf("public", t, ["x"]), wantExcl = EXCLUSION_CONSTRAINTS[t] ?? {};
      for (const [n, def] of Object.entries(wantExcl)) {
        const r = excl.get(n);
        if (!r) problems.push(at(`EXCLUDE constraint ${n} is missing from the database`));
        else if (r.def !== def) problems.push(at(`EXCLUDE constraint ${n}:\n  expected ${def}\n  database ${r.def}`));
      }
      for (const n of excl.keys())
        if (!(n in wantExcl)) problems.push(at(`EXCLUDE constraint ${n} is in the database, not in EXCLUSION_CONSTRAINTS`));

      const iOf = async (s: string) => by(await qry<IRow>(
        "SELECT ic.relname AS indexname, pg_get_indexdef(x.indexrelid) AS def FROM pg_index x"
        + " JOIN pg_class ic ON ic.oid=x.indexrelid JOIN pg_class tc ON tc.oid=x.indrelid JOIN pg_namespace n ON n.oid=tc.relnamespace"
        + " WHERE n.nspname=$1 AND tc.relname=$2 AND NOT EXISTS (SELECT 1 FROM pg_constraint c"
        + " WHERE c.conindid=x.indexrelid AND c.conrelid=x.indrelid AND c.contype IN ('p','u','x'))", [s, t]), (r) => r.indexname);
      for (const idx of cfg.indexes) {
        const { columns, unique, where, method, with: wo } = idx.config, name = idx.config.name!;
        const parts = columns.map((c) => {
          if (!("indexConfig" in (c as object))) return `(${render(c as SQL)})`;
          const ic = c as unknown as { name: string; indexConfig: { order?: string; nulls?: string; opClass?: string } };
          const d = ic.indexConfig.order === "desc", nl = ic.indexConfig.nulls;
          const nulls = nl && (method ?? "btree") === "btree" && nl !== (d ? "first" : "last") ? ` NULLS ${nl.toUpperCase()}` : "";
          return `${q(ic.name)}${ic.indexConfig.opClass ? ` ${ic.indexConfig.opClass}` : ""}${d ? " DESC" : ""}${nulls}`;
        });
        const w = wo && Object.keys(wo).length ? ` WITH (${Object.entries(wo).map(([k, v]) => `${k} = ${v}`).join(", ")})` : "";
        await db.query(`CREATE ${unique ? "UNIQUE " : ""}INDEX ${q(name)} ON ${scratch} USING ${method ?? "btree"}`
          + ` (${parts.join(", ")})${w}${where ? ` WHERE ${render(where)}` : ""}`);
      }
      const realI = await iOf("public");
      diff(t, await iOf(SCRATCH), realI, "index", (n, m, o) => {
        if (normaliseIndexDef(m.def) !== normaliseIndexDef(o.def))
          problems.push(at(`index ${n}:\n  Drizzle  ${normaliseIndexDef(m.def)}\n  database ${normaliseIndexDef(o.def)}`));
      }, undefined, (r) => `: ${normaliseIndexDef(r.def)}`);
      const allI = await qry<{ name: string; valid: boolean }>(
        "SELECT ic.relname AS name, x.indisvalid AND x.indisready AS valid FROM pg_index x"
        + " JOIN pg_class ic ON ic.oid=x.indexrelid WHERE x.indrelid=$1::regclass", [real]);
      for (const r of allI) if (!r.valid) problems.push(at(`index ${r.name} is not valid and ready`));
      const fkCols = cfg.foreignKeys.flatMap((fk) => fk.reference().columns.map((c) => c.name));
      const leads = [pk.map((c) => c.name), ...cfg.uniqueConstraints.map((u) => u.columns.map((c) => c.name)),
        ...cfg.indexes.filter((i) => !i.config.where || fkCols.some((col) =>
          new RegExp(`^"?${t}"?\\."?${col}"? IS NOT NULL$`).test(render(i.config.where!))))
          .map((i) => i.config.columns.map((c) => ("name" in c ? (c as { name: string }).name : "(expression)")))];
      for (const fc of cfg.foreignKeys.map((fk) => fk.reference().columns.map((c) => c.name)))
        if (!leads.some((l) => fc.every((col, n) => l[n] === col)))
          problems.push(at(`Drizzle foreign key (${fc}) has no index that leads with it`));
    }
  } finally { await db.query(`DROP SCHEMA IF EXISTS ${SCRATCH} CASCADE`); }
  return problems;
}
