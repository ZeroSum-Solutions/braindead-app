import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  applyTemplateResponseSchema, createDealOutputSchema, createOrFindContactOutputSchema, INDUSTRY_TEMPLATE_IDS,
  INDUSTRY_TEMPLATES, moveDealStageOutputSchema, publicBookingReplySchema, publicPageSchema, renderTemplate,
  setBookingPagePublishedResponseSchema, setupReadSchema, templateStateSchema, updateBookingPageResponseSchema, weeklyFromHours,
  type IndustryTemplate, type IndustryTemplateId,
} from "@zs/contracts";
import { signBookingKey } from "@zs/core";
import { KEY_SECRET } from "./helpers.js";
import {
  call, countRows, expectErr, freshTenant, ipSeq, oc, rows, signedInMember, useHarness, type MemberSetup,
} from "./setup/t11-helpers.js";

const getH = useHarness({
  publicIntake: {
    clientIp: { header: "x-real-ip" },
    limits: { addressWrites: { limit: 1000, windowMs: 600_000 }, addressReads: { limit: 1000, windowMs: 600_000 },
      tenantWrites: { limit: 1000, windowMs: 3_600_000 } },
  },
});

const [ZONE, OFF, nextIp] = ["America/Los_Angeles", 7, ipSeq()];
const get = (p: string, token?: string) => call(getH().app, "GET", p, token ? { token } : {});
const post = (p: string, token: string, body: unknown) => call(getH().app, "POST", p, { token, key: randomUUID(), body });
const DAY = { open: "10:30", close: "18:00" };
const FACTS = { expectedRevision: 1, displayName: "Halden & Rowe general", description: "We tune pianos.", services: ["Tuning"],
  hours: { mon: DAY, tue: DAY, wed: null, thu: DAY, fri: DAY, sat: { open: "12:00", close: "24:00" }, sun: null } };
const apply = (m: MemberSetup, templateId: string, timeZone = ZONE, facts: object = {}) =>
  call(getH().app, "POST", "/v1/setup/apply", { token: m.token, body: { templateId, timeZone,
    ...(templateId === "general" ? { facts: { ...FACTS, ...facts } } : {}) } });
const setPub = (m: MemberSetup, id: string, published: boolean, key = randomUUID()) =>
  call(getH().app, "POST", `/v1/setup/booking-pages/${id}/published`, { token: m.token, key, body: { published } });
const updPage = (m: MemberSetup, id: string, body: unknown, key: string | null = randomUUID()) =>
  call(getH().app, "PUT", `/v1/booking/pages/${id}`, { token: m.token, body, ...(key === null ? {} : { key }) });
const pagePath = (tid: string, id: string) => `/public/v1/pages/${signBookingKey(KEY_SECRET, { tenantId: tid, pageId: id })}`;
const localIso = (day: number, min: number) => new Date(Date.UTC(2026, 9, day, OFF) + min * 60_000).toISOString();
const localMin = (iso: string) => ((new Date(iso).getUTCHours() - OFF + 24) % 24) * 60 + new Date(iso).getUTCMinutes();
const localDay = (iso: string) => new Date(Date.parse(iso) - OFF * 3_600_000).getUTCDay();
const visitor = (resourceId: string, startsAt: string) => ({ resourceId, startsAt, name: "Mira Rowe",
  email: `mira.${randomUUID().slice(0, 8)}@haldenrowe.example`, phone: null, notes: null,
  consent: { email: false, sms: false }, disclosureVersion: "v1", channel: "widget", website: "" });

async function checkHours(tpl: IndustryTemplate, path: string, resourceId: string, weekly = tpl.resource.weekly) {
  const res = await get(`${path}/slots?resourceId=${resourceId}&from=${localIso(24, 0)}&to=${localIso(27, 0)}`);
  expect(res.status).toBe(200);
  const slots = res.body.slots as { startsAt: string; endsAt: string }[];
  const win = (wd: number) => weekly.find((d) => d.weekday === wd)?.windows ?? [];
  for (const s of slots) {
    const start = localMin(s.startsAt);
    expect([win(localDay(s.startsAt)).some((w) => start >= w.startMinute && start + tpl.resource.slotLengthMinutes <= w.endMinute),
      Date.parse(s.endsAt) - Date.parse(s.startsAt)]).toEqual([true, tpl.resource.slotLengthMinutes * 60_000]);
  }
  const [mon, sat, satSlots] = [win(1)[0]!, win(6)[0], slots.filter((s) => localDay(s.startsAt) === 6)];
  expect([slots.map((s) => s.startsAt).includes(localIso(26, mon.startMinute)), sat ? satSlots[0]?.startsAt : satSlots,
    slots.filter((s) => localDay(s.startsAt) === 0)]).toEqual([true, sat ? localIso(24, sat.startMinute) : [], []]);
  // 24 October is a Saturday: its last appointment ends when the day closes, also at midnight.
  if (sat) expect(satSlots.at(-1)?.endsAt).toBe(localIso(24, sat.endMinute));
  return mon.startMinute;
}

describe("industry templates & setup endpoints", () => {
  const SAT: Record<IndustryTemplateId, string | null> = { jewelry: "10:00", crafts: "10:00", agency: null, fitness: "08:00", general: "12:00" };
  it.each(INDUSTRY_TEMPLATE_IDS)("%s: apply, go live, book twice, win a deal, render messages", async (templateId) => {
    const [h, tpl] = [getH(), INDUSTRY_TEMPLATES[templateId]];
    const weekly = templateId === "general" ? weeklyFromHours(FACTS.hours) : tpl.resource.weekly;
    const { tenantId, owner } = await freshTenant(h, `Halden & Rowe ${templateId}`);
    const applied = await apply(owner, templateId);
    const res = applyTemplateResponseSchema.parse(applied.body).result;
    const path = pagePath(tenantId, res.bookingPageId);
    expect([applied.status, res, (await get(path)).status, (await setPub(owner, res.bookingPageId, true)).status])
      .toEqual([201, oc({ templateId, timeZone: ZONE }), 404, 200]);
    expect(publicPageSchema.parse((await get(path)).body)).toMatchObject({
      businessName: `Halden & Rowe ${templateId}`, title: tpl.bookingPage.title, description: tpl.bookingPage.description,
      disclosure: { version: "v1", text: tpl.bookingPage.disclosureText },
      resources: [{ id: res.resourceId, name: tpl.resource.name, timeZone: ZONE, slotLengthMinutes: tpl.resource.slotLengthMinutes }],
    });
    const [open, sat] = [await checkHours(tpl, path, res.resourceId, weekly), weekly.find((d) => d.weekday === 6)?.windows[0]];
    expect(sat ? `${String(sat.startMinute / 60).padStart(2, "0")}:00` : null).toBe(SAT[templateId]);
    for (const startsAt of [localIso(26, open), localIso(26, open + tpl.resource.slotLengthMinutes + tpl.resource.bufferAfterMinutes)]) {
      const booked = await call(h.app, "POST", `${path}/requests`,
        { body: visitor(res.resourceId, startsAt), key: randomUUID(), headers: { "X-Real-IP": nextIp() } });
      expect([booked.status, publicBookingReplySchema.parse(booked.body)])
        .toEqual([201, oc({ status: "confirmed", resourceId: res.resourceId, startsAt })]);
    }
    const contact = createOrFindContactOutputSchema.parse((await post("/v1/crm/contacts", owner.token,
      { displayName: "Ada Byron", email: `ada.${templateId}@example.com` })).body).result.contact;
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
    const pipe = ((await get("/v1/crm/pipelines", owner.token)).body.items as
      { id: string; stages: { id: string; name: string; outcome: string }[] }[]).find((p) => p.id === res.pipelineId)!;
    const sid = (await rows<{ stage_id: string }>(h, "SELECT stage_id FROM crm_deals WHERE tenant_id=$1 AND id=$2",
      [tenantId, dealId]))[0]!.stage_id;
    const name = (await get("/v1/business", owner.token)).body.displayName as string;
    const vals = { business_name: name, customer_first_name: "Mira", booking_start_local: "Mon 26 Oct, 9:00 AM",
      booking_link: "https://book.example/b", review_link: "https://review.example/r" };
    expect([pipe.stages.map((s) => s.name), pipe.stages.find((s) => s.id === sid)?.outcome, tpl.messages.map((m) => m.agentKind)])
      .toEqual([stages.map((s) => s.name), "won", tpl.recommendedAgents]);
    for (const m of tpl.messages) {
      const cur = templateStateSchema.parse((await get(`/v1/agents/${m.agentKind}/template`, owner.token)).body)
        .revisions.find((r) => r.current)!;
      expect(cur).toMatchObject({ channel: "email", timingHours: m.timingHours, subject: m.subject, body: m.body });
      for (const text of [cur.subject!, cur.body]) expect(renderTemplate(text, vals)).not.toMatch(/\{[a-z_]+\}/);
      expect(renderTemplate(`${cur.subject} ${cur.body}`, vals)).toContain(name);
    }
  });

  it("covers apply/read status codes, publish toggle, missing key, and PUT /v1/booking/pages/:id (IT-11, P-24)", async () => {
    const h = getH();
    const { tenantId, owner } = await freshTenant(h, "Rowe Studio");
    const staff = await signedInMember(h.database, h.fixture, tenantId, "staff");
    expect([(await apply(staff, "agency")).status, (await apply(owner, "bakery")).status]).toEqual([403, 404]);
    expectErr(await apply(owner, "agency", "Mars/Olympus_Mons"), 422, "ValidationFailed", "invalid_time_zone");
    const preRead = setupReadSchema.parse((await get("/v1/setup", staff.token)).body);
    const listed = async (query: string) =>
      setupReadSchema.parse((await get(`/v1/setup${query}`, staff.token)).body).templates.map((t) => t.id);
    const four = INDUSTRY_TEMPLATE_IDS.filter((id) => id !== "general");
    expect([await countRows(h, "actions", "tenant_id=$1", [tenantId]), preRead.applied, preRead.templates.map((t) => t.id),
      await listed("?general=0"), await listed("?general=1")]).toEqual([0, null, four, four, [...INDUSTRY_TEMPLATE_IDS]]);
    const [first, again, owner2] = [await apply(owner, "agency"), await apply(owner, "agency"),
      await signedInMember(h.database, h.fixture, tenantId, "owner")];
    expect([first.status, again.status, applyTemplateResponseSchema.parse(again.body), (await apply(owner2, "agency")).body,
      (await apply(owner, "agency", "UTC")).status]).toEqual([201, 200, oc({ replayed: true, result: first.body.result }),
      oc({ replayed: true, actionId: first.body.actionId }), 200]);
    expectErr(await apply(owner, "fitness"), 409, "Conflict", "template_already_applied");
    const [after, id] = [setupReadSchema.parse((await get("/v1/setup", staff.token)).body), first.body.result.bookingPageId as string];
    const path = pagePath(tenantId, id);
    const bUrl = ((await get("/v1/booking/pages", owner.token)).body.items as { bookingUrl: string }[])[0]!.bookingUrl;
    expect([after, (await get("/v1/booking/pages", staff.token)).status, (await get("/v1/setup")).status, after.applied?.bookingUrl])
      .toEqual([oc({ timeZone: ZONE, applied: oc({ templateId: "agency", templateVersion: 1, pipelineId: first.body.result.pipelineId,
        resourceId: first.body.result.resourceId, bookingPageId: id, bookingPageTitle: INDUSTRY_TEMPLATES.agency.bookingPage.title,
        published: false }) }), 403, 401, bUrl]);
    expect(after.applied?.bookingUrl).toMatch(/\/book\/[^/\s]+$/);

    const [on, k] = [await setPub(owner, id, true), randomUUID()];
    expect([on.status, setBookingPagePublishedResponseSchema.parse(on.body), (await get(path)).status, (await setPub(owner, id, true)).body,
      (await setPub(owner, id, true, k)).body, (await setPub(owner, id, true, k)).body, (await setPub(owner, id, false)).body,
      (await get(path)).status]).toEqual([200, oc({ replayed: false, result: { pageId: id, published: true, changed: true } }),
      200, oc({ replayed: false, result: oc({ published: true, changed: false }) }),
      oc({ replayed: false, result: oc({ changed: false }) }), oc({ replayed: true, result: oc({ changed: false }) }),
      oc({ replayed: false, result: oc({ published: false, changed: true }) }), 404]);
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
      .toEqual([200, oc({ replayed: false, result: { pageId: id, ...body.changes, changed: true } }),
        oc({ replayed: true, result: oc({ changed: true }) }), oc(body.changes), oc(body.changes),
        oc({ result: oc({ ...body.changes, changed: false }) }),
        oc({ result: oc({ title: "Book a class", description: null, changed: true }) }), null]);
    const before = (await get("/v1/booking/pages", owner.token)).body;
    for (const [m, t, b, s] of [[staff, id, { changes: { description: "No." } }, 403], [staff, randomUUID(), { changes: {} }, 403],
      [staff, "not-a-page", "garbage", 403], [h.b, id, { changes: { description: "Mine." } }, 404],
      [owner, randomUUID(), { changes: { description: "Gone." } }, 404],
      [owner, "not-a-page", { changes: { description: "Gone." } }, 404]] as const)
      expect((await updPage(m, t, b)).status).toBe(s);
    for (const [b, p] of [[{ changes: {} }, "changes"], [{ changes: { title: null } }, "changes.title"],
      [{ changes: { title: "  " } }, "changes.title"], [{ changes: { description: "x".repeat(2001) } }, "changes.description"],
      [{ changes: { published: true } }, "changes"]] as const) {
      const issues = (expectErr(await updPage(owner, id, b), 400, "ValidationFailed").details as { issues: { path: string }[] }).issues;
      expect(issues.map((i) => i.path)).toContain(p);
    }
    const raw = (token: string) => h.app.request(`/v1/booking/pages/${id}`, { method: "PUT", body: "{not json",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "Idempotency-Key": randomUUID() } });
    expect([(await raw(staff.token)).status, (await raw(owner.token)).status,
      (await updPage(owner, id, { changes: { description: "Fine." } }, null)).status,
      (await call(h.app, "PUT", `/v1/booking/pages/${id}`, { body: { changes: { description: "x" } }, key: randomUUID() })).status,
      (await get("/v1/booking/pages", owner.token)).body]).toEqual([403, 400, 400, 401, before]);
  });

  it("applies general with its facts over HTTP and refuses other facts (IT-12)", async () => {
    const h = getH(), { tenantId, owner } = await freshTenant(h, "Rowe Studio");
    const staff = await signedInMember(h.database, h.fixture, tenantId, "staff");
    const raw = (m: MemberSetup, body: object) => call(h.app, "POST", "/v1/setup/apply", { token: m.token, body });
    const issues = async (body: object) =>
      (expectErr(await raw(owner, body), 400, "ValidationFailed").details as { issues: { path: string }[] }).issues.map((i) => i.path);
    const base = { templateId: "general", timeZone: ZONE }, short = { ...FACTS.hours, mon: { open: "09:00", close: "09:20" } };
    expect([await issues(base), await issues({ ...base, templateId: "agency", facts: FACTS }),
      await issues({ ...base, facts: { ...FACTS, services: [] } }), await issues({ ...base, facts: { ...FACTS, hours: short } })])
      .toEqual([["facts"], ["facts"], ["facts.services"], ["facts.hours.mon"]]);
    // The role is checked before the facts, so staff learn nothing about them.
    for (const body of [base, { ...base, facts: { ...FACTS, services: [] } }, { ...base, facts: { ...FACTS, hours: short } }])
      expectErr(await raw(staff, body), 403, "Forbidden");
    expect((await raw(owner, { ...base, templateId: "bakery", facts: FACTS })).status).toBe(404);
    const stale = expectErr(await apply(owner, "general", ZONE, { expectedRevision: 4 }), 409, "Conflict", "stale_revision");
    expect([(stale.details as { currentRevision: number }).currentRevision, await countRows(h, "actions", "tenant_id=$1", [tenantId])])
      .toEqual([1, 0]);
    const first = await apply(owner, "general"), again = await apply(owner, "general", ZONE, { expectedRevision: 2 });
    expect([first.status, again.status, again.body]).toEqual([201, 200, { ...first.body, replayed: true }]);
    for (const res of [await apply(owner, "general", ZONE, { services: ["Repairs"] }), await apply(owner, "general", "UTC")])
      expectErr(res, 409, "Conflict", "setup_facts_differ");
    expect((await get("/v1/business", owner.token)).body).toMatchObject({ displayName: FACTS.displayName, services: ["Tuning"],
      description: FACTS.description, hours: FACTS.hours, timeZone: ZONE, revision: 2 });
  });
});
