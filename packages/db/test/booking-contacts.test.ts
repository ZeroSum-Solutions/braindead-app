// booking-customer.md BC-1, BC-2, BC-4, BC-7, BC-10 at the database, as the runtime role.
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { denySql, expectCode, seedContact, seedPage, seedResource, useTwoTenantDb, withClient, type DbRole } from "./helpers.js";

const t = useTwoTenantDb();
let slot = 0;
async function makeBooking(tid: string, website = false, bid = randomUUID()) {
  const rid = await seedResource(t.s, tid), s = new Date(Date.parse("2026-11-02T10:00:00Z") + (slot++) * 3_600_000);
  const intake = website ? randomUUID() : null;
  if (intake)
    await t.s.exec("INSERT INTO intake_items (tenant_id,id,page_id,submitted_name,submitted_email,created_at)"
      + " VALUES ($1,$2,$3,'Web Visitor','visitor@example.com',now())", [tid, intake, await seedPage(t.s, tid)]);
  await t.s.exec("INSERT INTO bookings (tenant_id,id,resource_id,starts_at,ends_at,occupied_starts_at,occupied_ends_at,"
    + "created_at,source,intake_item_id) VALUES ($1,$2,$3,$4,$5,$4,$5,now(),$6,$7)",
  [tid, bid, rid, s, new Date(s.getTime() + 1_800_000), website ? "website" : "owner", intake]);
  return bid;
}
const rowOf = (tid: string, bid: string) =>
  t.s.one("SELECT contact_id, revision, linked_by FROM booking_contacts WHERE tenant_id=$1 AND booking_id=$2", [tid, bid]);
const link = (r: DbRole, tid: string, bid: string, cid: string | null) =>
  r.exec("INSERT INTO booking_contacts (tenant_id,booking_id,contact_id,linked_by) VALUES ($1,$2,$3,$4)", [tid, bid, cid, randomUUID()]);

it("enforces uniqueness, cross-tenant keys, revision step, owner-made rule, contact delete, and RLS", async () => {
  const [aB, bare, bB, web, revB] = [await makeBooking(t.a.id), await makeBooking(t.a.id),
    await makeBooking(t.b.id), await makeBooking(t.a.id, true), await makeBooking(t.a.id)];
  const [aC, bC] = [await seedContact(t.s, t.a.id, "Ana"), await seedContact(t.s, t.b.id, "Bea")];
  await expectCode(link(t.a, t.a.id, aB, bC), "23503"); await expectCode(link(t.a, t.a.id, bB, aC), "23503");
  await link(t.a, t.a.id, aB, aC); expect(await rowOf(t.a.id, aB)).toMatchObject({ contact_id: aC, revision: 1 });
  await expectCode(link(t.a, t.a.id, aB, aC), "23505");
  await link(t.a, t.a.id, bare, null); expect(await rowOf(t.a.id, bare)).toMatchObject({ contact_id: null, revision: 1 });
  await expectCode(t.a.exec("INSERT INTO booking_contacts (tenant_id,booking_id,contact_id,linked_by,revision)"
    + " VALUES ($1,$2,$3,$4,5)", [t.a.id, revB, aC, randomUUID()]), "23514", "booking_contacts_revision_step");
  await link(t.a, t.a.id, revB, aC);
  const mv = (r: number) => t.a.exec("UPDATE booking_contacts SET contact_id=NULL, revision=$1 WHERE tenant_id=$2 AND booking_id=$3",
    [r, t.a.id, revB]);
  for (const r of [1, 3, 0]) await expectCode(mv(r), "23514");
  await mv(2); expect(await rowOf(t.a.id, revB)).toMatchObject({ contact_id: null, revision: 2 });
  for (const c of [aC, null]) await expectCode(link(t.a, t.a.id, web, c), "23514", "booking_contacts_owner_made");
  expect(await rowOf(t.a.id, web)).toBeUndefined();

  const [b1, b2, bRow, bO] = [await makeBooking(t.a.id), await makeBooking(t.a.id),
    await makeBooking(t.b.id), await makeBooking(t.b.id)];
  const [gone, stays, cB] = [await seedContact(t.s, t.a.id), await seedContact(t.s, t.a.id), await seedContact(t.s, t.b.id)];
  await link(t.a, t.a.id, b1, gone); await link(t.a, t.a.id, b2, stays); await link(t.b, t.b.id, bRow, cB);
  await expect(t.s.run(async (tx) => {
    await tx.query("DELETE FROM crm_contacts WHERE tenant_id=$1 AND id=$2", [t.a.id, gone]); throw new Error("abort");
  })).rejects.toThrow("abort");
  expect(await rowOf(t.a.id, b1)).toMatchObject({ contact_id: gone, revision: 1 });
  await t.s.exec("DELETE FROM crm_contacts WHERE tenant_id=$1 AND id=$2", [t.a.id, gone]);
  expect([await rowOf(t.a.id, b1), await rowOf(t.a.id, b2), await rowOf(t.b.id, bRow)]).toMatchObject([
    { contact_id: null, revision: 2 }, { contact_id: stays, revision: 1 }, { contact_id: cB, revision: 1 },
  ]);
  expect(await t.s.count("SELECT 1 FROM bookings WHERE tenant_id=$1 AND id=$2", [t.a.id, b1])).toBe(1);
  expect([await t.a.rows("SELECT DISTINCT tenant_id FROM booking_contacts"),
    await t.a.count("SELECT 1 FROM booking_contacts WHERE booking_id=$1", [bRow])]).toEqual([[{ tenant_id: t.a.id }], 0]);
  const before = await rowOf(t.b.id, bRow);
  expect(await t.a.count("UPDATE booking_contacts SET contact_id=NULL, revision=revision+1 WHERE tenant_id=$1 AND booking_id=$2",
    [t.b.id, bRow])).toBe(0);
  expect(await rowOf(t.b.id, bRow)).toEqual(before);
  await expectCode(link(t.a, t.b.id, bO, cB), "42501");
  await denySql(t.a, "42501", [["DELETE FROM booking_contacts WHERE tenant_id=$1", [t.b.id]],
    ["UPDATE booking_contacts SET tenant_id=$1 WHERE booking_id=$2", [t.b.id, b1]],
    ["UPDATE booking_contacts SET booking_id=$1 WHERE booking_id=$2", [randomUUID(), b1]],
    ["DELETE FROM booking_contacts WHERE booking_id=$1", [b1]]]);
  await withClient(t.db.runtimePool, async (c) => {
    expect((await c.query("SELECT 1 FROM booking_contacts")).rowCount).toBe(0);
    await expectCode(c.query("INSERT INTO booking_contacts (tenant_id,booking_id,linked_by) VALUES ($1,$2,$3)",
      [t.a.id, randomUUID(), randomUUID()]), "42501");
  });
});
