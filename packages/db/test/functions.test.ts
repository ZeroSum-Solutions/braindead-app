import { expect, it } from "vitest";
import type { Transaction } from "../src/scoped.js";
import { expectedOwner, expectCode, plantedLoginName, plantedLoginPattern, seedResource, useTwoTenantDb } from "./helpers.js";

const t = useTwoTenantDb();
interface FnRow { fn: string; config: string[] | null; owner: string; definer: boolean; owner_unsafe: boolean; runtime_can_assume: boolean }
const ourFunctions = async (tx: Transaction, roles = ["authenticated", "service_role"]) => (await tx.query<FnRow>(`
  SELECT p.oid::regprocedure::text AS fn, p.proconfig AS config, r.rolname AS owner, p.prosecdef AS definer,
    (r.rolcanlogin OR r.rolsuper OR r.rolbypassrls OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication
      OR EXISTS(SELECT 1 FROM pg_auth_members m WHERE m.member=r.oid)) AS owner_unsafe,
    EXISTS(SELECT 1 FROM pg_roles l WHERE l.rolcanlogin AND NOT l.rolsuper AND l.rolname !~ $2 AND pg_has_role(l.oid, r.oid, 'MEMBER')
      AND EXISTS(SELECT 1 FROM pg_roles s WHERE s.rolname = ANY($1::text[]) AND pg_has_role(l.oid, s.oid, 'MEMBER'))) AS runtime_can_assume
  FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace JOIN pg_roles r ON r.oid=p.proowner
  WHERE n.nspname NOT IN ('pg_catalog','information_schema','zs_local_auth') AND n.nspname !~ '^pg_(toast|temp)'
    AND NOT EXISTS(SELECT 1 FROM pg_depend d WHERE d.classid='pg_proc'::regclass AND d.objid=p.oid AND d.deptype='e')
  ORDER BY p.oid::regprocedure::text COLLATE "C"`, [roles, plantedLoginPattern])).rows;

const SP_FNS = new Set(["booking_overrides_valid(jsonb)", "booking_weekly_valid(jsonb)"]);
const OUR_FNS = [
  "agent_model_calls_guard()", "agent_runs_guard()", "agent_tasks_guard()", "approvals_transition()", "automation_token_sites_check()",
  "automation_token_sites_creation_only()", "automation_token_usage_grow_only()", "automation_tokens_revoke_only()",
  "booking_cancel_guard()", "booking_contacts_contact_deleted()", "booking_contacts_guard()", "booking_overrides_valid(jsonb)",
  "booking_page_disclosures_append_only()", "booking_pages_disclosure_versioned()", "booking_resources_time_zone_known()",
  "booking_weekly_valid(jsonb)", "booking_windows_valid(jsonb)", "business_fact_mark_valid(jsonb)", "business_fact_marks_valid(jsonb)",
  "business_hours_valid(jsonb)", "business_policies_valid(jsonb)", "business_profiles_create()", "business_profiles_fact_marks_guard()",
  "business_profiles_sync_name()", "business_profiles_tenant_name()", "business_profiles_time_zone_known()",
  "calendar_connections_runtime_guard()", "catalog_attributes_valid(jsonb)", "catalog_revision_step()", "connections_guard()",
  "connections_native_guard()", "connections_org_budget(timestamp with time zone,text,text)", "connections_take_attempt()",
  "crm_contacts_clear_region_attest()", "crm_deals_stage_live()", "crm_deals_won_at()", "crm_stages_archive_empty()",
  "document_intake_bbox_valid(jsonb)", "document_intake_jobs_transition()", "document_intake_rows_guard()", "image_variants_guard()",
  "inbound_email_addresses_create()", "inbound_email_new_handle()", "inbound_email_route(text)", "inbound_emails_guard()",
  "inbound_emails_references_valid(text[])", "inbox_replies_guard()", "outreach_campaigns_runtime_guard()",
  "outreach_mailboxes_runtime_status()", "outreach_prospects_runtime_guard()",
  "prune_automation_token_usage(timestamp with time zone,integer)", "rate_limit_receipt_take(timestamp with time zone,jsonb)",
  "rate_limit_refund(timestamp with time zone,uuid)", "rate_limit_take(timestamp with time zone,jsonb)",
  "record_action_and_event(uuid,uuid,uuid,text,jsonb,jsonb,jsonb,text,jsonb,timestamp with time zone,uuid,text,jsonb)",
  "redeem_tester_code(uuid,uuid,text,timestamp with time zone)", "site_history_append_only()", "tester_codes_guard()",
  "voice_textback_append_only()",
];
const expectedPath = (fn: string) => (SP_FNS.has(fn) ? "pg_catalog, public, pg_temp" : "pg_catalog, pg_temp");
const unpinned = (list: FnRow[]) =>
  list.filter((r) => !OUR_FNS.includes(r.fn) || !(r.config ?? []).includes(`search_path=${expectedPath(r.fn)}`)).map((r) => r.fn);

it("pins search_path, resolves missing roles, owns functions safely, and catches unpinned paths/logins", async () => {
  const list = await t.s.run(ourFunctions);
  expect(list.map((r) => r.fn)).toEqual([...OUR_FNS].sort());
  expect(unpinned(list)).toEqual([]);
  expect((await t.s.run((tx) => ourFunctions(tx, ["authenticated", "service_role", "zs_no_such_role"]))).length).toBe(OUR_FNS.length);
  for (const r of list) expect(r).toMatchObject({ owner: expectedOwner(r), owner_unsafe: false, runtime_can_assume: false });
  await t.admin(async (c) => {
    await c.query("CREATE FUNCTION public.unpinned_probe() RETURNS int LANGUAGE sql AS 'SELECT 1'");
    await c.query("ALTER FUNCTION public.booking_windows_valid(jsonb) SET search_path = pg_catalog, public, pg_temp");
    expect(unpinned(await ourFunctions(c))).toEqual(["booking_windows_valid(jsonb)", "unpinned_probe()"]);
  }, true);
  await t.admin(async (c) => {
    const assumable = async () => (await ourFunctions(c)).filter((r) => r.runtime_can_assume).map((r) => r.fn);
    const planted = plantedLoginName();
    await c.query(`CREATE ROLE ${planted} LOGIN; GRANT authenticated, zs_dispatcher TO ${planted}`);
    expect(await assumable()).toEqual([]);
    await c.query("CREATE ROLE zs_probe_login LOGIN; GRANT authenticated, zs_dispatcher TO zs_probe_login");
    expect(await assumable()).toEqual([
      expect.stringMatching(/^business_profiles_sync_name\(/), expect.stringMatching(/^connections_take_attempt\(/),
      expect.stringMatching(/^inbound_email_route\(/), expect.stringMatching(/^prune_automation_token_usage\(/),
      expect.stringMatching(/^record_action_and_event\(/), expect.stringMatching(/^redeem_tester_code\(/),
    ]);
  }, true);
});

it("rejects unknown time zones and accepts lowercase IANA names on insert and update (B-4)", async () => {
  await expectCode(seedResource(t.s, t.b.id, "Foo/Bar"), "23514", "booking_resources_time_zone_known");
  await seedResource(t.s, t.a.id, "America/New_York");
  await expectCode(t.s.exec("UPDATE booking_resources SET time_zone='Foo/Bar' WHERE tenant_id=$1", [t.a.id]),
    "23514", "booking_resources_time_zone_known");
  expect(await t.s.rows("SELECT time_zone FROM booking_resources WHERE tenant_id=$1", [t.a.id]))
    .toEqual([{ time_zone: "America/New_York" }]);
  await seedResource(t.s, t.b.id, "america/new_york");
  await t.s.exec("UPDATE booking_resources SET time_zone='europe/london' WHERE tenant_id=$1", [t.b.id]);
  expect(await t.s.rows("SELECT time_zone FROM booking_resources WHERE tenant_id=$1", [t.b.id]))
    .toEqual([{ time_zone: "europe/london" }]);
});
