// industry-templates.md IT-3, IT-4, IT-11 at the database, under the runtime role.
import { randomUUID } from "node:crypto";
import { INDUSTRY_TEMPLATE_IDS } from "@zs/contracts";
import { beforeAll, expect, it } from "vitest";
import {
  denySql, expectCode, seedAction, seedPage, seedPipeline, seedResource, seedTenant, useTwoTenantDb, withStagedDb, type DbRole,
} from "./helpers.js";

const t = useTwoTenantDb();
interface Seeded { actionId: string; pipelineId: string; resourceId: string; pageId: string }
const seeded = new Map<string, Seeded>();
const seedParents = async (tid: string, r: DbRole = t.s): Promise<Seeded> => ({
  actionId: await seedAction(r, tid, randomUUID(), "tenant.template.apply"),
  pipelineId: await seedPipeline(r, tid, "Fixture"), resourceId: await seedResource(r, tid), pageId: await seedPage(r, tid),
});
const ins = (r: DbRole, tid: string, ids: Seeded, tpl = "agency", ver = 1) => r.exec(
  "INSERT INTO tenant_setups (tenant_id,template_id,template_version,action_id,pipeline_id,resource_id,booking_page_id,applied_at)"
  + " VALUES ($1,$2,$3,$4,$5,$6,$7,now())", [tid, tpl, ver, ids.actionId, ids.pipelineId, ids.resourceId, ids.pageId]);
beforeAll(async () => { seeded.set(t.a.id, await seedParents(t.a.id)); seeded.set(t.b.id, await seedParents(t.b.id)); });

it("enforces tenant_setups RLS, grants, FKs, deferred action, and apply/publish/template grants (IT-3, IT-4, IT-11)", async () => {
  expect(await t.s.one("SELECT relrowsecurity AS rls, relforcerowsecurity AS forced FROM pg_class"
    + " WHERE oid='public.tenant_setups'::regclass")).toEqual({ rls: true, forced: true });
  expect(await t.s.rows("SELECT CASE WHEN acl.grantee=0 THEN 'PUBLIC' ELSE acl.grantee::regrole::text END AS role,"
    + " acl.privilege_type AS privilege FROM pg_class c, LATERAL aclexplode(c.relacl) acl"
    + " WHERE c.oid='public.tenant_setups'::regclass AND acl.grantee <> c.relowner ORDER BY 1,2")).toEqual([
    { role: "authenticated", privilege: "INSERT" }, { role: "authenticated", privilege: "SELECT" },
    { role: "service_role", privilege: "INSERT" }, { role: "service_role", privilege: "SELECT" },
  ]);
  const a = seeded.get(t.a.id)!, b = seeded.get(t.b.id)!;
  await ins(t.a, t.a.id, a);
  expect([await t.a.rows("SELECT template_id FROM tenant_setups"), await t.b.count("SELECT * FROM tenant_setups"),
    await t.b.count("SELECT * FROM tenant_setups WHERE tenant_id=$1", [t.a.id])]).toEqual([[{ template_id: "agency" }], 0, 0]);
  await expectCode(ins(t.b, t.a.id, a), "42501");
  for (const f of ["pipelineId", "resourceId", "pageId", "actionId"] as const)
    await expectCode(ins(t.b, t.b.id, { ...b, [f]: a[f] }), "23503", undefined, f);
  await expectCode(ins(t.b, t.b.id, b, "bakery"), "23514"); await expectCode(ins(t.b, t.b.id, b, "agency", 0), "23514");
  await expectCode(ins(t.a, t.a.id, a, "fitness"), "23505");
  for (const r of [t.a, t.b, t.s])
    await denySql(r, "42501", ["UPDATE tenant_setups SET template_id='crafts'", "DELETE FROM tenant_setups"]);
  expect(await t.s.count("SELECT * FROM tenant_setups WHERE tenant_id=$1", [t.a.id])).toBe(1);

  const defTid = await seedTenant(t.s, "Deferred"), later = { ...(await seedParents(defTid)), actionId: randomUUID() };
  await t.s.run(async (tx) => {
    const r = { id: defTid, run: (w: (x: typeof tx) => Promise<unknown>) => w(tx),
      exec: (sql: string, p?: unknown[]) => tx.query(sql, p) } as DbRole;
    await ins(r, defTid, later);
    await seedAction(r, defTid, later.actionId, "tenant.template.apply", "fixture:deferred");
  });
  const other = await seedTenant(t.s, "Missing action"), otherIds = await seedParents(other);
  await expectCode(ins(t.s, other, { ...otherIds, actionId: randomUUID() }), "23503", "tenant_setups_action_fk");

  let pageId = "";
  await t.b.run(async (tx) => {
    const b = { id: t.b.id, exec: (sql: string, p?: unknown[]) => tx.query(sql, p) } as DbRole;
    const pid = await seedPipeline(b, t.b.id, "Runtime");
    const rid = await seedResource(b, t.b.id, "UTC", randomUUID(), "Runtime");
    pageId = await seedPage(b, t.b.id, randomUUID(), "Runtime");
    await tx.query("INSERT INTO crm_stages (tenant_id,id,pipeline_id,name,position,outcome) VALUES ($1,$2,$3,'Won',0,'won')",
      [t.b.id, randomUUID(), pid]);
    await tx.query("INSERT INTO booking_page_resources (tenant_id,page_id,resource_id) VALUES ($1,$2,$3)", [t.b.id, pageId, rid]);
    await tx.query("UPDATE booking_pages SET published=true WHERE id=$1", [pageId]);
    await tx.query("UPDATE business_profiles SET time_zone='Europe/Berlin', revision=revision+1");
  });
  expect([await t.b.one("SELECT count(*)::int AS n FROM booking_page_disclosures WHERE page_id=$1", [pageId]),
    await t.b.one("SELECT published FROM booking_pages WHERE id=$1", [pageId])]).toEqual([{ n: 1 }, { published: true }]);
  await denySql(t.b, "42501", [["UPDATE booking_pages SET disclosure_text='Changed' WHERE id=$1", [pageId]],
    ["DELETE FROM booking_pages WHERE id=$1", [pageId]]]);
  expect(await t.a.count("UPDATE booking_pages SET published=false WHERE id=$1", [pageId])).toBe(0);
  await expectCode(t.a.exec("INSERT INTO crm_pipelines (tenant_id,id,name) VALUES ($1,$2,'Cross')", [t.b.id, randomUUID()]), "42501");
  const tpl = (tid: string) => t.a.exec("WITH t AS (INSERT INTO message_templates (tenant_id,id,agent_kind,current_revision,created_at)"
    + " VALUES ($1,$2,'appointment_reminder',1,now()) RETURNING id)"
    + " INSERT INTO message_template_revisions (tenant_id,id,template_id,revision,channel,purpose,subject,body,variables,"
    + " timing_hours,content_digest,created_by,created_at) SELECT $1,$3,t.id,1,'email','transactional','Reminder',"
    + " 'Hi {customer_first_name}',ARRAY['customer_first_name'],24,repeat('a',64),$4,now() FROM t",
  [tid, randomUUID(), randomUUID(), randomUUID()]);
  await tpl(t.a.id); await expectCode(tpl(t.b.id), "42501");
  expect([await t.a.one("SELECT count(*)::int AS n FROM message_template_revisions"),
    await t.b.one("SELECT count(*)::int AS n FROM message_templates")]).toEqual([{ n: 1 }, { n: 0 }]);
});

it("stores exactly the catalog's template ids", async () => {
  const { def } = await t.s.one<{ def: string }>("SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint"
    + " WHERE conname='tenant_setups_template_id' AND conrelid='public.tenant_setups'::regclass");
  expect([...def.matchAll(/'([^']+)'/g)].map((m) => m[1])).toEqual([...INDUSTRY_TEMPLATE_IDS]);
});

const MIGRATION = "20261224040000_general_template.sql";
it.each([["the superuser", false], ["a migrator that is not a superuser", true]])(
  "widens the check over stored setups: %s", (_, nonSuperuserMigrator) => withStagedDb((n) => n < MIGRATION, async ({ s, migrateAs }) => {
    const setup = async (tpl: string) => { const id = await seedTenant(s, tpl); return ins(s, id, await seedParents(id, s), tpl); };
    const old = INDUSTRY_TEMPLATE_IDS.filter((id) => id !== "general");
    for (const id of old) await setup(id);
    const read = () => s.rows("SELECT * FROM tenant_setups ORDER BY tenant_id"), before = await read();
    for (const id of ["general", "bakery"]) await expectCode(setup(id), "23514", "tenant_setups_template_id");
    expect((await migrateAs()).map((m) => m.name)).toContain(MIGRATION);
    expect([before.length, await read()]).toEqual([old.length, before]);
    await setup("general");
    await expectCode(setup("bakery"), "23514", "tenant_setups_template_id");
  }, { nonSuperuserMigrator }), 60_000);
