// Server-side read filters and cursor paging (audit W4/W8).
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { apiErrorBodySchema, bookingPageSchema, contactPageSchema, contactRecordSchema, dealPageSchema } from "@zs/contracts";
import { call, contactAndDeal, createApiHarness, type ApiHarness } from "./helpers.js";

let h: ApiHarness;
const HISTORY = 2_100, HOUR = 3_600_000, CURRENT = "2027-03-01T10:00:00.000Z";
const B = "/v1/booking/bookings", CT = "/v1/crm/contacts", D = "/v1/crm/deals";
const get = (p: string, tok = h.a.token) => call(h.app, "GET", p, { token: tok });
const getB = async (q: string, tok?: string) => bookingPageSchema.parse((await get(`${B}${q}`, tok)).body);
const getC = async (q: string, tok?: string) => contactPageSchema.parse((await get(`${CT}${q}`, tok)).body);
const getD = async (q: string, tok?: string) => dealPageSchema.parse((await get(`${D}${q}`, tok)).body);
const ids = (p: { items: { id: string }[] }) => p.items.map((i) => i.id);
const expectErr = (r: { status: number; body: unknown }, s: number, code: string) =>
  expect([r.status, apiErrorBodySchema.parse(r.body).error.code]).toEqual([s, code]);

beforeAll(async () => {
  h = await createApiHarness();
  await h.fixture.service(async (tx) => {
    const start = Date.parse("2026-01-01T00:00:00.000Z");
    const starts = [...Array.from({ length: HISTORY }, (_, i) => new Date(start + i * HOUR).toISOString()), CURRENT];
    await tx.query(
      `INSERT INTO bookings (tenant_id,id,resource_id,starts_at,ends_at,occupied_starts_at,occupied_ends_at,created_at)
       SELECT $1, gen_random_uuid(), $2, s, s + interval '1 hour', s, s + interval '1 hour', s FROM unnest($3::timestamptz[]) AS s`,
      [h.a.tenantId, h.a.resourceId, starts]);
    await tx.query(
      `INSERT INTO crm_contacts (tenant_id,id,display_name,normalized_email,e164_phone,created_at,updated_at)
       SELECT $1, gen_random_uuid(), 'Customer ' || n, 'customer' || n || '@example.com', NULL,
              timestamptz '2026-02-01' + n * interval '1 minute', timestamptz '2026-02-01' + n * interval '1 minute'
         FROM generate_series(1, $2::int) AS n`, [h.a.tenantId, HISTORY]);
    await tx.query(
      `INSERT INTO crm_contacts (tenant_id,id,display_name,normalized_email,e164_phone,created_at,updated_at)
       VALUES ($1, gen_random_uuid(), 'Zelda 100% O_Brien', 'zelda@example.com', '+12025550142', '2026-01-01', '2026-01-01')`,
      [h.a.tenantId]);
  });
}, 60_000);
afterAll(async () => { await h?.close(); });

describe("ranges, searches and contact/deal filters", () => {
  it("filters booking ranges, contact searches/ids, single contact, deals by contact, and isolates tenants", async () => {
    const day = await getB(`?resourceId=${h.a.resourceId}&from=2027-03-01T00:00:00.000Z&to=2027-03-02T00:00:00.000Z`);
    expect([day.items.map((i) => i.startsAt), day.nextOffset]).toEqual([[CURRENT], null]);
    expect((await getB("?from=2026-01-01T00:30:00.000Z&to=2026-01-01T01:00:00.000Z")).items.map((i) => i.startsAt))
      .toEqual(["2026-01-01T00:00:00.000Z"]);
    expect((await getB("?from=2027-01-01T00:00:00.000Z")).items.map((i) => i.startsAt)).toEqual([CURRENT]);
    const bef = await getB("?to=2026-01-01T03:00:00.000Z&limit=2");
    expect([bef.items.length, bef.nextOffset]).toEqual([2, 2]);
    for (const q of ["from=2027-03-02T00:00:00.000Z&to=2027-03-01T00:00:00.000Z", "from=yesterday"])
      expectErr(await get(`${B}?${q}`), 400, "ValidationFailed");
    expect((await getB("?from=2027-03-01T00:00:00.000Z", h.b.token)).items).toEqual([]);

    const names = async (q: string) => (await getC(`?search=${encodeURIComponent(q)}`)).items.map((i) => i.displayName);
    for (const q of ["zelda", "ZELDA@EXAMPLE", "5550142", "100%", "o_b", "_"])
      expect(await names(q), q).toEqual(["Zelda 100% O_Brien"]);
    expect(await names("no such person")).toEqual([]);
    const sorted = await getC("?search=customer&sort=name&limit=3");
    expect([sorted.items.map((i) => i.displayName), sorted.nextOffset]).toEqual([["Customer 1", "Customer 10", "Customer 100"], 3]);
    expect((await getC("?search=%20%20&limit=1")).items).toHaveLength(1);

    const listIds = ids(await getC("?limit=2"));
    expect(ids(await getC(`?ids=${listIds.join(",")}`)).sort()).toEqual([...listIds].sort());
    expect((await get(`${CT}?ids=not-an-id`)).status).toBe(400);
    expect((await get(`${CT}?ids=${Array.from({ length: 101 }, () => randomUUID()).join(",")}`)).status).toBe(400);
    expect((await getC(`?ids=${listIds.join(",")}`, h.b.token)).items).toEqual([]);

    const [first] = (await getC("?search=zelda")).items;
    expect(contactRecordSchema.parse((await get(`${CT}/${first!.id}`)).body)).toEqual(first);
    for (const [id, tok] of [[randomUUID(), h.a.token], [first!.id, h.b.token]] as const)
      expectErr(await get(`${CT}/${id}`, tok), 404, "NotFound");
    expect((await get(`${CT}/not-a-uuid`)).status).toBe(400);

    const one = await contactAndDeal(h, h.a, "owner-one@example.com");
    await contactAndDeal(h, h.a, "owner-two@example.com");
    expect(ids(await getD(`?contactId=${one.contactId}`))).toEqual([one.dealId]);
    expect((await getD(`?contactId=${one.contactId}`, h.b.token)).items).toEqual([]);
  });
});

describe("paging by cursor (W4) and dark /v1/sites", () => {
  it("keeps cursors stable across concurrent mutations, walks 2,101 rows, pages bookings, and rejects bad cursors", async () => {
    const first = await getC("?search=customer&limit=5"), before = await getC("?search=customer&limit=5&offset=5");
    await h.fixture.service((tx) => tx.query(
      `INSERT INTO crm_contacts (tenant_id,id,display_name,normalized_email,created_at,updated_at)
       VALUES ($1, gen_random_uuid(), 'Customer late', 'late@example.com', '2030-01-01', '2030-01-01')`, [h.a.tenantId]));
    const byCursor = await getC(`?search=customer&limit=5&cursor=${first.nextCursor}`);
    expect([ids(byCursor), byCursor.nextOffset]).toEqual([ids(before), null]);
    expect(ids(await getC("?search=customer&limit=5&offset=5"))[0]).toBe(ids(first)[4]);

    const seen: string[] = [], nm: string[] = [];
    for (let cursor: string | null = null; ; ) {
      const p = await getC(`?search=customer&sort=name&limit=100${cursor ? `&cursor=${cursor}` : ""}`);
      seen.push(...ids(p)); nm.push(...p.items.map((i) => (i.displayName ?? "").toLowerCase()));
      if (!(cursor = p.nextCursor)) break;
    }
    expect([seen.length, new Set(seen).size, nm]).toEqual([HISTORY + 1, seen.length, [...nm].sort()]);

    const made = await Promise.all([1, 2, 3, 4].map((n) => contactAndDeal(h, h.a, `cursor-deal-${n}@example.com`)));
    await h.fixture.service((tx) => tx.query(
      `UPDATE crm_deals SET updated_at = timestamptz '2028-01-01' - (array_position($2::uuid[], id) * interval '1 second')
        WHERE tenant_id = $1 AND id = ANY($2::uuid[])`, [h.a.tenantId, made.map((m) => m.dealId)]));
    const d1 = await getD(`?pipelineId=${h.a.pipelineId}&limit=2`);
    expect(ids(d1)).toEqual([made[0]!.dealId, made[1]!.dealId]);
    await h.fixture.service((tx) => tx.query(
      "UPDATE crm_deals SET updated_at = timestamptz '2028-06-01' WHERE tenant_id = $1 AND id = $2", [h.a.tenantId, made[3]!.dealId]));
    const dNext = await getD(`?pipelineId=${h.a.pipelineId}&limit=2&cursor=${d1.nextCursor}`);
    expect([ids(dNext)[0], ids(dNext).includes(made[1]!.dealId)]).toEqual([made[2]!.dealId, false]);
    expect(ids(await getD(`?pipelineId=${h.a.pipelineId}&limit=2&offset=2`))[0]).toBe(made[1]!.dealId);

    const starts: string[] = []; let pages = 0;
    for (let cursor: string | null = null; ; ) {
      const p = await getB(`?from=2026-01-01T00:30:00.000Z&to=2026-01-01T05:00:00.000Z&limit=2${cursor ? `&cursor=${cursor}` : ""}`);
      starts.push(...p.items.map((i) => i.startsAt)); pages += 1;
      if (!(cursor = p.nextCursor)) break;
    }
    expect([pages, starts]).toEqual([3, [0, 1, 2, 3, 4].map((hr) => `2026-01-01T0${hr}:00:00.000Z`)]);
    const open = await getB("?to=2026-01-01T03:00:00.000Z&limit=2");
    const rest = await getB(`?to=2026-01-01T03:00:00.000Z&limit=2&cursor=${open.nextCursor}`);
    expect([rest.items.map((i) => i.startsAt), rest.nextCursor]).toEqual([["2026-01-01T02:00:00.000Z"], null]);

    const c = (await getC("?limit=1")).nextCursor;
    const f = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
    for (const q of [
      `${D}?cursor=${c}`, `${CT}?sort=name&cursor=${c}`, `${CT}?cursor=${c}&offset=1`, `${CT}?cursor=not-base64-json`,
      `${CT}?cursor=${f(["contacts.recent", "1; DROP TABLE x", randomUUID()])}`,
      `${CT}?sort=name&cursor=${f(["contacts.name", "a\u0000b", randomUUID()])}`,
      `${CT}?cursor=${f(["contacts.recent", "1", "not-a-uuid"])}`, `${CT}?cursor=has+plus`,
    ]) expectErr(await get(q), 400, "ValidationFailed");

    expect((await get("/v1/sites")).status).toBe(404);
    expect((await call(h.app, "POST", "/v1/sites", { token: h.a.token, key: randomUUID(), body: { name: "Main site" } })).status).toBe(404);
    expect(await h.fixture.service(
      async (tx) => (await tx.query("SELECT 1 FROM sites WHERE tenant_id=$1", [h.a.tenantId])).rowCount,
    )).toBe(0);
  });
});
