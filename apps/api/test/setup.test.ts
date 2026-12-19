// industry-templates.md acceptance 2, 3, 5 and IT-6 over HTTP.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  applyTemplateResponseSchema, createDealOutputSchema, createOrFindContactOutputSchema,
  INDUSTRY_TEMPLATE_IDS, INDUSTRY_TEMPLATES, moveDealStageOutputSchema,
  publicBookingReplySchema, publicPageSchema, renderTemplate,
  setBookingPagePublishedResponseSchema, setupReadSchema, templateStateSchema,
  updateBookingPageResponseSchema, type IndustryTemplate, type IndustryTemplateId,
} from "@zs/contracts";
import { signBookingKey } from "@zs/core";
import { call, createApiHarness, KEY_SECRET, signedInMember, type ApiHarness, type MemberSetup } from "./helpers.js";
import { expectErr, freshTenant, ipSeq, rows } from "./setup/t11-helpers.js";

let h: ApiHarness;
beforeAll(async () => {
  h = await createApiHarness({ publicIntake: { clientIp: { header: "x-real-ip" },
    limits: { addressWrites: { limit: 1000, windowMs: 600_000 }, addressReads: { limit: 1000, windowMs: 600_000 },
      tenantWrites: { limit: 1000, windowMs: 3_600_000 } } } });
});
afterAll(async () => h.close());

const [ZONE, OFF, nextIp] = ["America/Los_Angeles", 7, ipSeq()]; // PDT (UTC-7), Sat 2026-10-24 .. Mon 2026-10-26
const get = (p: string, token?: string) => call(h.app, "GET", p, token ? { token } : {});
const post = (p: string, token: string, body: unknown) => call(h.app, "POST", p, { token, key: randomUUID(), body });
const apply = (m: MemberSetup, templateId: string, timeZone = ZONE) =>
  call(h.app, "POST", "/v1/setup/apply", { token: m.token, body: { templateId, timeZone } });
const setPub = (m: MemberSetup, id: string, published: boolean, key = randomUUID()) =>
  call(h.app, "POST", `/v1/setup/booking-pages/${id}/published`, { token: m.token, key, body: { published } });
const updPage = (m: MemberSetup, id: string, body: unknown, key: string | null = randomUUID()) =>
  call(h.app, "PUT", `/v1/booking/pages/${id}`, { token: m.token, body, ...(key === null ? {} : { key }) });
const pagePath = (tid: string, id: string) => `/public/v1/pages/${signBookingKey(KEY_SECRET, { tenantId: tid, pageId: id })}`;
const localIso = (day: number, min: number) => new Date(Date.UTC(2026, 9, day, OFF) + min * 60_000).toISOString();
const localMin = (iso: string) => ((new Date(iso).getUTCHours() - OFF + 24) % 24) * 60 + new Date(iso).getUTCMinutes();
const localDay = (iso: string) => new Date(Date.parse(iso) - OFF * 3_600_000).getUTCDay();
const visitor = (resourceId: string, startsAt: string) => ({ resourceId, startsAt, name: "Mira Rowe",
  email: `mira.${randomUUID().slice(0, 8)}@haldenrowe.example`, phone: null, notes: null,
  consent: { email: false, sms: false }, disclosureVersion: "v1", channel: "widget", website: "" });

async function checkHours(tpl: IndustryTemplate, path: string, resourceId: string) {
  const res = await get(`${path}/slots?resourceId=${resourceId}&from=${localIso(24, 0)}&to=${localIso(27, 0)}`);
  expect(res.status).toBe(200);
  const slots = res.body.slots as { startsAt: string; endsAt: string }[];
  const win = (wd: number) => tpl.resource.weekly.find((d) => d.weekday === wd)?.windows ?? [];
  for (const s of slots) {
    const start = localMin(s.startsAt);
    expect([win(localDay(s.startsAt)).some((w) => start >= w.startMinute && start + tpl.resource.slotLengthMinutes <= w.endMinute),
      Date.parse(s.endsAt) - Date.parse(s.startsAt)]).toEqual([true, tpl.resource.slotLengthMinutes * 60_000]);
  }
  const [mon, sat, satSlots] = [win(1)[0]!, win(6)[0], slots.filter((s) => localDay(s.startsAt) === 6)];
  expect(slots.map((s) => s.startsAt)).toContain(localIso(26, mon.startMinute));
  if (sat) expect(satSlots[0]?.startsAt).toBe(localIso(24, sat.startMinute)); else expect(satSlots).toEqual([]);
  expect(slots.filter((s) => localDay(s.startsAt) === 0)).toEqual([]);
  return mon.startMinute;
}

describe("industry templates & setup endpoints", () => {
  const SAT: Record<IndustryTemplateId, string | null> = { jewelry: "10:00", crafts: "10:00", agency: null, fitness: "08:00" };
  it.each(INDUSTRY_TEMPLATE_IDS)("%s: apply, go live, book twice, win a deal, render messages", async (templateId) => {
    const tpl = INDUSTRY_TEMPLATES[templateId];
    const { tenantId, owner } = await freshTenant(h, `Halden & Rowe ${templateId}`);
    const applied = await apply(owner, templateId);
    expect(applied.status).toBe(201);
    const res = applyTemplateResponseSchema.parse(applied.body).result;
    const path = pagePath(tenantId, res.bookingPageId);
    expect([res, (await get(path)).status, (await setPub(owner, res.bookingPageId, true)).status])
      .toEqual([expect.objectContaining({ templateId, timeZone: ZONE }), 404, 200]);
    expect(publicPageSchema.parse((await get(path)).body)).toMatchObject({
      businessName: `Halden & Rowe ${templateId}`, title: tpl.bookingPage.title,
      description: tpl.bookingPage.description, disclosure: { version: "v1", text: tpl.bookingPage.disclosureText },
      resources: [{ id: res.resourceId, name: tpl.resource.name, timeZone: ZONE, slotLengthMinutes: tpl.resource.slotLengthMinutes }],
    });
    const open = await checkHours(tpl, path, res.resourceId);
    const sat = tpl.resource.weekly.find((d) => d.weekday === 6)?.windows[0];
    expect(sat ? `${String(sat.startMinute / 60).padStart(2, "0")}:00` : null).toBe(SAT[templateId]);
    for (const startsAt of [localIso(26, open), localIso(26, open + tpl.resource.slotLengthMinutes + tpl.resource.bufferAfterMinutes)]) {
      const booked = await call(h.app, "POST", `${path}/requests`,
        { body: visitor(res.resourceId, startsAt), key: randomUUID(), headers: { "X-Real-IP": nextIp() } });
      expect([booked.status, publicBookingReplySchema.parse(booked.body)])
        .toEqual([201, expect.objectContaining({ status: "confirmed", resourceId: res.resourceId, startsAt })]);
    }
    const cRes = await post("/v1/crm/contacts", owner.token, { displayName: "Ada Byron", email: `ada.${templateId}@example.com` });
    const contact = createOrFindContactOutputSchema.parse(cRes.body).result.contact;
    const dRes = await post("/v1/crm/deals", owner.token,
      { contactId: contact.id, pipelineId: res.pipelineId, stageId: res.stageIds[0], title: "First order" });
    const [dealId, stages] = [createDealOutputSchema.parse(dRes.body).result.id, tpl.pipeline.stages];
    expect([dRes.status, stages[0]!.outcome]).toEqual([201, "open"]);
    let rev = 1;
    for (let i = 1; i <= stages.findIndex((s) => s.outcome === "won"); i += 1) {
      const m = await post(`/v1/crm/deals/${dealId}/stage`, owner.token,
        { pipelineId: res.pipelineId, stageId: res.stageIds[i], expectedRevision: rev });
      expect(m.status).toBe(200);
      rev = moveDealStageOutputSchema.parse(m.body).result.revision;
    }
    const pipes = (await get("/v1/crm/pipelines", owner.token)).body.items as
      { id: string; stages: { id: string; name: string; outcome: string }[] }[];
    const pipe = pipes.find((p) => p.id === res.pipelineId)!;
    const sid = (await rows<{ stage_id: string }>(h, "SELECT stage_id FROM crm_deals WHERE tenant_id=$1 AND id=$2",
      [tenantId, dealId]))[0]!.stage_id;
    expect([pipe.stages.map((s) => s.name), pipe.stages.find((s) => s.id === sid)?.outcome]).toEqual([stages.map((s) => s.name), "won"]);
    const name = (await get("/v1/business", owner.token)).body.displayName as string;
    const vals = { business_name: name, customer_first_name: "Mira", booking_start_local: "Mon 26 Oct, 9:00 AM",
      booking_link: "https://book.example/b", review_link: "https://review.example/r" };
    expect(tpl.messages.map((m) => m.agentKind)).toEqual(tpl.recommendedAgents);
    for (const m of tpl.messages) {
      const cur = templateStateSchema.parse((await get(`/v1/agents/${m.agentKind}/template`, owner.token)).body)
        .revisions.find((r) => r.current)!;
      expect(cur).toMatchObject({ channel: "email", timingHours: m.timingHours, subject: m.subject, body: m.body });
      for (const text of [cur.subject!, cur.body]) expect(renderTemplate(text, vals)).not.toMatch(/\{[a-z_]+\}/);
      expect(renderTemplate(`${cur.subject} ${cur.body}`, vals)).toContain(name);
    }
  });

  it("covers apply/read status codes, publish toggle, missing key, and PUT /v1/booking/pages/:id (IT-11, P-24)", async () => {
    const { tenantId, owner } = await freshTenant(h, "Rowe Studio");
    const staff = await signedInMember(h.database, h.fixture, tenantId, "staff");
    expect([(await apply(staff, "agency")).status, (await apply(owner, "bakery")).status]).toEqual([403, 404]);
    expectErr(await apply(owner, "agency", "Mars/Olympus_Mons"), 422, "ValidationFailed", "invalid_time_zone");
    const preRead = setupReadSchema.parse((await get("/v1/setup", staff.token)).body);
    expect([(await rows<{ n: number }>(h, "SELECT count(*)::int AS n FROM actions WHERE tenant_id=$1", [tenantId]))[0]!.n,
      preRead.applied, preRead.templates.map((t) => t.id)]).toEqual([0, null, [...INDUSTRY_TEMPLATE_IDS]]);
    const first = await apply(owner, "agency");
    const again = await apply(owner, "agency");
    const owner2 = await signedInMember(h.database, h.fixture, tenantId, "owner");
    expect([first.status, again.status, applyTemplateResponseSchema.parse(again.body), (await apply(owner2, "agency")).body,
      (await apply(owner, "agency", "UTC")).status]).toEqual([201, 200,
      expect.objectContaining({ replayed: true, result: first.body.result }),
      expect.objectContaining({ replayed: true, actionId: first.body.actionId }), 200]);
    expectErr(await apply(owner, "fitness"), 409, "Conflict", "template_already_applied");
    const after = setupReadSchema.parse((await get("/v1/setup", staff.token)).body);
    const id = first.body.result.bookingPageId as string;
    const path = pagePath(tenantId, id);
    expect([after, (await get("/v1/booking/pages", staff.token)).status, (await get("/v1/setup")).status, after.applied?.bookingUrl])
      .toEqual([expect.objectContaining({ timeZone: ZONE, applied: expect.objectContaining({
        templateId: "agency", templateVersion: 1, pipelineId: first.body.result.pipelineId, resourceId: first.body.result.resourceId,
        bookingPageId: id, bookingPageTitle: INDUSTRY_TEMPLATES.agency.bookingPage.title, published: false }) }),
      403, 401, ((await get("/v1/booking/pages", owner.token)).body.items as { bookingUrl: string }[])[0]!.bookingUrl]);
    expect(after.applied?.bookingUrl).toMatch(/\/book\/[^/\s]+$/);

    const [on, k] = [await setPub(owner, id, true), randomUUID()];
    expect([on.status, setBookingPagePublishedResponseSchema.parse(on.body), (await get(path)).status, (await setPub(owner, id, true)).body,
      (await setPub(owner, id, true, k)).body, (await setPub(owner, id, true, k)).body, (await setPub(owner, id, false)).body,
      (await get(path)).status]).toEqual([200,
      expect.objectContaining({ replayed: false, result: { pageId: id, published: true, changed: true } }),
      200, expect.objectContaining({ replayed: false, result: expect.objectContaining({ published: true, changed: false }) }),
      expect.objectContaining({ replayed: false, result: expect.objectContaining({ changed: false }) }),
      expect.objectContaining({ replayed: true, result: expect.objectContaining({ changed: false }) }),
      expect.objectContaining({ replayed: false, result: expect.objectContaining({ published: false, changed: true }) }), 404]);
    for (const target of [id, randomUUID(), "not-a-page"]) expect((await setPub(staff, target, true)).status).toBe(403);
    expect([(await post(`/v1/setup/booking-pages/${id}/published`, staff.token, { published: "yes" })).status,
      (await call(h.app, "POST", "/v1/setup/apply",
        { token: staff.token, body: { templateId: "bakery", timeZone: "Mars/Olympus" } })).status]).toEqual([403, 403]);
    for (const [m, t] of [[h.b, id], [owner, randomUUID()], [owner, "not-a-page"]] as const)
      expect((await setPub(m, t, true)).status).toBe(404);
    const noKey = await call(h.app, "POST", `/v1/setup/booking-pages/${id}/published`, { token: owner.token, body: { published: true } });
    expectErr(noKey, 400, "ValidationFailed");
    expect([/idempotency key is required/i.test(JSON.stringify(noKey.body)), JSON.stringify(noKey.body).includes("received undefined")])
      .toEqual([true, false]);

    await setPub(owner, id, true);
    const [pk, body] = [randomUUID(), { changes: { title: "Book a class", description: "Small groups, Monday to Saturday." } }];
    const pFirst = await updPage(owner, id, body, pk);
    expect([pFirst.status, updateBookingPageResponseSchema.parse(pFirst.body), (await updPage(owner, id, body, pk)).body,
      ((await get("/v1/booking/pages", owner.token)).body.items as { id: string }[]).find((i) => i.id === id),
      publicPageSchema.parse((await get(path)).body), (await updPage(owner, id, { changes: { title: "Book a class" } })).body,
      (await updPage(owner, id, { changes: { description: null } })).body, publicPageSchema.parse((await get(path)).body).description])
      .toEqual([200, expect.objectContaining({ replayed: false, result: { pageId: id, ...body.changes, changed: true } }),
        expect.objectContaining({ replayed: true, result: expect.objectContaining({ changed: true }) }),
        expect.objectContaining(body.changes), expect.objectContaining(body.changes),
        expect.objectContaining({ result: expect.objectContaining({ ...body.changes, changed: false }) }),
        expect.objectContaining({ result: expect.objectContaining({ title: "Book a class", description: null, changed: true }) }), null]);
    const before = (await get("/v1/booking/pages", owner.token)).body;
    for (const [m, t, b, s] of [[staff, id, { changes: { description: "No." } }, 403], [staff, randomUUID(), { changes: {} }, 403],
      [staff, "not-a-page", "garbage", 403], [h.b, id, { changes: { description: "Mine." } }, 404],
      [owner, randomUUID(), { changes: { description: "Gone." } }, 404],
      [owner, "not-a-page", { changes: { description: "Gone." } }, 404]] as const)
      expect((await updPage(m, t, b)).status).toBe(s);
    for (const [b, p] of [[{ changes: {} }, "changes"], [{ changes: { title: null } }, "changes.title"],
      [{ changes: { title: "  " } }, "changes.title"],
      [{ changes: { description: "x".repeat(2001) } }, "changes.description"], [{ changes: { published: true } }, "changes"]] as const)
      expect((expectErr(await updPage(owner, id, b), 400, "ValidationFailed").details as { issues: { path: string }[] })
        .issues.map((i) => i.path)).toContain(p);
    const raw = (token: string) => h.app.request(`/v1/booking/pages/${id}`, { method: "PUT", body: "{not json",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "Idempotency-Key": randomUUID() } });
    expect([(await raw(staff.token)).status, (await raw(owner.token)).status,
      (await updPage(owner, id, { changes: { description: "Fine." } }, null)).status,
      (await call(h.app, "PUT", `/v1/booking/pages/${id}`, { body: { changes: { description: "x" } }, key: randomUUID() })).status,
      (await get("/v1/booking/pages", owner.token)).body]).toEqual([403, 400, 400, 401, before]);
  });
});
