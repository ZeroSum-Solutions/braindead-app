// M3c Home (H-1..H-5, H-8): week ranges across DST, results under zs_runtime, C-14 details, won date.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CURRENCY_CODES, dealPageSchema, homeResultsSchema, type StageOutcome } from "@zs/contracts";
import { createPublicSession } from "../src/edge/public-session.js";
import { mapError } from "../src/edge/errors.js";
import { firstInstantAtOrAfter, weekRanges } from "../src/home/week.js";
import { catchActionError, createTestEnv, expectErr, type TestEnv } from "./kit.js";

const iso = (n: number) => new Date(n).toISOString();
const z = (s: string) => `${s}.000Z`;
const NY = "America/New_York", HAV = "America/Havana", SAN = "America/Santiago";
const ranges = (now: string, zone: string, start: "monday" | "sunday") => {
  const { thisWeek: t, lastWeek: l } = weekRanges(Date.parse(now), zone, start);
  return [[iso(t.from), iso(t.to)], [iso(l.from), iso(l.to)]];
};

describe("firstInstantAtOrAfter & weekRanges (H-3)", () => {
  it.each([
    ["UTC", "2026-10-20T09:00:00", "2026-10-20T09:00:00"], [NY, "2026-10-20T09:00:00", "2026-10-20T13:00:00"],
    [NY, "2026-12-20T09:00:00", "2026-12-20T14:00:00"], [NY, "2026-11-01T01:30:00", "2026-11-01T05:30:00"],
    [HAV, "2026-11-01T00:00:00", "2026-11-01T04:00:00"], [NY, "2026-03-08T02:30:00", "2026-03-08T07:00:00"],
    [NY, "2026-03-08T03:00:00", "2026-03-08T07:00:00"], [SAN, "2026-09-06T00:00:00", "2026-09-06T04:00:00"],
    [HAV, "2026-03-08T00:00:00", "2026-03-08T05:00:00"],
  ])("maps %s %s -> %s", (zone, local, expected) => {
    expect(iso(firstInstantAtOrAfter(zone, Date.parse(z(local))))).toBe(z(expected));
  });

  it("matches Intl skipped midnights and computes DST/week-start ranges", () => {
    const fmt = (zone: string, at: string) => new Intl.DateTimeFormat("en-CA", {
      timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    }).format(new Date(at));
    expect([fmt(SAN, z("2026-09-06T03:59:00")), fmt(SAN, z("2026-09-06T04:00:00")),
      fmt(HAV, z("2026-03-08T04:59:00")), fmt(HAV, z("2026-03-08T05:00:00"))])
      .toEqual(["2026-09-05, 23:59", "2026-09-06, 01:00", "2026-03-07, 23:59", "2026-03-08, 01:00"]);
    const cases: [string, string, "monday" | "sunday", string, string, string, string][] = [
      ["2026-10-21T15:30:00", "UTC", "monday", "2026-10-19T00:00:00", "2026-10-26T00:00:00", "2026-10-12T00:00:00", "2026-10-14T15:30:00"],
      ["2026-10-21T15:30:00", "UTC", "sunday", "2026-10-18T00:00:00", "2026-10-25T00:00:00", "2026-10-11T00:00:00", "2026-10-14T15:30:00"],
      ["2026-10-25T10:00:00", "UTC", "monday", "2026-10-19T00:00:00", "2026-10-26T00:00:00", "2026-10-12T00:00:00", "2026-10-18T10:00:00"],
      ["2026-10-25T10:00:00", "UTC", "sunday", "2026-10-25T00:00:00", "2026-11-01T00:00:00", "2026-10-18T00:00:00", "2026-10-18T10:00:00"],
      ["2026-10-19T00:00:00", "UTC", "monday", "2026-10-19T00:00:00", "2026-10-26T00:00:00", "2026-10-12T00:00:00", "2026-10-12T00:00:00"],
      ["2026-11-04T15:00:00", NY, "monday", "2026-11-02T05:00:00", "2026-11-09T05:00:00", "2026-10-26T04:00:00", "2026-10-28T14:00:00"],
      ["2026-11-04T15:00:00", NY, "sunday", "2026-11-01T04:00:00", "2026-11-08T05:00:00", "2026-10-25T04:00:00", "2026-10-28T14:00:00"],
      ["2026-11-01T12:00:00", NY, "monday", "2026-10-26T04:00:00", "2026-11-02T05:00:00", "2026-10-19T04:00:00", "2026-10-25T11:00:00"],
      ["2026-11-01T06:30:00", NY, "monday", "2026-10-26T04:00:00", "2026-11-02T05:00:00", "2026-10-19T04:00:00", "2026-10-25T05:30:00"],
      ["2026-03-11T16:00:00", NY, "monday", "2026-03-09T04:00:00", "2026-03-16T04:00:00", "2026-03-02T05:00:00", "2026-03-04T17:00:00"],
      ["2026-09-09T15:00:00", SAN, "sunday", "2026-09-06T04:00:00", "2026-09-13T03:00:00", "2026-08-30T04:00:00", "2026-09-02T16:00:00"],
      ["2026-03-11T16:00:00", HAV, "sunday", "2026-03-08T05:00:00", "2026-03-15T04:00:00", "2026-03-01T05:00:00", "2026-03-04T17:00:00"],
      ["2026-11-04T17:00:00", HAV, "sunday", "2026-11-01T04:00:00", "2026-11-08T05:00:00", "2026-10-25T04:00:00", "2026-10-28T16:00:00"],
    ];
    for (const [now, zone, start, tf, tt, lf, lt] of cases)
      expect(ranges(z(now), zone, start), `${now} ${zone} ${start}`).toEqual([[z(tf), z(tt)], [z(lf), z(lt)]]);
    const fall = weekRanges(Date.parse(z("2026-11-01T12:00:00")), NY, "monday").thisWeek;
    const spring = weekRanges(Date.parse(z("2026-03-08T12:00:00")), NY, "monday").thisWeek;
    expect([fall.to - fall.from, spring.to - spring.from]).toEqual([169 * 3_600_000, 167 * 3_600_000]);
  });
});

interface Seeded {
  tenantId: string; ownerId: string; resourceId: string; pageId: string; pipelineId: string;
  stages: Record<"open" | "won" | "wonAgain" | "lost", string>;
}
let env: TestEnv, A: Seeded, B: Seeded, slot = 0;

const sFor = (t: Seeded, actor = t.ownerId) => env.session(t.tenantId, actor);
const nextSlot = () =>
  `2026-12-${String(1 + Math.floor(slot / 8)).padStart(2, "0")}T${String(9 + (slot++ % 8)).padStart(2, "0")}:00:00.000Z`;
async function seed(tenantId: string): Promise<Seeded> {
  const resourceId = await env.seedResource(tenantId), pageId = await env.seedPage(tenantId, resourceId);
  const spec: [string, StageOutcome][] = [["New", "open"], ["Won", "won"], ["Paid", "won"], ["Lost", "lost"]];
  const { pipelineId, stageIds } = await env.seedPipeline(tenantId, spec);
  const [open, won, wonAgain, lost] = stageIds as [string, string, string, string];
  return { tenantId, ownerId: (await env.addMember(tenantId, "owner")).userId, resourceId, pageId, pipelineId,
    stages: { open, won, wonAgain, lost } };
}
const web = async (t: Seeded, email: string, w: string) => (env.setNow(w), (await createPublicSession(env.deps(),
  { tenantId: t.tenantId, pageId: t.pageId }).request({ resourceId: t.resourceId, startsAt: nextSlot(), name: "V", email,
  consent: { email: false, sms: false }, disclosureVersion: "v1", channel: "booking_page", website: "" }, randomUUID())).requestId);
const manual = async (t: Seeded, w: string, email = `${randomUUID()}@e.test`) =>
  (env.setNow(w), (await sFor(t).upsertContact({ displayName: "M", email }, randomUUID())).result.contact.id);
const deal = async (t: Seeded, stage: keyof Seeded["stages"] = "open", w = z("2026-10-20T12:00:00")) => {
  const contactId = await manual(t, z("2026-10-20T12:00:00"));
  env.setNow(w);
  return (await sFor(t).createDeal({ contactId, pipelineId: t.pipelineId, stageId: t.stages[stage], title: "Commission" },
    randomUUID())).result;
};
const setDet = async (t: Seeded, id: string, rev: number, value: { amountMinor: number; currency: string } | null,
  leadSource: string | null, sess = sFor(t)) =>
  (await sess.setDealDetails(id, { expectedRevision: rev, value, leadSource }, randomUUID())).result;
const move = async (t: Seeded, d: { id: string; revision: number }, stage: keyof Seeded["stages"], w: string) => (env.setNow(w),
  (await sFor(t).moveDealStage(d.id, { pipelineId: t.pipelineId, stageId: t.stages[stage], expectedRevision: d.revision },
    randomUUID())).result);
const listed = async (t: Seeded, id: string) => (await sFor(t).listDeals({ limit: 100 })).items.find((d) => d.id === id)!;
const wonDeal = async (t: Seeded, v: { amountMinor: number; currency: string } | null, src: string | null, at: string) => {
  const d = await deal(t);
  return move(t, await setDet(t, d.id, d.revision, v, src), "won", at);
};

beforeAll(async () => { env = await createTestEnv(z("2026-10-20T12:00:00")); A = await seed(env.a); B = await seed(env.b); });
afterAll(async () => { await env?.close(); });

describe("homeResults, details, won date, legacy currency (H-1..H-5, H-8)", () => {
  it("counts leads/bookings/revenue by source, isolates tenant B, and enforces defaults/roles", async () => {
    const NOW = z("2026-11-04T15:00:00");
    await web(A, "new.this@example.com", z("2026-11-03T12:00:00"));
    await web(A, "new.last@example.com", z("2026-10-27T12:00:00"));
    const linked = await manual(A, z("2026-11-02T06:00:00"), "known@example.com");
    await sFor(A).linkIntakeItem(await web(A, "known@example.com", z("2026-11-03T13:00:00")), { contactId: linked }, randomUUID());
    for (const w of ["2026-10-28T13:59:59.999Z", NOW, z("2026-10-28T14:00:00"), z("2026-10-28T14:30:00"), "2026-10-26T03:59:59.999Z"])
      await manual(A, w);
    for (const [w, s] of [[z("2026-11-04T10:00:00")], [z("2026-10-27T09:00:00")], [z("2026-10-28T15:00:00")],
      [z("2026-10-20T12:00:00"), z("2026-11-03T09:00:00")]] as [string, string?][]) {
      env.setNow(w);
      await sFor(A).createBooking({ resourceId: A.resourceId, startsAt: s ?? nextSlot() }, randomUUID());
    }
    for (const [v, src, w] of [
      [{ amountMinor: 50_000, currency: "USD" }, "website", z("2026-11-03T10:00:00")],
      [{ amountMinor: 20_000, currency: "USD" }, "referral", z("2026-11-04T09:00:00")],
      [{ amountMinor: 7_000, currency: "USD" }, "website", z("2026-10-27T10:00:00")],
      [{ amountMinor: 9_900, currency: "EUR" }, null, z("2026-11-02T08:00:00")],
      [null, "ads", z("2026-11-03T11:00:00")],
      [{ amountMinor: 100_000, currency: "USD" }, "website", z("2026-10-28T15:00:00")],
    ] as const) await wonDeal(A, v, src, w);
    const direct = await deal(A, "won", z("2026-10-27T11:00:00"));
    env.setNow(z("2026-10-27T11:00:00"));
    await setDet(A, direct.id, direct.revision, { amountMinor: 3_000, currency: "USD" }, "website");
    const open = await deal(A);
    await setDet(A, open.id, open.revision, { amountMinor: 1, currency: "USD" }, "website");
    await move(A, await wonDeal(A, { amountMinor: 444, currency: "USD" }, "phone", z("2026-11-03T12:00:00")),
      "open", z("2026-11-03T13:00:00"));
    await web(B, "b.lead@example.com", z("2026-11-03T12:00:00"));
    await manual(B, z("2026-10-27T12:00:00"));
    await wonDeal(B, { amountMinor: 999_999, currency: "USD" }, "website", z("2026-11-03T10:00:00"));

    env.setNow(NOW);
    expect(await sFor(A).homeResults({ zone: NY, weekStart: "monday" })).toEqual({
      zone: NY, weekStart: "monday",
      thisWeek: { from: z("2026-11-02T05:00:00"), to: z("2026-11-09T05:00:00") },
      lastWeek: { from: z("2026-10-26T04:00:00"), to: z("2026-10-28T14:00:00") },
      leads: { thisWeek: 3, lastWeek: 2, bySource: [{ source: "website", thisWeek: 1, lastWeek: 1 },
        { source: "manual", thisWeek: 2, lastWeek: 1 }] },
      bookings: { thisWeek: 3, lastWeek: 2, bySource: [{ source: "website", thisWeek: 2, lastWeek: 1 },
        { source: "owner", thisWeek: 1, lastWeek: 1 }] },
      wonDeals: { thisWeek: 4, lastWeek: 2 },
      revenue: [{ currency: "USD", thisWeek: 70_000, lastWeek: 10_000, bySource: [{ source: "website", thisWeek: 50_000, lastWeek: 10_000 },
        { source: "referral", thisWeek: 20_000, lastWeek: 0 }] },
      { currency: "EUR", thisWeek: 9_900, lastWeek: 0, bySource: [{ source: "unset", thisWeek: 9_900, lastWeek: 0 }] }],
    });
    env.setNow(z("2026-11-11T15:00:00"));
    const next = await sFor(A).homeResults({ zone: NY });
    expect(next.lastWeek).toEqual({ from: z("2026-11-02T05:00:00"), to: z("2026-11-04T15:00:00") });
    expect(next.leads).toMatchObject({ thisWeek: 0, lastWeek: 2 });
    expect((await sFor(B).homeResults({ zone: NY })).leads).toMatchObject({ thisWeek: 0, lastWeek: 1 });
    env.setNow(z("2026-10-21T15:30:00"));
    expect(await sFor(A).homeResults({})).toMatchObject({ zone: "UTC", weekStart: "monday",
      thisWeek: { from: z("2026-10-19T00:00:00"), to: z("2026-10-26T00:00:00") },
      lastWeek: { from: z("2026-10-12T00:00:00"), to: z("2026-10-14T15:30:00") } });
    for (const q of [{ zone: "Mars/Olympus" }, { weekStart: "friday" }, { zone: "UTC", extra: 1 }])
      expect(mapError(await expectErr(() => sFor(A).homeResults(q), "ValidationFailed")).status).toBe(400);
    const staff = (await env.addMember(A.tenantId, "staff")).userId;
    for (const actor of [staff, randomUUID(), B.ownerId]) await expectErr(sFor(A, actor).homeResults({}), "TenantDenied");
    await expect(sFor(A, staff).listBookings({})).resolves.toBeDefined();
  });

  it("handles details CAS, ISO 4217 & SQL guards, won_at lifecycle, list output and legacy currency", async () => {
    const d0 = await deal(A);
    env.setNow(z("2026-10-21T09:15:00"));
    const u = await setDet(A, d0.id, d0.revision, { amountMinor: 12_345, currency: "USD" }, "phone");
    expect(u).toMatchObject({ id: d0.id, revision: d0.revision + 1, updatedAt: z("2026-10-21T09:15:00"),
      value: { amountMinor: 12_345, currency: "USD" }, leadSource: "phone", wonAt: null, stageId: d0.stageId });
    expect(await listed(A, d0.id)).toEqual(u);
    const stale = await expectErr(setDet(A, d0.id, d0.revision, { amountMinor: 1, currency: "EUR" }, "ads"),
      "Conflict", { reason: "stale_revision", currentRevision: d0.revision + 1 });
    expect(mapError(stale).body.error.details).toEqual({ reason: "stale_revision", currentRevision: d0.revision + 1 });
    env.setNow(z("2026-10-21T09:16:00"));
    const cleared = await setDet(A, d0.id, u.revision, null, null);
    expect(cleared).toMatchObject({ revision: d0.revision + 2, value: null, leadSource: null });
    for (const [sql, err] of [
      ["UPDATE crm_deals SET value_minor=5 WHERE tenant_id=$1 AND id=$2", { code: "23514" }],
      ["UPDATE crm_deals SET value_minor=5, currency='ZZZ' WHERE tenant_id=$1 AND id=$2",
        { code: "23514", constraint: "crm_deals_currency_code" }],
      ["UPDATE crm_deals SET won_at=now() WHERE tenant_id=$1 AND id=$2", { code: "42501" }],
    ] as const) await expect(env.fixture.a.run((tx) => tx.query(sql, [A.tenantId, d0.id]))).rejects.toMatchObject(err);
    const max = await setDet(A, d0.id, cleared.revision, { amountMinor: Number.MAX_SAFE_INTEGER, currency: "JPY" }, "other");
    expect((await listed(A, d0.id)).value).toEqual({ amountMinor: Number.MAX_SAFE_INTEGER, currency: "JPY" });
    for (const body of [
      { value: { amountMinor: 100 } }, { value: { currency: "USD" } }, { value: { amountMinor: 100, currency: "usd" } },
      { value: { amountMinor: 100, currency: "USDX" } }, { value: { amountMinor: 100, currency: "ZZZ" } },
      { value: { amountMinor: 100, currency: "XXX" } }, { value: { amountMinor: -1, currency: "USD" } },
      { value: { amountMinor: 1.5, currency: "USD" } }, { value: { amountMinor: Number.MAX_SAFE_INTEGER + 1, currency: "USD" } },
      { value: null, leadSource: "billboard" }, { leadSource: null, value: undefined },
      { value: null, leadSource: null, expectedRevision: 0 },
    ]) await expectErr(() => sFor(A).setDealDetails(d0.id, { expectedRevision: max.revision, leadSource: null, ...body }, randomUUID()),
      "ValidationFailed");
    const { def } = await env.one<{ def: string }>(
      "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname='crm_deals_currency_code'");
    expect([...def.matchAll(/'([A-Z]{3})'/g)].map((m) => m[1]).sort()).toEqual([...CURRENCY_CODES].sort());
    const staff = (await env.addMember(A.tenantId, "staff")).userId;
    const done = await setDet(A, d0.id, max.revision, { amountMinor: 10, currency: "GBP" }, "walk_in", sFor(A, staff));
    expect(done.leadSource).toBe("walk_in");
    for (const sess of [sFor(A, randomUUID()), sFor(B)])
      await expectErr(setDet(A, d0.id, done.revision, null, null, sess), "TenantDenied");

    const b = await move(A, await deal(A), "won", z("2026-10-22T10:00:00"));
    const p = await move(A, b, "wonAgain", z("2026-10-23T10:00:00"));
    expect((await listed(A, b.id)).wonAt).toBe(z("2026-10-22T10:00:00"));
    const det = await setDet(A, b.id, p.revision, { amountMinor: 5, currency: "USD" }, "email");
    const open = await move(A, det, "open", z("2026-10-24T10:00:00")), openAt = (await listed(A, b.id)).wonAt;
    const rewon = await move(A, open, "won", z("2026-10-25T10:00:00")), rewonAt = (await listed(A, b.id)).wonAt;
    await move(A, rewon, "lost", z("2026-10-26T10:00:00"));
    const dWon = await deal(A, "won", z("2026-10-22T08:30:00")), dLost = await deal(A, "lost", z("2026-10-22T08:31:00"));
    expect([det.wonAt, openAt, rewonAt, (await listed(A, b.id)).wonAt, (await listed(A, dWon.id)).wonAt, (await listed(A, dLost.id)).wonAt])
      .toEqual([z("2026-10-22T10:00:00"), null, z("2026-10-25T10:00:00"), null, z("2026-10-22T08:30:00"), null]);
    const item = await wonDeal(A, { amountMinor: 2_500, currency: "CAD" }, "social", z("2026-10-22T12:00:00"));
    expect(await listed(A, item.id)).toEqual({
      id: item.id, tenantId: A.tenantId, contactId: item.contactId, pipelineId: A.pipelineId, stageId: A.stages.won,
      title: "Commission", revision: item.revision, createdAt: z("2026-10-20T12:00:00"), updatedAt: z("2026-10-22T12:00:00"),
      value: { amountMinor: 2_500, currency: "CAD" }, leadSource: "social", wonAt: z("2026-10-22T12:00:00"),
    });
    expect(await sFor(A).listPipelines()).toEqual([{ id: A.pipelineId, name: "Sales", archivedStages: [], stages: [
      { id: A.stages.open, name: "New", position: 0, outcome: "open" }, { id: A.stages.won, name: "Won", position: 1, outcome: "won" },
      { id: A.stages.wonAgain, name: "Paid", position: 2, outcome: "won" },
      { id: A.stages.lost, name: "Lost", position: 3, outcome: "lost" },
    ] }]);

    const legacy = await move(A, await deal(A), "won", z("2027-01-05T10:00:00"));
    const c = await env.database.pool.connect();
    try {
      await c.query("BEGIN");
      await c.query("ALTER TABLE crm_deals DROP CONSTRAINT crm_deals_currency_code");
      await c.query("UPDATE crm_deals SET value_minor=1234, currency='ZZZ' WHERE tenant_id=$1 AND id=$2", [A.tenantId, legacy.id]);
      await c.query(`ALTER TABLE crm_deals ADD CONSTRAINT crm_deals_currency_code ${def} NOT VALID`);
      await c.query("COMMIT");
    } finally { c.release(); }
    const page = await sFor(A).listDeals({ limit: 100 });
    expect(dealPageSchema.parse(page).items.find((x) => x.id === legacy.id)?.value).toEqual({ amountMinor: 1234, currency: "ZZZ" });
    env.setNow(z("2027-01-06T10:00:00"));
    expect(homeResultsSchema.parse(await sFor(A).homeResults({ zone: "UTC" })).revenue)
      .toEqual([expect.objectContaining({ currency: "ZZZ", thisWeek: 1234 })]);
    await expectErr(setDet(A, legacy.id, legacy.revision, { amountMinor: 1234, currency: "ZZZ" }, null), "ValidationFailed");
    expect(mapError(await catchActionError(move(A, legacy, "open", z("2027-01-06T10:01:00"))))).toEqual({
      status: 409, body: { error: expect.objectContaining({ code: "Conflict", details: { reason: "invalid_currency", currency: "ZZZ" } }) },
    });
    const fixed = await setDet(A, legacy.id, legacy.revision, { amountMinor: 1234, currency: "USD" }, null);
    expect((await move(A, fixed, "open", z("2027-01-06T10:02:00"))).revision).toBe(fixed.revision + 1);
    await env.database.pool.query("ALTER TABLE crm_deals VALIDATE CONSTRAINT crm_deals_currency_code");
  });
});
