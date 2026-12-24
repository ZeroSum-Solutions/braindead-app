// inbox-home.md H-2..H-6 over HTTP with exact injected clock boundaries.
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { homeBriefingSchema, homeResultsSchema, openBriefingOutputSchema } from "@zs/contracts";
import { signDevToken } from "../src/dev-token.js";
import { call, contactAndDeal, KEY_SECRET, provisionPage, SECRET, signedInMember,
  type MemberSetup, type TenantSetup } from "./helpers.js";
import { expectErr, useApi } from "./helpers-t09.js";

let now = Date.parse("2026-10-12T15:00:00.000Z");
const clock = { now: () => new Date(now) };
const api = useApi({ clock, publicIntake: { keySecrets: { current: KEY_SECRET }, clientIp: { header: "x-real-ip" } } });
let staff: MemberSetup;
beforeAll(async () => { staff = await signedInMember(api.h.database, api.h.fixture, api.h.a.tenantId, "staff"); });
const tokOf = (m: Pick<MemberSetup, "tenantId" | "actorId" | "sessionId">) => signDevToken(SECRET, m, clock, 3600);
const home = async (token: string, q = "") => {
  const r = await call(api.h.app, "GET", `/v1/home/results${q}`, { token });
  expect(r.status, JSON.stringify(r.body)).toBe(200); return homeResultsSchema.parse(r.body);
};
const wonDeal = async (t: TenantSetup, token: string, email: string, amountMinor: number, currency: string, leadSource: string | null) => {
  const { dealId } = await contactAndDeal(api.h, { ...t, token }, email);
  expect([(await call(api.h.app, "POST", `/v1/crm/deals/${dealId}/details`, { token, key: randomUUID(),
    body: { expectedRevision: 1, value: { amountMinor, currency }, leadSource } })).status,
  (await call(api.h.app, "POST", `/v1/crm/deals/${dealId}/stage`, { token, key: randomUUID(),
    body: { pipelineId: t.pipelineId, stageId: t.stages[1], expectedRevision: 2 } })).status]).toEqual([200, 200]);
};
describe("GET /v1/home/results", () => {
  it("reports UTC/NY/Sunday comparisons, denies staff (H-5), isolates tenant B, validates queries", async () => {
    const { app, a, b } = api.h; const pageKey = (await provisionPage(api.h, a)).key; const t1 = await tokOf(a);
    await wonDeal(a, t1, "last-week@example.com", 200_000, "USD", "referral");
    expect((await call(app, "POST", "/v1/booking/bookings", { token: t1, key: randomUUID(),
      body: { resourceId: a.resourceId, startsAt: "2026-10-12T16:00:00.000Z" } })).status).toBe(201);
    now = Date.parse("2026-10-16T12:00:00.000Z"); await wonDeal(a, await tokOf(a), "friday@example.com", 999, "USD", "phone");
    now = Date.parse("2026-10-21T12:00:00.000Z");
    const [t3, email] = [await tokOf(a), `website.${randomUUID().slice(0, 8)}@example.com`];
    expect((await call(app, "POST", `/public/v1/pages/${pageKey}/requests`, { key: randomUUID(), headers: { "X-Real-IP": "203.0.113.7" },
      body: { resourceId: a.resourceId, startsAt: "2026-10-26T09:00:00.000Z", name: "Callum Avery", email, phone: null,
        notes: "Looking at engagement rings", consent: { email: false, sms: false }, disclosureVersion: "v1",
        channel: "booking_page", website: "" } })).status).toBe(201);
    await wonDeal(a, t3, email, 150_000, "USD", "website"); await wonDeal(a, t3, email, 50_000, "EUR", null);
    const counts = {
      leads: { thisWeek: 1, lastWeek: 1, bySource: [{ source: "website", thisWeek: 1, lastWeek: 0 },
        { source: "manual", thisWeek: 0, lastWeek: 1 }] },
      bookings: { thisWeek: 1, lastWeek: 1, bySource: [{ source: "website", thisWeek: 1, lastWeek: 0 },
        { source: "owner", thisWeek: 0, lastWeek: 1 }] }, wonDeals: { thisWeek: 2, lastWeek: 1 },
      revenue: [{ currency: "USD", thisWeek: 150_000, lastWeek: 200_000, bySource: [{ source: "website", thisWeek: 150_000, lastWeek: 0 },
        { source: "referral", thisWeek: 0, lastWeek: 200_000 }] },
      { currency: "EUR", thisWeek: 50_000, lastWeek: 0, bySource: [{ source: "unset", thisWeek: 50_000, lastWeek: 0 }] }],
    };
    expect([await home(t3), await home(t3, "?zone=America/New_York"), await home(t3, "?weekStart=sunday")]).toEqual([
      { zone: "UTC", weekStart: "monday", thisWeek: { from: "2026-10-19T00:00:00.000Z", to: "2026-10-26T00:00:00.000Z" },
        lastWeek: { from: "2026-10-12T00:00:00.000Z", to: "2026-10-14T12:00:00.000Z" }, ...counts },
      { zone: "America/New_York", weekStart: "monday", thisWeek: { from: "2026-10-19T04:00:00.000Z", to: "2026-10-26T04:00:00.000Z" },
        lastWeek: { from: "2026-10-12T04:00:00.000Z", to: "2026-10-14T12:00:00.000Z" }, ...counts },
      { zone: "UTC", weekStart: "sunday", thisWeek: { from: "2026-10-18T00:00:00.000Z", to: "2026-10-25T00:00:00.000Z" },
        lastWeek: { from: "2026-10-11T00:00:00.000Z", to: "2026-10-14T12:00:00.000Z" }, ...counts }]);
    expectErr(await call(app, "GET", "/v1/home/results", { token: await tokOf(staff) }), 403, "Forbidden");
    expect(await home(await tokOf(b))).toMatchObject({ leads: { thisWeek: 0, lastWeek: 0 }, bookings: { thisWeek: 0, lastWeek: 0 },
      wonDeals: { thisWeek: 0, lastWeek: 0 }, revenue: [] });
    for (const q of ["?zone=Mars/Olympus", "?weekStart=friday", "?tenantId=x"])
      expectErr(await call(app, "GET", `/v1/home/results${q}`, { token: t3 }), 400, "ValidationFailed");
  });
});
describe("GET /v1/home/briefing", () => {
  it("answers owners and staff in their zone, opens with a key, and isolates tenant B (H-9, H-10)", async () => {
    const { app, a, b } = api.h; now = Date.parse("2026-11-20T08:00:00.000Z");
    const get = async (token: string, q = "") => {
      const r = await call(app, "GET", `/v1/home/briefing${q}`, { token });
      expect(r.status, JSON.stringify(r.body)).toBe(200); return homeBriefingSchema.parse(r.body);
    };
    const [t, st, tb] = [await tokOf(a), await tokOf(staff), await tokOf(b)];
    expect((await call(app, "POST", "/v1/crm/contacts", { token: t, key: randomUUID(),
      body: { displayName: "Ines", email: `ines.${randomUUID().slice(0, 8)}@example.com` } })).status).toBe(201);
    const mine = await get(t, "?zone=America/New_York"), leads = { kind: "new_leads", seat: null, count: 1, text: "1 new lead.", target: "customers" };
    expect(mine).toMatchObject({ zone: "America/New_York", asOf: "2026-11-20T08:00:00.000Z", since: "2026-11-19T08:00:00.000Z", opened: false });
    expect(mine.lines).toContainEqual(leads); expect((await get(st)).lines).toContainEqual(leads);
    expect((await get(tb)).lines).toEqual([]);
    const open = (key?: string, body: unknown = { asOf: mine.asOf }) =>
      call(app, "POST", "/v1/home/briefing/open", { token: t, body, ...(key ? { key } : {}) });
    expectErr(await open(), 400, "ValidationFailed"); expectErr(await open(randomUUID(), { asOf: "today" }), 400, "ValidationFailed");
    const done = await open(randomUUID()); expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(openBriefingOutputSchema.parse(done.body).result).toEqual({ openedAt: mine.asOf, since: mine.since });
    expect([(await get(t)).opened, (await get(st)).opened]).toEqual([true, false]);
    expectErr(await call(app, "GET", "/v1/home/briefing?zone=Mars/Olympus", { token: t }), 400, "ValidationFailed");
    expect((await call(app, "GET", "/v1/home/briefing")).status).toBe(401);
  });
});
