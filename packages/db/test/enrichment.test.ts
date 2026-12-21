// Enrichment storage rules (20261023600000_enrichment.sql; enrichment.md E-7, E-13).
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { expectCode, seedContact, useTwoTenantDb } from "./helpers.js";

const T0 = "2026-10-23T09:00:00.000Z";
const t = useTwoTenantDb();

it("scopes runtime/service grants, isolates tenant B, and clears region mark on email/phone change (E-7, E-13)", async () => {
  const tid = t.a.id, cid = await seedContact(t.s, tid, "Sam", "sam@acme.example", T0, "+14155550101"), rid = randomUUID();
  const req = (r: typeof t.a, id = randomUUID(), st?: string) => r.exec(
    `INSERT INTO enrichment_requests (tenant_id,id,contact_id,domain,price_cents,${st ? "status," : ""}next_attempt_at,`
    + `created_at,updated_at) VALUES ($1,$2,$3,'acme.example',5,${st ? `'${st}',` : ""}$4,$4,$4)`, [tid, id, cid, T0]);
  await req(t.s, rid);
  await t.s.exec("INSERT INTO enrichment_results (tenant_id,id,request_id,contact_id,field,value,provider,treg_call_id,"
    + "fetched_at,expires_at) VALUES ($1,$2,$3,$4,'name','Acme','fake','c1',$5,'2026-11-23T09:00:00.000Z')",
  [tid, randomUUID(), rid, cid, T0]);
  expect([await t.a.count("SELECT 1 FROM enrichment_results"), await t.b.count("SELECT 1 FROM enrichment_requests")]).toEqual([1, 0]);
  await expectCode(t.a.exec("UPDATE enrichment_requests SET status='succeeded' WHERE tenant_id=$1 AND id=$2", [tid, rid]), "42501");
  await expectCode(t.a.exec("DELETE FROM enrichment_results WHERE tenant_id=$1", [tid]), "42501");
  await expectCode(req(t.a, randomUUID(), "succeeded"), "42501");
  await req(t.a);
  await expectCode(t.s.exec("UPDATE enrichment_results SET value='Other' WHERE tenant_id=$1", [tid]), "42501");
  await expectCode(req(t.b), "42501");

  const attested = () => t.s.one<{ at: Date | null; revision: number }>(
    "SELECT outside_eu_uk_attested_at AS at, revision FROM crm_contact_profile WHERE tenant_id=$1 AND contact_id=$2", [tid, cid]);
  await t.s.exec("INSERT INTO crm_contact_profile (tenant_id,contact_id,outside_eu_uk_attested_by,outside_eu_uk_attested_at,"
    + "updated_at) VALUES ($1,$2,$3,$4,$4)", [tid, cid, randomUUID(), T0]);
  await t.s.exec("UPDATE crm_contacts SET display_name='Samuel' WHERE tenant_id=$1 AND id=$2", [tid, cid]);
  expect((await attested()).at).not.toBeNull();
  await t.s.exec("UPDATE crm_contacts SET normalized_email='sam@other.example' WHERE tenant_id=$1 AND id=$2", [tid, cid]);
  expect(await attested()).toMatchObject({ at: null, revision: 2 });
  await t.s.exec("UPDATE crm_contact_profile SET outside_eu_uk_attested_by=$3, outside_eu_uk_attested_at=$4"
    + " WHERE tenant_id=$1 AND contact_id=$2", [tid, cid, randomUUID(), T0]);
  await t.s.exec("UPDATE crm_contacts SET e164_phone='+14155550102' WHERE tenant_id=$1 AND id=$2", [tid, cid]);
  expect((await attested()).at).toBeNull();
});
