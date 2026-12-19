// booking-customer.md BC-3..BC-6, BC-10 over HTTP as zs_runtime.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bookingContactOutputSchema, bookingDetailSchema, bookingPageSchema, createBookingOutputSchema } from "@zs/contracts";
import { api, expectErr } from "./api-test-kit.js";
import { createApiHarness, signedInMember, type ApiHarness, type MemberSetup } from "./helpers.js";
let h: ApiHarness;
let staff: MemberSetup;
beforeAll(async () => { h = await createApiHarness(); staff = await signedInMember(h.database, h.fixture, h.a.tenantId, "staff"); });
afterAll(async () => { await h?.close(); });
const book = async (c: ReturnType<typeof api>, startsAt: string) =>
  createBookingOutputSchema.parse((await c.post("/v1/booking/bookings", { resourceId: h.a.resourceId, startsAt })).body).result.id;
const contact = async (c: ReturnType<typeof api>, displayName: string) =>
  ((await c.post("/v1/crm/contacts", { displayName, email: `${randomUUID().slice(0, 8)}@example.com` })).body).result.contact.id as string;

describe("booking customer link over HTTP", () => {
  it("links/lists/filters as staff, enforces CAS + replay across unlink/relink, validates 400, hides from B", async () => {
    const [a, s, b] = [api(h.app, h.a.token), api(h.app, staff.token), api(h.app, h.b.token)];
    const id = await book(s, "2026-10-19T10:00:00.000Z");
    const ana = await contact(s, "Ana Ruiz");
    expect(bookingDetailSchema.parse((await s.get(`/v1/booking/bookings/${id}`)).body))
      .toMatchObject({ customer: null, customerRevision: 0 });
    const linked = await s.post(`/v1/booking/bookings/${id}/contact/link`, { contactId: ana, expectedRevision: 0 });
    expect(bookingContactOutputSchema.parse(linked.body).result)
      .toEqual({ bookingId: id, customer: { contactId: ana, name: "Ana Ruiz", status: "linked" }, revision: 1 });
    expect(bookingPageSchema.parse((await s.get("/v1/booking/bookings?limit=100")).body).items.find((i) => i.id === id)?.customer)
      .toEqual({ contactId: ana, name: "Ana Ruiz", status: "linked" });
    expect(bookingDetailSchema.parse((await s.get(`/v1/booking/bookings/${id}`)).body))
      .toMatchObject({ customer: { name: "Ana Ruiz" }, customerRevision: 1 });
    expect(bookingPageSchema.parse((await s.get(`/v1/booking/bookings?contactId=${ana}&limit=100`)).body).items.map((i) => i.id))
      .toEqual([id]);
    const id2 = await book(a, "2026-10-19T11:00:00.000Z");
    const [a2, b2] = [await contact(a, "Ana R"), await contact(a, "Ben O")];
    const key = randomUUID();
    const first = await a.post(`/v1/booking/bookings/${id2}/contact/link`, { contactId: a2, expectedRevision: 0 }, { key });
    expect(await a.post(`/v1/booking/bookings/${id2}/contact/link`, { contactId: a2, expectedRevision: 0 }, { key }))
      .toMatchObject({ status: 200, body: first.body });
    expectErr(await a.post(`/v1/booking/bookings/${id2}/contact/link`, { contactId: b2, expectedRevision: 0 }),
      409, "Conflict", { reason: "stale_revision", currentRevision: 1 });
    expectErr(await a.post(`/v1/booking/bookings/${id2}/contact/unlink`, { expectedRevision: 0 }),
      409, "Conflict", { reason: "stale_revision", currentRevision: 1 });
    expect(bookingContactOutputSchema.parse(
      (await a.post(`/v1/booking/bookings/${id2}/contact/unlink`, { expectedRevision: 1 })).body).result)
      .toEqual({ bookingId: id2, customer: null, revision: 2 });
    expect(bookingDetailSchema.parse((await a.get(`/v1/booking/bookings/${id2}`)).body))
      .toMatchObject({ customer: null, customerRevision: 2 });
    expect((await a.post(`/v1/booking/bookings/${id2}/contact/link`, { contactId: b2, expectedRevision: 1 })).status).toBe(409);
    expect((await a.post(`/v1/booking/bookings/${id2}/contact/link`, { contactId: b2, expectedRevision: 2 })).status).toBe(200);
    const id3 = await book(a, "2026-10-19T13:00:00.000Z");
    const c3 = await contact(a, "Body Ana");
    for (const res of [await a.post(`/v1/booking/bookings/${id3}/contact/link`, { contactId: c3, expectedRevision: 0 }, { key: null }),
      await a.post(`/v1/booking/bookings/${id3}/contact/link`, { contactId: c3 }),
      await a.post(`/v1/booking/bookings/${id3}/contact/link`, { contactId: c3, expectedRevision: 0, bookingId: id3 }),
      await a.post(`/v1/booking/bookings/${id3}/contact/unlink`, { expectedRevision: -1 }),
      await a.post("/v1/booking/bookings/not-an-id/contact/link", { contactId: c3, expectedRevision: 0 }),]) expect(res.status).toBe(400);
    expect((await a.post(`/v1/booking/bookings/${id3}/contact/link`, { contactId: c3, expectedRevision: 0 })).status).toBe(200);
    const bContact = await contact(b, "Tenant B Bea");
    for (const res of [await b.post(`/v1/booking/bookings/${id3}/contact/link`, { contactId: bContact, expectedRevision: 0 }),
      await b.post(`/v1/booking/bookings/${id3}/contact/unlink`, { expectedRevision: 1 }),
      await b.get(`/v1/booking/bookings/${id3}`),]) expectErr(res, 404, "NotFound");
    expect(bookingPageSchema.parse((await b.get(`/v1/booking/bookings?contactId=${c3}&limit=100`)).body).items).toEqual([]);
    expect(bookingDetailSchema.parse((await a.get(`/v1/booking/bookings/${id3}`)).body))
      .toMatchObject({ customer: { contactId: c3 }, customerRevision: 1 });
  });
});
