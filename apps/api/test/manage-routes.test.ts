// Customer booking link over HTTP (booking-self-service.md BS-1, BS-4..BS-10).
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { manageRescheduleReplySchema, manageViewSchema } from "@zs/contracts";
import { signManageToken, verifyManageToken } from "@zs/core";
import { call, createApiHarness, KEY_SECRET, NOW, PREVIOUS_KEY_SECRET, PUBLIC_BASE_URL, type ApiHarness } from "./helpers.js";
import { freshPublishedPage, generousIntake, makeAddressPicker, slotAt, visitorBody } from "./manage-shared.js";

let h: ApiHarness;
beforeAll(async () => { h = await createApiHarness({ publicIntake: generousIntake() }); });
afterAll(async () => h.close());

const nextIp = makeAddressPicker("198.51.100");
const as = (ip = nextIp()) => ({ "X-Real-IP": ip });
const M = "/public/v1/manage";
const getM = (t: string, ip?: string, app = h.app) => call(app, "GET", `${M}/${t}`, { headers: as(ip) });
const postM = (t: string, act: string, body: unknown, k: string | undefined = randomUUID(), ip?: string, app = h.app) =>
  call(app, "POST", `${M}/${t}/${act}`, { ...(k ? { key: k } : {}), headers: as(ip), body });
const verifyOf = (body: string, tenantId: string) => {
  const m = /\/manage\/(zsm1_[A-Za-z0-9_-]{70})/.exec(body);
  const ref = m ? verifyManageToken({ current: KEY_SECRET }, m[1]!) : null;
  return ref?.tenantId === tenantId ? ref.bookingId : null;
};
const svc = <T>(sql: string, p: unknown[], harness = h) =>
  harness.fixture.service(async (tx) => (await tx.query<T & Record<string, unknown>>(sql, p)).rows);
const statusOf = async (id: string, harness = h) =>
  (await svc<{ status: string }>("SELECT status FROM bookings WHERE id=$1", [id], harness))[0]!.status;
async function booked(
  harness: ApiHarness, tenant: ApiHarness["a"], startsAt = slotAt(9), setup?: Awaited<ReturnType<typeof freshPublishedPage>>,
) {
  const page = setup ?? await freshPublishedPage(harness, tenant);
  const reply = await call(harness.app, "POST", `/public/v1/pages/${page.key}/requests`, {
    key: randomUUID(), headers: as(), body: visitorBody(page.resourceId, { startsAt }),
  });
  expect(reply.status).toBe(201);
  const bookingId = (await svc<{ id: string }>(
    "SELECT id FROM bookings WHERE tenant_id=$1 AND intake_item_id=$2", [tenant.tenantId, reply.body.requestId], harness))[0]!.id;
  const rows = await svc<{ payload: { body: string } }>(
    "SELECT payload FROM outbox WHERE tenant_id=$1 AND event_type='message.send_requested' ORDER BY created_at DESC LIMIT 20",
    [tenant.tenantId], harness);
  const mail = rows.find((r) => r.payload.body.includes("/manage/") && verifyOf(r.payload.body, tenant.tenantId) === bookingId);
  const token = mail ? /\/manage\/(zsm1_[A-Za-z0-9_-]{70})/.exec(mail.payload.body)![1]! : null;
  return { ...page, bookingId, startsAt, token };
}

describe("email flow, idempotency and conflict (BS-3..BS-8)", () => {
  it("reads, lists slots, moves, follows old link, cancels, and checks email base URL", async () => {
    const made = await booked(h, h.a), token = made.token!;
    expect(token).not.toBeNull();
    const mail = (await svc<{ payload: { body: string } }>(
      "SELECT payload FROM outbox WHERE tenant_id=$1 AND event_type='message.send_requested' AND payload->>'body' LIKE $2",
      [h.a.tenantId, `%${token}%`]))[0]!;
    expect(mail.payload.body).toContain(`${PUBLIC_BASE_URL}/manage/${token}`);

    const seen = await getM(token);
    expect([seen.status, seen.headers.get("cache-control")]).toEqual([200, "no-store"]);
    expect(manageViewSchema.parse(seen.body))
      .toMatchObject({ state: "confirmed", businessName: "Tenant A", startsAt: made.startsAt, canChange: true });
    expect(JSON.stringify(seen.body)).not.toMatch(/mira|haldenrowe|tenantId|contact/i);

    const slots = await call(h.app, "GET", `${M}/${token}/slots?from=${slotAt(8)}&to=${slotAt(13)}`, { headers: as() });
    expect(slots.status).toBe(200);
    expect(slots.body.slots.map((s: { startsAt: string }) => s.startsAt)).toEqual([slotAt(10), slotAt(11), slotAt(12)]);

    const moved = await postM(token, "reschedule", { startsAt: slotAt(11) });
    expect(moved.status).toBe(200);
    const reply = manageRescheduleReplySchema.parse(moved.body);
    expect(reply.view).toMatchObject({ state: "confirmed", startsAt: slotAt(11) });
    expect(await statusOf(made.bookingId)).toBe("cancelled");

    const old = await getM(token);
    expect(old.body).toMatchObject({ state: "moved", movedTo: { startsAt: slotAt(11) } });
    expect(verifyManageToken({ current: KEY_SECRET }, old.body.movedTo.token as string)?.tenantId).toBe(h.a.tenantId);

    const cancelled = await postM(reply.token, "cancel", {});
    expect(cancelled).toMatchObject({ status: 200, body: { state: "cancelled", canChange: false } });
    const after = await call(h.app, "GET", `${M}/${reply.token}/slots?from=${slotAt(8)}&to=${slotAt(13)}`, { headers: as() });
    expect(after).toMatchObject({ status: 409, body: { error: { details: { reason: "not_changeable" } } } });
  });

  it("replays key, rejects reused key with new body, and returns 409 slot_unavailable", async () => {
    const page = await freshPublishedPage(h, h.a), key = randomUUID();
    const first = await booked(h, h.a, slotAt(9), page), other = await booked(h, h.a, slotAt(10), page);
    const once = await postM(first.token!, "reschedule", { startsAt: slotAt(13) }, key);
    const twice = await postM(first.token!, "reschedule", { startsAt: slotAt(13) }, key);
    expect([once.status, twice.status, twice.body.token]).toEqual([200, 200, once.body.token]);
    expect(await postM(other.token!, "reschedule", { startsAt: slotAt(13) }))
      .toMatchObject({ status: 409, body: { error: { details: { reason: "slot_unavailable" } } } });
    expect([await statusOf(other.bookingId), (await postM(first.token!, "reschedule", { startsAt: slotAt(14) }, key)).status])
      .toEqual(["confirmed", 409]);
  });
});

describe("tokens, strict requests and static page (BS-1, BS-2, BS-9, BS-10)", () => {
  it("returns one identical 404 for forged/foreign/hand-made tokens and accepts previous secret", async () => {
    const made = await booked(h, h.a), handMade = randomUUID();
    await h.fixture.service((tx) => tx.query(
      `INSERT INTO bookings (tenant_id,id,resource_id,starts_at,ends_at,occupied_starts_at,occupied_ends_at,
         buffer_before_minutes,buffer_after_minutes,status,source,created_at)
       VALUES ($1,$2,$3,'2026-11-30T09:00:00Z','2026-11-30T10:00:00Z','2026-11-30T09:00:00Z',
               '2026-11-30T10:00:00Z',0,0,'confirmed','owner',$4)`,
      [h.a.tenantId, handMade, made.resourceId, NOW]));
    const bad = [
      made.token!.slice(0, -3) + "AAA",
      signManageToken(KEY_SECRET, { tenantId: h.b.tenantId, bookingId: made.bookingId, expiresAt: 1_900_000_000 }),
      signManageToken("x".repeat(40), { tenantId: h.a.tenantId, bookingId: made.bookingId, expiresAt: 1_900_000_000 }),
      signManageToken(KEY_SECRET, {
        tenantId: h.a.tenantId, bookingId: handMade, expiresAt: Math.ceil(Date.parse("2026-11-30T09:00:00Z") / 1000),
      }),
      "nope", `zsm1_${"A".repeat(70)}`,
    ];
    const bodies = [];
    for (const t of bad) {
      const r = await getM(t); expect(r.status, t.slice(0, 12)).toBe(404); bodies.push(JSON.stringify(r.body));
      expect((await postM(t, "cancel", {})).status).toBe(404);
      expect((await postM(t, "reschedule", { startsAt: slotAt(15) })).status).toBe(404);
    }
    expect([new Set(bodies).size, await statusOf(made.bookingId), await statusOf(handMade)]).toEqual([1, "confirmed", "confirmed"]);
    const prev = signManageToken(PREVIOUS_KEY_SECRET, {
      tenantId: h.a.tenantId, bookingId: made.bookingId, expiresAt: Math.ceil(Date.parse(made.startsAt) / 1000),
    });
    expect((await getM(prev)).status).toBe(200);
  });

  it("refuses malformed, oversized or untyped requests and serves hardened static page", async () => {
    const made = await booked(h, h.a), token = made.token!;
    for (const r of [
      await postM(token, "cancel", { bookingId: made.bookingId }), await postM(token, "cancel", {}, ""),
      await postM(token, "cancel", {}, "not-a-uuid"), await postM(token, "reschedule", {}),
      await postM(token, "reschedule", { startsAt: slotAt(15), resourceId: made.resourceId }),
      await postM(token, "reschedule", { startsAt: "tomorrow" }),
      await call(h.app, "GET", `${M}/${token}/slots?from=${slotAt(8)}&to=${slotAt(12)}&resourceId=${made.resourceId}`, { headers: as() }),
    ]) expect(r.status).toBe(400);
    const hdrs = { "Idempotency-Key": randomUUID(), "X-Real-IP": nextIp() };
    expect((await h.app.request(`${M}/${token}/cancel`, {
      method: "POST", headers: { "Content-Type": "application/json", ...hdrs }, body: JSON.stringify({ pad: "x".repeat(9000) }),
    })).status).toBe(413);
    expect((await h.app.request(`${M}/${token}/cancel`, { method: "POST", headers: hdrs, body: "{}" })).status).toBe(400);
    expect(await statusOf(made.bookingId)).toBe("confirmed");

    const page = await h.app.request(`/manage/${token}`), csp = page.headers.get("content-security-policy") ?? "";
    expect([page.status, csp.includes("frame-ancestors 'none'"), csp.includes("script-src 'self'")]).toEqual([200, true, true]);
    expect([page.headers.get("cache-control"), page.headers.get("referrer-policy"), page.headers.get("x-robots-tag")])
      .toEqual(["no-store", "no-referrer", "noindex"]);
    const html = await page.text();
    expect([html.includes('src="/manage.js"'), /<script(?![^>]*\bsrc=)[^>]*>/.test(html), html.includes(token)])
      .toEqual([true, false, false]);
    const miss = await h.app.request(`/manage/${token.slice(0, -1) + (token.endsWith("A") ? "B" : "A")}`);
    expect([miss.status, miss.headers.get("content-security-policy")?.includes("frame-ancestors 'none'")]).toEqual([404, true]);
    const js = await h.app.request("/manage.js");
    expect([js.status, js.headers.get("content-type")]).toEqual([200, expect.stringContaining("text/javascript")]);
  });
});

describe.each(["memory", "postgres"] as const)("expiry and abuse limits (BS-1, BS-9) in %s", (limiterStore) => {
  let lim: ApiHarness, now = Date.parse(NOW);
  beforeAll(async () => {
    lim = await createApiHarness({
      limiterStore, clock: { now: () => new Date(now) },
      publicIntake: {
        clientIp: { header: "x-real-ip" }, keySecrets: { current: KEY_SECRET },
        limits: {
          addressWrites: { limit: 2, windowMs: 600_000 }, addressReads: { limit: 3, windowMs: 600_000 },
          tenantWrites: { limit: 50, windowMs: 3_600_000 },
        },
      },
    });
  });
  afterAll(async () => lim.close());
  const g = (t: string, ip: string) => getM(t, ip, lim.app);
  const c = (t: string, ip: string) => postM(t, "cancel", {}, randomUUID(), ip, lim.app);

  it("expires links, charges forged/expired to address, and limits reads/writes per booking and address", async () => {
    await freshPublishedPage(lim, lim.a);
    const sAt = slotAt(9, 20), exp = signManageToken(KEY_SECRET, {
      tenantId: lim.a.tenantId, bookingId: randomUUID(), expiresAt: Math.ceil(Date.parse(sAt) / 1000),
    });
    now = Date.parse(sAt);
    expect(await g(exp, "192.0.2.10")).toMatchObject({ status: 409, body: { error: { details: { reason: "link_expired" } } } });
    expect([(await g(exp, "192.0.2.10")).status, (await g(exp, "192.0.2.10")).status]).toEqual([409, 429]);
    now = Date.parse(NOW);

    const made = await booked(lim, lim.a, slotAt(9, 21));
    for (let i = 0; i < 3; i += 1) expect((await g(made.token!, `192.0.2.${20 + i}`)).status).toBe(200);
    const rr = await g(made.token!, "192.0.2.30");
    expect([rr.status, rr.body.error.code, Number(rr.headers.get("retry-after"))]).toEqual([429, "RateLimited", 600]);
    expect((await g((await booked(lim, lim.a, slotAt(10, 21), made)).token!, "192.0.2.31")).status).toBe(200);
    const fg = "zsm1_" + "A".repeat(70);
    expect([(await g(fg, "192.0.2.40")).status, (await g(fg, "192.0.2.40")).status, (await g(fg, "192.0.2.40")).status])
      .toEqual([404, 404, 429]);

    const b1 = await booked(lim, lim.a, slotAt(9, 23)), b2 = await booked(lim, lim.a, slotAt(10, 23), b1);
    const b3 = await booked(lim, lim.a, slotAt(11, 23), b1);
    const seq1 = [];
    for (const [b, ip] of [[b1, "192.0.2.60"], [b2, "192.0.2.60"], [b3, "192.0.2.60"]] as const)
      seq1.push((await c(b.token!, ip)).status);
    expect(seq1).toEqual([200, 200, 429]);
    expect(await statusOf(b3.bookingId, lim)).toBe("confirmed");
    const seq2 = [];
    for (const ip of ["192.0.2.61", "192.0.2.62", "192.0.2.63"]) seq2.push((await c(b3.token!, ip)).status);
    expect(seq2).toEqual([200, 200, 429]);

    const wm = await booked(lim, lim.a, slotAt(11, 22));
    expect([(await c(wm.token!, "192.0.2.50")).status, (await c(wm.token!, "192.0.2.51")).status]).toEqual([200, 200]);
    const wr = await c(wm.token!, "192.0.2.52");
    expect([wr.status, Number(wr.headers.get("retry-after"))]).toEqual([429, 600]);
  });
});
