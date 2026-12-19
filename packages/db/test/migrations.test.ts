import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { CURRENCY_CODES } from "@zs/contracts";
import type { Pool } from "pg";
import { expect, it } from "vitest";
import { migrate } from "../src/migrate.js";
import { withTestDatabase } from "../src/testing.js";
import {
  expectedOwner, listMigrations, MIGRATIONS_DIR, seedContact, seedPipeline, seedResource, seedTenant, withStagedDb,
} from "./helpers.js";

const CHAIN_MS = 180_000;
const shipped: Record<string, string> = {
  "20261017150322_shared_actions.sql": "365f66a76d36be9b93b77a5fee56cc059709d9092ecbc399f26439cb9bac576b",
  "20261017155900_dispatcher_owner_role.sql": "65962246bd4270269b28441cbb414f4e53c6c2bd8030538fd212b8e3fd8faf55",
  "20261017160000_dispatcher_boundary.sql": "e41a17d1a0d0af604d92d4f983e25e38280e2c10234d25a07cd2fecba1a708ed",
  "20261017170000_booking.sql": "a58d0d558bb560fbccc61a15726ad628132caefa77781a1414b9e142cd62d093",
  "20261017170100_crm.sql": "4b90ad716bce286e447d56c84edbb11b2d33dbbc8ff1b69c494219086e583ec9",
  "20261018090000_function_hardening.sql": "104a8c4f9dd25a76eadd4500e92f524535967d153a6b4863ff623e7a6466dca2",
  "20261018120000_booking_multi_resource.sql": "715a1a92788f566562c6cff962583a3ca7de2bce8f2d4789c483699641a6ba14",
  "20261018180000_read_indexes.sql": "ed61fd5d247f4389bf03b33c401718bdda5bd7624d311ba7b2b9032c75f8134e",
  "20261018200000_public_intake.sql": "85d553cabf471202999f1872a853d15c59e84fe213186dc07d71a506fd30ab97",
  "20261019090000_members_and_sessions.sql": "ea534900166381f1665ab4cf173882bc0f94e5c5ef0c0f7449acb0f12f08ad30",
  "20261020100000_approvals.sql": "6cc3330683f223a71ace1235d550edfe5142b71b7f2ece4533e0d4c8f4939e87",
  "20261020100100_source_records.sql": "8aa230cd0371b4841c73cef4937b2a79cc57797a2dae870a08bd8625af276b27",
  "20261020200000_inbox_home.sql": "58201a2358a7da916f36d547f170551536bada26c7be55c4751a1572f266b1fa",
  "20261020300000_wallet_and_delivery.sql": "6604e6ffea01774b25b497c0a01e02d4e04e6183cc98dc12dd52bc6feb4d4bd7",
  "20261020400000_public_rate_limits.sql": "a67ceae100ca08b7346c4668300e9a3fdcf89a51eb98134285d60809b033e333",
  "20261020700000_site_releases.sql": "74d642bd382324eb07556c4e7c238be307aea7bbd7453d933f894e52fd94a51b",
  "20261020710000_site_release_numbers.sql": "7d6d864b54115011989fcd18af88038ef712abc2319189434a6ed3d591efe4ce",
  "20261020800000_followup_agent.sql": "95869333255fb52335210a2641e621a9dc9030ed5ce26d11758eb26a6eb0977a",
  "20261020640000_activepieces.sql": "500ead2a2d04a2bab161a792598ee37dbc85af0e97e1aebaecfb9e0333559879",
  "20261020620000_twilio_sms.sql": "42e1bcc3da20188caa7441dadaa4eb3151a04fe127e7e2b13642448b0d4def0f",
  "20261020610000_stripe_topups.sql": "9b3022d4b0a94970f2288cf77604e073d66b34e4efacbb9060295b0838a34224",
  "20261020630000_google_calendar.sql": "cd60300403ddd8c63ae25c3000e452fc11b53ddc47d632f63d8dc48113451d21",
};
const beforeIntake = Object.keys(shipped).filter(
  (n) => n !== "20261018200000_public_intake.sql" && n <= "20261019090000_members_and_sessions.sql");
const without = (base: string[], ...drop: string[]) => base.filter((n) => !drop.includes(n));
const beforeMembers = without(beforeIntake, "20261019090000_members_and_sessions.sql");
const beforeReadIndexes = without(beforeMembers, "20261018180000_read_indexes.sql");
const beforeMultiResource = without(beforeReadIndexes, "20261018120000_booking_multi_resource.sql");
const beforeHardening = without(beforeMultiResource, "20261017155900_dispatcher_owner_role.sql", "20261018090000_function_hardening.sql");
const FN_RE = /\b(CREATE(?:\s+OR\s+REPLACE)?|DROP)\s+FUNCTION\s+(?:IF\s+EXISTS\s+)?/i;
const FN_MATCH = new RegExp(`${FN_RE.source}(?:"?([a-z_][a-z0-9_]*)"?\\s*\\.\\s*)?"?([a-z_][a-z0-9_]*)"?\\s*\\(`, "gi");
const functionsInMigrations = (sqls: readonly string[]) => {
  const names = new Set<string>();
  for (const sql of sqls)
    for (const [, v, sc, n] of sql.replace(/--[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "").matchAll(FN_MATCH))
      if ((sc ?? "public").toLowerCase() === "public") {
        if (v!.toUpperCase() === "DROP") names.delete(n!.toLowerCase()); else names.add(n!.toLowerCase());
      }
  return [...names].sort();
};
const checksum = async (n: string) => createHash("sha256").update(await readFile(new URL(n, MIGRATIONS_DIR), "utf8")).digest("hex");
const applied = async (p: Pool) =>
  (await p.query<{ name: string }>("SELECT name FROM zs_internal.schema_migrations ORDER BY name")).rows.map((r) => r.name);
const STATE_SQL: Record<string, string> = {
  functions: "SELECT p.oid::regprocedure::text AS fn, p.proowner::regrole::text AS owner, p.prosecdef, p.proconfig, p.proacl::text,"
    + " pg_get_functiondef(p.oid) AS body FROM pg_proc p WHERE p.pronamespace='public'::regnamespace ORDER BY 1",
  relations: "SELECT c.relname, c.relkind, c.relowner::regrole::text AS owner, c.relacl::text, c.relrowsecurity,"
    + " c.relforcerowsecurity FROM pg_class c WHERE c.relnamespace='public'::regnamespace ORDER BY 1",
  columns: "SELECT c.relname, a.attname, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull, a.attidentity, a.attgenerated,"
    + " pg_get_expr(d.adbin, d.adrelid) AS default, a.attacl::text FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid"
    + " LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum WHERE c.relnamespace='public'::regnamespace"
    + " AND a.attnum>0 AND NOT a.attisdropped ORDER BY 1,2",
  constraints: "SELECT conrelid::regclass::text AS rel, conname, pg_get_constraintdef(oid) AS def FROM pg_constraint"
    + " WHERE connamespace='public'::regnamespace ORDER BY 1,2",
  indexes: "SELECT indexname, indexdef FROM pg_indexes WHERE schemaname='public' ORDER BY 1",
  policies: "SELECT tablename, policyname, permissive, roles::text, cmd, qual, with_check FROM pg_policies"
    + " WHERE schemaname='public' ORDER BY 1,2",
  triggers: "SELECT tgrelid::regclass::text AS rel, tgname, pg_get_triggerdef(oid) AS def FROM pg_trigger"
    + " WHERE NOT tgisinternal ORDER BY 1,2",
  schemas: "SELECT nspname, nspowner::regrole::text AS owner, nspacl::text FROM pg_namespace"
    + " WHERE nspname IN ('public','zs_internal') ORDER BY 1",
};
const schemaState = async (p: Pool) =>
  Object.fromEntries(await Promise.all(Object.entries(STATE_SQL).map(async ([k, sql]) => [k, (await p.query(sql)).rows])));

it("keeps every shipped migration byte for byte", async () =>
  expect(Object.fromEntries(await Promise.all(Object.keys(shipped).map(async (n) => [n, await checksum(n)])))).toEqual(shipped));
it.each([
  ["main", Object.keys(shipped)], ["main before public intake", beforeIntake], ["main before members", beforeMembers],
  ["main before the read indexes", beforeReadIndexes], ["main before multi-resource booking", beforeMultiResource],
  ["main before the hardening follow-ups", beforeHardening],
])("upgrades a database migrated at %s to the same schema as a fresh install", async (_, baseline) => {
  for (const name of baseline) expect(await checksum(name), name).toBe(shipped[name]);
  const upgraded = await withStagedDb((n) => baseline.includes(n), async ({ db }) => {
    await migrate(db.pool); expect(await applied(db.pool)).toEqual(await listMigrations()); return schemaState(db.pool);
  });
  const fresh = await withTestDatabase((db) => schemaState(db.pool));
  const sources = await Promise.all((await listMigrations()).map((n) => readFile(new URL(n, MIGRATIONS_DIR), "utf8")));
  expect([...new Set((upgraded.functions as { fn: string }[]).map((r) => r.fn.slice(0, r.fn.indexOf("("))))].sort())
    .toEqual(functionsInMigrations(sources));
  expect(upgraded).toEqual(fresh);
}, CHAIN_MS);

it("reads functions, runs as non-superuser migrator, creates NOLOGIN roles only, and checks zones", async () => {
  expect(functionsInMigrations(["-- CREATE FUNCTION public.commented_out() RETURNS int;\n"
    + "CREATE OR REPLACE FUNCTION public.kept(a int) RETURNS int; CREATE FUNCTION \"quoted\"() RETURNS int;"
    + " CREATE FUNCTION zs_internal.hidden() RETURNS int; CREATE FUNCTION public.gone() RETURNS int;",
  "DROP FUNCTION IF EXISTS public.gone();", "CREATE FUNCTION plain () RETURNS int;"])).toEqual(["kept", "plain", "quoted"]);
  const first: Record<string, string> = {};
  for (const n of await listMigrations())
    for (const stmt of (await readFile(new URL(n, MIGRATIONS_DIR), "utf8")).match(/CREATE ROLE zs_\w+[^;]*;/g) ?? [])
      first[stmt.split(" ")[2]!] ??= stmt;
  expect(Object.keys(first)).toEqual(expect.arrayContaining(["zs_dispatcher", "zs_function_owner", "zs_rate_limiter"]));
  expect(first).toEqual(Object.fromEntries(Object.keys(first).map((r) => [r, `CREATE ROLE ${r} NOLOGIN;`])));
  await withTestDatabase(async (db) => {
    const q = <T extends object = Record<string, unknown>>(sql: string, p?: unknown[]) => db.pool.query<T>(sql, p);
    const fns = (await q<{ fn: string; owner: string; definer: boolean }>(
      "SELECT p.oid::regprocedure::text AS fn, p.proowner::regrole::text AS owner, p.prosecdef AS definer"
      + " FROM pg_proc p WHERE p.pronamespace='public'::regnamespace ORDER BY 1")).rows;
    expect(fns.map((r) => r.fn)).toEqual(expect.arrayContaining([
      "booking_resources_time_zone_known()", expect.stringMatching(/^record_action_and_event\(/),
    ]));
    for (const r of fns) expect(r.owner).toBe(expectedOwner(r));
    expect((await q("SELECT DISTINCT tableowner AS owner FROM pg_tables WHERE schemaname='public'")).rows)
      .toEqual([{ owner: db.migrator }]);
    const logins = async (ns: string[]) => (await q<{ rolname: string }>(
      "SELECT rolname FROM pg_roles WHERE rolcanlogin AND rolname=ANY($1) ORDER BY 1", [ns])).rows.map((r) => r.rolname);
    expect(await logins(Object.keys(first))).toEqual([]);
    const bad = `zs_probe_login_${randomUUID().replaceAll("-", "").slice(0, 8)}`;
    await q(`CREATE ROLE ${bad} NOLOGIN`);
    try { await q(`ALTER ROLE ${bad} LOGIN`); expect(await logins([...Object.keys(first), bad])).toEqual([bad]); }
    finally { await q(`DROP ROLE IF EXISTS ${bad}`); }
  }, undefined, { nonSuperuserMigrator: true });
  const zone = (tz: string) => withStagedDb((n) => n < "20261018090000", async ({ db, s, migrateAs }) => {
    await seedResource(s, await seedTenant(s), tz); await migrateAs();
    return { rows: (await db.pool.query("SELECT time_zone FROM booking_resources")).rows,
      force: (await db.pool.query("SELECT relforcerowsecurity AS f FROM pg_class"
        + " WHERE oid='public.booking_resources'::regclass")).rows[0].f };
  }, { nonSuperuserMigrator: true });
  expect(await zone("america/new_york")).toEqual({ rows: [{ time_zone: "america/new_york" }], force: true });
  await expect(zone("Foo/Bar")).rejects.toThrow(/holds unknown time zones/);
}, CHAIN_MS);

it("upgrades intake, numbers releases, checks dry run, and validates deal currencies vs contract", async () => {
  expect(await withStagedDb((n) => beforeIntake.includes(n), async ({ s, dir, copy, migrateAs }) => {
    const tid = await seedTenant(s), rid = await seedResource(s, tid);
    await s.exec("INSERT INTO bookings (tenant_id,id,resource_id,starts_at,ends_at,occupied_starts_at,occupied_ends_at,"
      + "buffer_before_minutes,buffer_after_minutes,status,created_at) VALUES ($1,$2,$3,"
      + "'2026-10-19T09:00Z','2026-10-19T10:00Z','2026-10-19T09:00Z','2026-10-19T10:00Z',0,0,'confirmed','2026-10-18T09:00Z')",
    [tid, randomUUID(), rid]);
    await seedContact(s, tid, "Mira Rowe", "mira@haldenrowe.example");
    await copy((n) => n >= "20261018200000"); await migrateAs(dir);
    return { bookings: await s.rows("SELECT source, intake_item_id FROM bookings"),
      contacts: await s.rows("SELECT display_name FROM crm_contacts") };
  }, { nonSuperuserMigrator: true }))
    .toEqual({ bookings: [{ source: "owner", intake_item_id: null }], contacts: [{ display_name: "Mira Rowe" }] });

  const numbers = "20261020710000_site_release_numbers.sql";
  const [low, high] = ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"];
  const rels: [number, number, string, string][] = [
    [0, 0, randomUUID(), "2026-10-20T12:00Z"], [0, 0, high, "2026-10-20T11:00Z"], [0, 0, low, "2026-10-20T11:00Z"],
    [0, 1, randomUUID(), "2026-10-20T09:00Z"], [1, 2, randomUUID(), "2026-10-20T08:00Z"],
  ];
  const numbered = await withStagedDb((n) => n < numbers, async ({ db, s, dir, copy, migrateAs }) => {
    const tenants = [await seedTenant(s), await seedTenant(s)], sites = [randomUUID(), randomUUID(), randomUUID()];
    for (const [i, sid] of sites.entries())
      await s.exec("INSERT INTO sites (tenant_id,id,name,created_at,updated_at) VALUES ($1,$2,'Site',now(),now())",
        [tenants[i === 2 ? 1 : 0], sid]);
    for (const [ti, si, id, at] of rels)
      await s.exec("INSERT INTO site_releases (tenant_id,id,site_id,spec,entry,file_count,total_bytes,created_by,created_at)"
        + " VALUES ($1,$2,$3,'{}','index.html',1,1,$4,$5)", [tenants[ti], id, sites[si], randomUUID(), at]);
    await copy((n) => n >= numbers); await migrateAs(dir);
    return { state: (await db.pool.query("SELECT c.relforcerowsecurity AS force, t.tgenabled AS enabled FROM pg_class c"
      + " JOIN pg_trigger t ON t.tgrelid=c.oid AND t.tgname='site_releases_append_only'"
      + " WHERE c.oid='public.site_releases'::regclass")).rows,
    numbers: await s.rows<{ id: string; number: number }>("SELECT id, number FROM site_releases") };
  }, { nonSuperuserMigrator: true });
  expect(numbered.state).toEqual([{ force: true, enabled: "O" }]);
  const byId = Object.fromEntries(numbered.numbers.map((r) => [r.id, r.number]));
  expect(rels.map(([, , id]) => byId[id])).toEqual([3, 2, 1, 1, 1]);
  await withStagedDb((n) => beforeHardening.includes(n), async ({ db }) => {
    const before = await applied(db.pool), pending = await migrate(db.pool, MIGRATIONS_DIR, { dryRun: true });
    expect(pending.map((r) => r.name)).toEqual((await listMigrations()).filter((n) => !before.includes(n)));
    expect(await applied(db.pool)).toEqual(before);
    const stale = pending.map((r, i) => (i === 0 ? { ...r, checksum: "0".repeat(64) } : r));
    await expect(migrate(db.pool, MIGRATIONS_DIR, { expect: stale })).rejects.toThrow(/differ from the expected set/);
    expect(await applied(db.pool)).toEqual(before);
    expect(await migrate(db.pool, MIGRATIONS_DIR, { expect: pending })).toEqual(pending);
    expect(await applied(db.pool)).toEqual([...before, ...pending.map((r) => r.name)].sort());
  });
  const cIso = "20261022520000_deal_currency_iso.sql";
  const preflight = await readFile(new URL("../../../supabase/preflight/20261022520000_deal_currency_iso.sql", import.meta.url), "utf8");
  const overCur = (curs: string[]) => withStagedDb((n) => n < cIso, async ({ db, s, dir, copy, migrateAs }) => {
    const tid = await seedTenant(s), cid = await seedContact(s, tid, "Mira Rowe"), pid = await seedPipeline(s, tid);
    const sid = randomUUID(), deals = Object.fromEntries(curs.map((c) => [c, randomUUID()]));
    await s.exec("INSERT INTO crm_stages (tenant_id,id,pipeline_id,name,position) VALUES ($1,$2,$3,'New',0)", [tid, sid, pid]);
    for (const [c, id] of Object.entries(deals))
      await s.exec("INSERT INTO crm_deals (tenant_id,id,contact_id,pipeline_id,stage_id,title,revision,created_at,updated_at,value_minor,"
        + "currency) VALUES ($1,$2,$3,$4,$5,'Commission',1,'2026-10-18T09:00Z','2026-10-18T09:00Z',1234,$6)", [tid, id, cid, pid, sid, c]);
    await copy((n) => n >= cIso); const notices: string[] = []; await migrateAs(dir, (m) => notices.push(m));
    const v = (await db.pool.query<{ v: boolean }>("SELECT convalidated AS v FROM pg_constraint"
      + " WHERE conrelid='public.crm_deals'::regclass AND conname='crm_deals_currency_code'")).rows[0]!.v;
    return { validated: v, notices: notices.filter((m) => m.includes("crm_deals")), offending: await s.rows(preflight),
      stored: await s.rows("SELECT id, currency FROM crm_deals ORDER BY currency"), tid, deals,
      write: await s.exec("UPDATE crm_deals SET currency='QQQ' WHERE tenant_id=$1 AND id=$2", [tid, deals.USD])
        .then(() => "ok", (e: { code?: string }) => e.code) };
  }, { nonSuperuserMigrator: true });
  const bad = await overCur(["USD", "ZZZ"]);
  expect(bad).toMatchObject({ validated: false, write: "23514",
    notices: [expect.stringMatching(/^crm_deals holds 1 deal/)],
    offending: [expect.objectContaining({ tenant_id: bad.tid, id: bad.deals.ZZZ, currency: "ZZZ" })],
    stored: [{ id: bad.deals.USD, currency: "USD" }, { id: bad.deals.ZZZ, currency: "ZZZ" }] });
  expect(await overCur(["USD", "EUR"])).toMatchObject({ validated: true, notices: [], offending: [], write: "23514" });
  expect([...preflight.matchAll(/'([A-Z]{3})'/g)].map((m) => m[1]).sort()).toEqual([...CURRENCY_CODES].sort());
}, CHAIN_MS);
