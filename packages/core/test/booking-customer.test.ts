// Booking customer link (BC-2..BC-7, BC-10) under the runtime role.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { IdempotencyConflict, type BookingSummary } from "@zs/contracts";
import { createPublicSession } from "../src/edge/public-session.js";
import type { Session } from "../src/index.js";
import { expectErr, openTwoTenant, seedBookable } from "./edge-helpers.js";

const START = Date.parse("2026-10-23T09:00:00.000Z");
let env: Awaited<ReturnType<typeof openTwoTenant>>;
let resA: string, resB: string, pageId: string, owner: string, staff: string, ownerB: string;
let a: Session, b: Session, hour = 0;

const next = () => {
  const n = hour++;
  return `2026-11-${String(2 + Math.floor(n / 8)).padStart(2, "0")}T${String(9 + (n % 8)).padStart(2, "0")}:00:00.000Z`;
};
const bk = async (s = a, r = resA) => (await s.createBooking({ resourceId: r, startsAt: next() }, randomUUID())).result.id;
const ct = async (s: Session, name: string) =>
  (await s.upsertContact({ displayName: name, email: `${randomUUID().slice(0, 8)}@example.com` }, randomUUID())).result.contact.id;
const lk = (s: Session, id: string, contactId: string, expectedRevision: number, k = randomUUID()) =>
  s.linkBookingContact(id, { contactId, expectedRevision }, k);
const ul = (s: Session, id: string, expectedRevision: number, k = randomUUID()) =>
  s.unlinkBookingContact(id, { expectedRevision }, k);
const webBk = async () => {
  const r = await createPublicSession(env.deps(), { tenantId: env.a, pageId }).request({
    resourceId: resA, startsAt: next(), name: "Web Visitor", email: `${randomUUID().slice(0, 8)}@example.com`,
    phone: null, notes: null, consent: { email: false, sms: false }, disclosureVersion: "v1", channel: "widget", website: "",
  }, randomUUID());
  return (await env.rows<{ id: string }>("SELECT id FROM bookings WHERE tenant_id=$1 AND intake_item_id=$2", [env.a, r.requestId]))[0]!.id;
};
const sum = async (s: Session, id: string): Promise<BookingSummary> =>
  (await s.listBookings({ limit: 100 })).items.find((i) => i.id === id)!;

beforeAll(async () => {
  env = await openTwoTenant(START);
  ({ resourceId: resA, pageId } = await seedBookable(env.service, env.a, START));
  ({ resourceId: resB } = await seedBookable(env.service, env.b, START, { withPage: false }));
  owner = (await env.addMember(env.a, "owner")).userId;
  staff = (await env.addMember(env.a, "staff")).userId;
  ownerB = (await env.addMember(env.b, "owner")).userId;
  a = env.session(staff); b = env.session(ownerB, env.b);
});
afterAll(() => env?.close());

describe("booking customer links (BC-2..BC-7, BC-10)", () => {
  it("links as staff/owner, tracks rename, rejects bad input and blocks website bookings", async () => {
    const id = await bk(), ana = await ct(a, "Ana Ruiz");
    expect((await sum(a, id)).customer).toBeNull();
    expect(await a.getBooking(id)).toMatchObject({ id, customer: null, customerRevision: 0 });
    expect((await lk(a, id, ana, 0)).result)
      .toEqual({ bookingId: id, customer: { contactId: ana, name: "Ana Ruiz", status: "linked" }, revision: 1 });
    expect((await sum(a, id)).customer).toEqual({ contactId: ana, name: "Ana Ruiz", status: "linked" });
    expect(await a.getBooking(id)).toMatchObject({ source: "owner", customerRevision: 1 });
    const [row] = await env.rows<{ linked_by: string; linked_at: Date }>(
      "SELECT linked_by,linked_at FROM booking_contacts WHERE tenant_id=$1 AND booking_id=$2", [env.a, id]);
    expect([row!.linked_by, row!.linked_at.toISOString()]).toEqual([staff, new Date(START).toISOString()]);

    const id2 = await bk(), ben = await ct(a, "Ben Okafor"), id3 = await bk(), cy = await ct(a, "Cy Dunn");
    expect((await lk(env.session(owner), id2, ben, 0)).result.revision).toBe(1);
    await lk(a, id3, cy, 0);
    await env.service((tx) => tx.query("UPDATE crm_contacts SET display_name='Cyrus Dunn' WHERE tenant_id=$1 AND id=$2", [env.a, cy]));
    expect((await sum(a, id3)).customer).toEqual({ contactId: cy, name: "Cyrus Dunn", status: "linked" });

    await expectErr(a.createBooking({ resourceId: resA, startsAt: next(), contactId: randomUUID() }, randomUUID()), "ValidationFailed");
    for (const body of [{ contactId: ana }, { contactId: ana, expectedRevision: -1 },
      { contactId: "nope", expectedRevision: 0 }, { contactId: ana, expectedRevision: 0, extra: 1 }]) {
      await expectErr(a.linkBookingContact(id, body, randomUUID()), "ValidationFailed");
    }
    await expectErr(lk(a, "not-an-id", ana, 0), "ValidationFailed");

    const web = await webBk(), eve = await ct(a, "Eve Lang");
    await expectErr(lk(a, web, eve, 0), "Conflict", "intake_booking");
    expect(await env.count("SELECT count(*) AS n FROM booking_contacts WHERE tenant_id=$1 AND booking_id=$2", [env.a, web])).toBe(0);
    const det = await a.getBooking(web);
    expect(det.customer).toMatchObject({ name: "Web Visitor" });
    expect(det.customer).not.toMatchObject({ status: "linked" });
    expect(det.customerRevision).toBe(0);
    for (const rev of [0, 1]) await expectErr(ul(a, web, rev), "Conflict", "intake_booking");
  });

  it("enforces revisions, no-ops, idempotency replay and conflict", async () => {
    const id = await bk(), ana = await ct(a, "Fay Hart"), ben = await ct(a, "Gus Ito");
    await lk(a, id, ana, 0);
    await expect(lk(a, id, ben, 0)).rejects.toMatchObject({ code: "Conflict", details: { reason: "stale_revision", currentRevision: 1 } });
    expect((await sum(a, id)).customer?.contactId).toBe(ana);
    expect((await lk(a, id, ben, 1)).result).toMatchObject({ customer: { contactId: ben, name: "Gus Ito" }, revision: 2 });
    expect((await ul(a, id, 2)).result).toEqual({ bookingId: id, customer: null, revision: 3 });
    expect(await a.getBooking(id)).toMatchObject({ customer: null, customerRevision: 3 });
    await expect(lk(a, id, ana, 2)).rejects.toMatchObject({ code: "Conflict", details: { reason: "stale_revision", currentRevision: 3 } });
    expect((await lk(a, id, ana, 3)).result.revision).toBe(4);
    await expect(ul(a, id, 3)).rejects.toMatchObject({ code: "Conflict", details: { reason: "stale_revision", currentRevision: 4 } });

    const id2 = await bk(), hal = await ct(a, "Hal Moon");
    await lk(a, id2, hal, 0); expect((await lk(a, id2, hal, 1)).result.revision).toBe(1);
    await ul(a, id2, 1); expect((await ul(a, id2, 2)).result).toEqual({ bookingId: id2, customer: null, revision: 2 });
    await expect(ul(a, await bk(), 1))
      .rejects.toMatchObject({ code: "Conflict", details: { reason: "stale_revision", currentRevision: 0 } });

    const id3 = await bk(), k = randomUUID(), f = await lk(a, id3, ana, 0, k);
    await lk(a, id3, ben, 1);
    expect(await lk(a, id3, ana, 0, k)).toEqual(f);
    expect([(await sum(a, id3)).customer?.contactId, (await a.getBooking(id3)).customerRevision]).toEqual([ben, 2]);
    const id4 = await bk(), k2 = randomUUID();
    await lk(a, id4, ana, 0, k2);
    await expect(lk(a, id4, ben, 0, k2)).rejects.toBeInstanceOf(IdempotencyConflict);
    await expect(ul(a, id4, 1, k2)).rejects.toBeInstanceOf(IdempotencyConflict);
  });

  it("filters by contact, clears on contact delete and isolates tenants", async () => {
    const mia = await ct(a, "Mia Noor"), mine = await bk(), other = await bk(), web = await webBk();
    await lk(a, mine, mia, 0);
    const q = "SELECT i.id FROM intake_items i JOIN bookings b ON b.tenant_id=i.tenant_id"
      + " AND b.intake_item_id=i.id WHERE b.tenant_id=$1 AND b.id=$2";
    const [it] = await env.rows<{ id: string }>(q, [env.a, web]);
    await env.service((tx) => tx.query("UPDATE intake_items SET contact_id=$3 WHERE tenant_id=$1 AND id=$2", [env.a, it!.id, mia]));
    const ids = (await a.listBookings({ contactId: mia, limit: 50 })).items.map((e) => e.id);
    expect(ids.sort()).toEqual([mine, web].sort()); expect(ids).not.toContain(other);
    const from = new Date(Date.parse((await sum(a, mine)).startsAt) + 60_000).toISOString();
    expect((await a.listBookings({ contactId: mia, from, limit: 50 })).items.map((e) => e.id)).toContain(mine);

    const id = await bk(), nan = await ct(a, "Nan Ode");
    await lk(a, id, nan, 0);
    await env.service((tx) => tx.query("DELETE FROM crm_contacts WHERE tenant_id=$1 AND id=$2", [env.a, nan]));
    expect(await a.getBooking(id)).toMatchObject({ id, customer: null, customerRevision: 2 });
    expect((await sum(a, id)).customer).toBeNull();
    await expect(ul(a, id, 1)).rejects.toMatchObject({ code: "Conflict", details: { reason: "stale_revision", currentRevision: 2 } });

    const bCt = await ct(b, "Pat Quinn"), bBk = await bk(b, resB);
    for (const fn of [
      () => b.linkBookingContact(id, { contactId: bCt, expectedRevision: 0 }, randomUUID()),
      () => b.unlinkBookingContact(id, { expectedRevision: 1 }, randomUUID()),
      () => b.getBooking(id),
      () => b.linkBookingContact(bBk, { contactId: mia, expectedRevision: 0 }, randomUUID()),
      () => a.linkBookingContact(bBk, { contactId: mia, expectedRevision: 0 }, randomUUID()),
    ]) await expectErr(fn(), "NotFound");
    expect((await b.listBookings({ contactId: mia, limit: 50 })).items).toEqual([]);
    expect(await env.count("SELECT count(*) AS n FROM booking_contacts WHERE tenant_id=$1", [env.b])).toBe(0);
    expect(await a.getBooking(mine)).toMatchObject({ customer: { contactId: mia }, customerRevision: 1 });
    await expectErr(lk(env.session(ownerB, env.a), mine, mia, 1), "TenantDenied");
    await expectErr(env.session(ownerB, env.a).getBooking(mine), "TenantDenied");
  });

  it.each(["link", "unlink"] as const)("stale %s cannot win over concurrent contact delete", async (op) => {
    const id = await bk(), nan = await ct(a, `Nan ${op}`), ben = await ct(a, `Ben ${op}`);
    await lk(a, id, nan, 0);
    let attempt: Promise<unknown> = Promise.resolve();
    await env.service(async (tx) => {
      await tx.query("DELETE FROM crm_contacts WHERE tenant_id=$1 AND id=$2", [env.a, nan]);
      attempt = (op === "link" ? lk(a, id, ben, 1) : ul(a, id, 1)).catch((e: unknown) => e);
      for (let i = 0; i < 200; i += 1) {
        if ((await tx.query("SELECT 1 FROM pg_locks WHERE NOT granted AND locktype='transactionid'")).rowCount) break;
        await new Promise((r) => setTimeout(r, 25));
      }
    });
    expect(await attempt).toMatchObject({ code: "Conflict", details: { reason: "stale_revision", currentRevision: 2 } });
    expect(await a.getBooking(id)).toMatchObject({ customer: null, customerRevision: 2 });
  });
});
