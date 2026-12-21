import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { apiErrorBodySchema, bookingPageSchema, contactPageSchema, createBookingOutputSchema, dealPageSchema } from "@zs/contracts";
import { contactAndDeal } from "./helpers.js";
import { call, expectErr, oc, useHarness } from "./setup/t11-helpers.js";

let aDeal: { contactId: string; dealId: string }, bDeal: { contactId: string; dealId: string };
const getH = useHarness(undefined, async (h) => {
  [aDeal, bDeal] = [await contactAndDeal(h, h.a, "a@example.com"), await contactAndDeal(h, h.b, "b@example.com")];
  for (const t of [h.a, h.b])
    expect((await call(h.app, "POST", "/v1/booking/bookings",
      { token: t.token, key: randomUUID(), body: { resourceId: t.resourceId, startsAt: "2026-10-19T09:00:00.000Z" } })).status).toBe(201);
});

describe("two-tenant denial over HTTP under the runtime role", () => {
  it("isolates lists, denies foreign moves/attaches/resources (403), and scopes idempotency keys", async () => {
    const h = getH();
    for (const [t, own] of [[h.a, aDeal], [h.b, bDeal]] as const) {
      const [contacts, deals, bookings] = [
        contactPageSchema.parse((await call(h.app, "GET", "/v1/crm/contacts", { token: t.token })).body),
        dealPageSchema.parse((await call(h.app, "GET", "/v1/crm/deals", { token: t.token })).body),
        bookingPageSchema.parse((await call(h.app, "GET", "/v1/booking/bookings", { token: t.token })).body),
      ];
      expect([contacts.items.map((i) => i.id), deals.items.map((i) => i.id), bookings.items.length])
        .toEqual([[own.contactId], [own.dealId], 1]);
      for (const item of [...contacts.items, ...deals.items, ...bookings.items]) expect(item.tenantId).toBe(t.tenantId);
    }

    expectErr(await call(h.app, "POST", `/v1/crm/deals/${aDeal.dealId}/stage`, {
      token: h.b.token, key: randomUUID(), body: { pipelineId: h.a.pipelineId, stageId: h.a.stages[1], expectedRevision: 1 },
    }), 403, "Forbidden");
    expect([dealPageSchema.parse((await call(h.app, "GET", "/v1/crm/deals", { token: h.a.token })).body).items[0],
      (await call(h.app, "POST", "/v1/crm/deals", { token: h.b.token, key: randomUUID(),
        body: { contactId: aDeal.contactId, pipelineId: h.b.pipelineId, stageId: h.b.stages[0], title: "Steal" } })).status])
      .toEqual([oc({ id: aDeal.dealId, stageId: h.a.stages[0], revision: 1 }), 403]);
    for (const send of [
      (resourceId: string) => call(h.app, "POST", "/v1/booking/bookings",
        { token: h.b.token, key: randomUUID(), body: { resourceId, startsAt: "2026-10-19T11:00:00.000Z" } }),
      (resourceId: string) => call(h.app, "GET",
        `/v1/booking/slots?resourceId=${resourceId}&from=2026-10-19T09:00:00.000Z&to=2026-10-19T17:00:00.000Z`, { token: h.b.token }),
    ]) {
      const [foreign, unknown] = [await send(h.a.resourceId), await send(randomUUID())];
      expect([foreign.status, unknown.status, apiErrorBodySchema.parse(foreign.body)])
        .toEqual([403, 403, apiErrorBodySchema.parse(unknown.body)]);
    }

    const [k1, b1, k2, startsAt] = [randomUUID(), { resourceId: h.a.resourceId, startsAt: "2026-10-19T13:00:00.000Z" },
      randomUUID(), "2026-10-19T14:00:00.000Z"];
    expect([(await call(h.app, "POST", "/v1/booking/bookings", { token: h.a.token, key: k1, body: b1 })).status,
      (await call(h.app, "POST", "/v1/booking/bookings", { token: h.b.token, key: k1, body: b1 })).status]).toEqual([201, 403]);
    const [asA, asB] = [
      await call(h.app, "POST", "/v1/booking/bookings", { token: h.a.token, key: k2, body: { resourceId: h.a.resourceId, startsAt } }),
      await call(h.app, "POST", "/v1/booking/bookings", { token: h.b.token, key: k2, body: { resourceId: h.b.resourceId, startsAt } }),
    ];
    const [a, b] = [createBookingOutputSchema.parse(asA.body), createBookingOutputSchema.parse(asB.body)];
    const bPage = bookingPageSchema.parse((await call(h.app, "GET", "/v1/booking/bookings", { token: h.b.token })).body);
    const ids = bPage.items.map((i) => i.id);
    expect([asA.status, asB.status, b.result, b.actionId === a.actionId, b.result.id === a.result.id,
      ids.includes(b.result.id), ids.includes(a.result.id)])
      .toEqual([201, 201, oc({ tenantId: h.b.tenantId, resourceId: h.b.resourceId, startsAt }), false, false, true, false]);
  });
});
