import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, type TestDatabase } from "@zs/db/testing";
import { assertLocalDatabaseUrl } from "../src/config.js";
import { assertNoHostedSeedArgs, hostedOwnerSteps, seedDemo, seedHostedTenant } from "../src/seed/demo.js";
import { formatSeedReport, runtimeTargetFor } from "../src/seed/report.js";
import { createSupabaseAuthAdmin } from "../src/supabase-auth-admin.js";
import { FAKE_REF, FAKE_SERVICE_KEY, fakeGoTrue } from "./fake-gotrue.js";
import { clock } from "./helpers.js";

let database: TestDatabase;
beforeAll(async () => { database = await createTestDatabase(); });
afterAll(async () => { await database?.close(); });
const depsOf = (db = database) => ({ service: db.servicePool, runtime: db.runtimePool, clock, generateId: randomUUID });

describe("demo seed", () => {
  it("seeds the jeweler tenant through actions idempotently (H-2)", async () => {
    const deps = depsOf();
    const first = await seedDemo(deps);
    expect(first).toMatchObject({ contacts: 12, deals: 8, bookings: 6 });
    expect(first.resources.map((r) => r.name)).toEqual(["Showroom appointments", "Repair intake"]);
    expect(await seedDemo(deps)).toEqual(first);
    const tid = first.principal.tenantId;
    const q = (sql: string, p: unknown[] = [tid]) => database.pool.query(sql, p).then((r) => r.rows);
    expect((await q(
      `SELECT (SELECT count(*)::int FROM actions WHERE tenant_id=$1) AS actions,
              (SELECT count(*)::int FROM crm_deals WHERE tenant_id=$1) AS deals,
              (SELECT count(*)::int FROM actions WHERE tenant_id=$1 AND action_type='crm.deal.move-stage') AS moved,
              (SELECT count(*)::int FROM actions WHERE tenant_id=$1 AND action_type='crm.deal.set-details') AS detailed`))[0])
      .toEqual({ actions: 36, deals: 8, moved: 6, detailed: 4 });
    expect(await q("SELECT name, outcome FROM crm_stages WHERE tenant_id=$1 ORDER BY position")).toEqual([
      { name: "Inquiry", outcome: "open" }, { name: "Consultation", outcome: "open" }, { name: "Design", outcome: "open" },
      { name: "Deposit", outcome: "open" }, { name: "Delivered", outcome: "won" },
    ]);
    const won = new Date(clock.now());
    const deals = await q(
      `SELECT title, revision::text AS rev, value_minor::text AS val, currency, lead_source AS src, won_at AS won
       FROM crm_deals WHERE tenant_id=$1 ORDER BY title`);
    expect(deals.map((d) => [d.title, d.rev, d.val, d.currency, d.src, d.won])).toEqual([
      ["Anniversary eternity band", "3", "465000", "USD", "walk_in", won],
      ["Custom pendant, mother's birthstones", "2", "120000", "USD", "social", null],
      ["Diamond stud upgrade", "1", null, null, null, null],
      ["Engagement ring, oval sapphire halo", "3", "840000", "USD", "website", null],
      ["Heirloom brooch restoration", "2", null, null, null, null],
      ["Matching wedding bands", "3", "290000", "USD", "referral", null],
      ["Pearl strand restring and clasp", "2", null, null, null, null],
      ["Signet ring with family crest", "2", null, null, null, null],
    ]);
    await q("UPDATE crm_stages SET outcome='open' WHERE tenant_id=$1");
    expect(await seedDemo(deps)).toEqual(first);
    expect(await q("SELECT name FROM crm_stages WHERE tenant_id=$1 AND outcome='won'")).toEqual([{ name: "Delivered" }]);
    expect(await q(
      `SELECT p.published,
         (SELECT count(*)::int FROM booking_page_resources r WHERE r.tenant_id=p.tenant_id AND r.page_id=p.id) AS resources
       FROM booking_pages p WHERE p.tenant_id=$1 AND p.id=$2`, [tid, first.bookingPageId])).toEqual([{ published: true, resources: 2 }]);
  });

  it("refuses remote/unchecked pools, accepts loopback URLs, and redacts credentials in report", async () => {
    const remote = new Pool({ connectionString: "postgres://postgres@db.abcd.supabase.co:5432/postgres" });
    const overridden = new Pool({ connectionString: "postgres://postgres@127.0.0.1:55432/zs_dev", host: "db.example.com" });
    const bare = new Pool({ host: "127.0.0.1", port: 55432, user: "postgres", database: "zs_dev" });
    try {
      for (const [service, runtime] of [[remote, database.runtimePool], [database.servicePool, remote],
        [overridden, database.runtimePool], [bare, database.runtimePool]] as [Pool, Pool][])
        await expect(seedDemo({ service, runtime, clock, generateId: randomUUID })).rejects.toThrow(/Refusing to run/);
      for (const p of [remote, overridden, bare]) expect(p.totalCount).toBe(0);
    } finally { await Promise.all([remote.end(), overridden.end(), bare.end()]); }

    expect(() => assertLocalDatabaseUrl("postgres://u@db.abcd.supabase.co:5432/postgres")).toThrow(/127.0.0.1 or localhost/);
    expect(assertLocalDatabaseUrl("postgres://postgres@127.0.0.1:55432/zs_dev")).toMatchObject({
      connectionString: "postgres://postgres@127.0.0.1:55432/zs_dev",
      host: "127.0.0.1", port: "55432", database: "zs_dev", user: "postgres",
    });
    expect(assertLocalDatabaseUrl("postgresql://postgres@localhost/zs_dev").host).toBe("localhost");
    expect(assertLocalDatabaseUrl("postgres://postgres@[::1]:55432/zs_dev").host).toBe("::1");

    const admin = assertLocalDatabaseUrl("postgres://postgres:admin-pw@127.0.0.1:55432/zs_dev");
    const runtime = runtimeTargetFor(admin, "postgres://zs_runtime:runtime-pw@127.0.0.1:55432/zs_dev");
    const report = formatSeedReport(await seedDemo(depsOf()), runtime);
    expect(report).not.toMatch(/runtime-pw|admin-pw|postgres:\/\//);
    expect(JSON.parse(report).runtimeDatabase).toEqual({ host: "127.0.0.1", port: "55432", database: "zs_dev" });
    const fb = runtimeTargetFor(admin, undefined);
    expect([fb.user, fb.host, fb.database, fb.connectionString.includes("admin-pw")]).toEqual(["zs_runtime", "127.0.0.1", "zs_dev", false]);
  });

  it.each([
    "postgres://postgres@127.0.0.1:55432/zs_dev?host=db.example.com",
    "postgres://postgres@127.0.0.1:55432/zs_dev?hostaddr=203.0.113.7",
    "postgres://postgres@127.0.0.1:55432/zs_dev?port=6543",
    "postgres://postgres@127.0.0.1:55432/zs_dev?sslmode=disable",
    "postgres://postgres@localhost/zs_dev?host=%2Fvar%2Frun%2Fremote",
    "postgres://postgres@127.0.0.1,db.example.com:5432/zs_dev",
    "postgres://postgres@%2Fvar%2Frun%2Fpostgresql/zs_dev",
    "postgres://postgres@/zs_dev",
    "socket://postgres@/var/run/postgresql?db=zs_dev",
    "/var/run/postgresql zs_dev",
    "mysql://root@127.0.0.1/zs_dev",
  ])("refuses %s", (value) => { expect(() => assertLocalDatabaseUrl(value)).toThrow(/Refusing to run/); });
});

describe("hosted seed", () => {
  it("removes seed member, ignores old owner args, formats owner steps, and rejects CLI args", async () => {
    const hosted = await createTestDatabase();
    try {
      const gotrue = fakeGoTrue();
      gotrue.addUser("owner@example.com");
      const auth = createSupabaseAuthAdmin({ projectRef: FAKE_REF, serviceKey: FAKE_SERVICE_KEY, fetch: gotrue.fetch });
      const first = await (seedHostedTenant as (...a: unknown[]) => ReturnType<typeof seedHostedTenant>)(
        depsOf(hosted), { email: "owner@example.com", auth });
      expect(first).toMatchObject({ contacts: 12, deals: 8, bookings: 6, seedMemberRemoved: true });
      expect(first).not.toHaveProperty("provisionedOwner");
      const tid = first.principal.tenantId;
      const members = () => hosted.pool.query("SELECT email FROM tenant_members WHERE tenant_id=$1", [tid]).then((r) => r.rows);
      expect([await members(), gotrue.requests]).toEqual([[], []]);
      expect(await seedHostedTenant(depsOf(hosted))).toMatchObject({ seedMemberRemoved: true, bookings: 6 });
      expect(await members()).toEqual([]);
      const act = await hosted.pool.query<{ n: number }>("SELECT count(*)::int AS n FROM actions WHERE tenant_id=$1", [tid]);
      expect(act.rows[0]!.n).toBe(36);
    } finally { await hosted.close(); }

    const tid = randomUUID();
    expect(hostedOwnerSteps(tid, "abcdefghijklmnopqrst")).toEqual([
      `mise exec -- pnpm --filter @zs/api db:hosted-provision-owner --tenant ${tid} --email <addr> --dry-run`,
      "mise exec -- pnpm --filter @zs/api db:hosted-backup --out ~/Backups/zs-business/abcdefghijklmnopqrst-<date>.dump",
      `mise exec -- pnpm --filter @zs/api db:hosted-provision-owner --tenant ${tid} --email <addr> --apply ` +
        "--backup ~/Backups/zs-business/abcdefghijklmnopqrst-<date>.dump --receipt <file.json>",
    ]);
    expect(() => assertNoHostedSeedArgs(["--owner-email", "owner@example.com"])).toThrow(/takes no arguments.*db:hosted-provision-owner/);
    expect(() => assertNoHostedSeedArgs(["--owner-email=owner@example.com"])).toThrow(/takes no arguments/);
    expect(() => assertNoHostedSeedArgs([])).not.toThrow();
  });
});
