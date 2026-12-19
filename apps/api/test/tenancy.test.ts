import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { apiErrorBodySchema, bookingPageSchema, contactPageSchema, createBookingOutputSchema, dealPageSchema } from "@zs/contracts";
import { call, contactAndDeal, createApiHarness, type ApiHarness } from "./helpers.js";
import { expectErr } from "./setup/t11-helpers.js";

let h: ApiHarness, aDeal: { contactId: string; dealId: string }, bDeal: { contactId: string; dealId: string };
beforeAll(async () => {
  h = await createApiHarness();
  [aDeal, bDeal] = [await contactAndDeal(h, h.a, "a@example.com"), await contactAndDeal(h, h.b, "b@example.com")];
  for (const t of [h.a, h.b])
    expect((await call(h.app, "POST", "/v1/booking/bookings", {
      token: t.token, key: randomUUID(), body: { resourceId: t.resourceId, startsAt: "2026-10-19T09:00:00.000Z" },
    })).status).toBe(201);
});
afterAll(async () => { await h?.close(); });

// Every request runs as zs_runtime (authenticated) through ScopedDatabase; RLS does the denial.
describe("two-tenant denial over HTTP under the runtime role", () => {
  it("lists only the caller's contacts, deals and bookings", async () => {
    for (const [t, own] of [[h.a, aDeal], [h.b, bDeal]] as const) {
      const contacts = contactPageSchema.parse((await call(h.app, "GET", "/v1/crm/contacts", { token: t.token })).body);
      const deals = dealPageSchema.parse((await call(h.app, "GET", "/v1/crm/deals", { token: t.token })).body);
      const bookings = bookingPageSchema.parse((await call(h.app, "GET", "/v1/booking/bookings", { token: t.token })).body);
      expect([contacts.items.map((i) => i.id), deals.items.map((i) => i.id), bookings.items.length])
        .toEqual([[own.contactId], [own.dealId], 1]);
      for (const item of [...contacts.items, ...deals.items, ...bookings.items]) expect(item.tenantId).toBe(t.tenantId);
    }
  });
  it("denies foreign deal move/contact attach (403) and matches foreign vs unknown resource errors (403)", async () => {
    expectErr(await call(h.app, "POST", `/v1/crm/deals/${aDeal.dealId}/stage`, {
      token: h.b.token, key: randomUUID(), body: { pipelineId: h.a.pipelineId, stageId: h.a.stages[1], expectedRevision: 1 },
    }), 403, "Forbidden");
    expect(dealPageSchema.parse((await call(h.app, "GET", "/v1/crm/deals", { token: h.a.token })).body).items[0])
      .toMatchObject({ id: aDeal.dealId, stageId: h.a.stages[0], revision: 1 });
    expect((await call(h.app, "POST", "/v1/crm/deals", {
      token: h.b.token, key: randomUUID(),
      body: { contactId: aDeal.contactId, pipelineId: h.b.pipelineId, stageId: h.b.stages[0], title: "Steal" },
    })).status).toBe(403);
    const book = (resourceId: string) => call(h.app, "POST", "/v1/booking/bookings",
      { token: h.b.token, key: randomUUID(), body: { resourceId, startsAt: "2026-10-19T11:00:00.000Z" } });
    const slots = (resourceId: string) => call(h.app, "GET",
      `/v1/booking/slots?resourceId=${resourceId}&from=2026-10-19T09:00:00.000Z&to=2026-10-19T17:00:00.000Z`, { token: h.b.token });
    for (const send of [book, slots]) {
      const [foreign, unknown] = [await send(h.a.resourceId), await send(randomUUID())];
      expect([foreign.status, unknown.status, apiErrorBodySchema.parse(foreign.body)])
        .toEqual([403, 403, apiErrorBodySchema.parse(unknown.body)]);
    }
  });
  it("denies foreign idempotency key replay (403) and isolates same key on own resource", async () => {
    const [k1, b1] = [randomUUID(), { resourceId: h.a.resourceId, startsAt: "2026-10-19T13:00:00.000Z" }];
    expect((await call(h.app, "POST", "/v1/booking/bookings", { token: h.a.token, key: k1, body: b1 })).status).toBe(201);
    expect((await call(h.app, "POST", "/v1/booking/bookings", { token: h.b.token, key: k1, body: b1 })).status).toBe(403);
    const [k2, startsAt] = [randomUUID(), "2026-10-19T14:00:00.000Z"];
    const asA = await call(h.app, "POST", "/v1/booking/bookings",
      { token: h.a.token, key: k2, body: { resourceId: h.a.resourceId, startsAt } });
    const asB = await call(h.app, "POST", "/v1/booking/bookings",
      { token: h.b.token, key: k2, body: { resourceId: h.b.resourceId, startsAt } });
    expect([asA.status, asB.status]).toEqual([201, 201]);
    const [a, b] = [createBookingOutputSchema.parse(asA.body), createBookingOutputSchema.parse(asB.body)];
    expect(b.result).toMatchObject({ tenantId: h.b.tenantId, resourceId: h.b.resourceId, startsAt });
    expect([b.actionId === a.actionId, b.result.id === a.result.id]).toEqual([false, false]);
    const ids = bookingPageSchema.parse((await call(h.app, "GET", "/v1/booking/bookings", { token: h.b.token })).body)
      .items.map((i) => i.id);
    expect([ids.includes(b.result.id), ids.includes(a.result.id)]).toEqual([true, false]);
  });
});
