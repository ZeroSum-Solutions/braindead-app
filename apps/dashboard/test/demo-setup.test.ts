// Demo first-run setup (industry-templates.md IT-4, IT-6, IT-10, IT-11, P-24).
import { GENERAL_TEMPLATE_ID, INDUSTRY_TEMPLATE_IDS, INDUSTRY_TEMPLATES, setupReadSchema } from "@zs/contracts";
import { describe, expect, it } from "vitest";
import { DEMO_BOOKING_PAGE, DEMO_PIPELINE, DEMO_RESOURCES } from "../src/lib/api/demo/seed";
import { expectFail, expectFails, FB, makeDemo, mkKeys, NF } from "./fixture-kit";

const [NOW, MISSING] = [new Date("2026-11-07T10:00:00.000Z"), "7c9e1b3d-5f7a-4b9c-8d1e-000000000000"];
const INDUSTRIES = INDUSTRY_TEMPLATE_IDS.filter((id) => id !== GENERAL_TEMPLATE_ID);
const [adapter, key] = [() => makeDemo(NOW), mkKeys("setup")];

describe("demo adapter: setup", () => {
  it("starts empty with five previews and hides internals", async () => {
    const api = adapter(), read = setupReadSchema.parse(await api.getSetup());
    expect([read.applied, read.timeZone, read.templates.map((t) => t.id)]).toEqual([null, null, [...INDUSTRY_TEMPLATE_IDS]]);
    expect(read.templates[0]!.resource.weekly.length).toBeGreaterThan(0);
    for (const n of ["seedWording", "confirmTimeZone", "profileTimeZone"]) expect((api as unknown as Record<string, unknown>)[n])
      .toBeUndefined();
  });

  it.each(INDUSTRIES)("applies %s beside seed records, offline, in confirmed zone", async (id) => {
    const api = adapter(), tpl = INDUSTRY_TEMPLATES[id], ans = await api.applyTemplate({ templateId: id, timeZone: "Europe/London" });
    const [pipelines, resources, pages] = await Promise.all([api.listPipelines(), api.listResources(), api.listBookingPages()]);
    expect([ans.replayed, ans.result, pipelines.map((p) => p.id), pipelines[1]!.stages.map((s) => [s.name, s.outcome]),
      resources.length, resources.at(-1), pages.map((p) => p.id), pages[1], (await api.getBusiness()).timeZone, await api.getSetup(),
      ans.result.messageTemplateIds.length]).toMatchObject([
      false, { templateId: id, templateVersion: tpl.version, timeZone: "Europe/London" },
      [DEMO_PIPELINE.id, ans.result.pipelineId], tpl.pipeline.stages.map((s) => [s.name, s.outcome]),
      DEMO_RESOURCES.length + 1, { id: ans.result.resourceId, name: tpl.resource.name,
        timeZone: "Europe/London", slotLengthMinutes: tpl.resource.slotLengthMinutes },
      [DEMO_BOOKING_PAGE.id, ans.result.bookingPageId],
      { title: tpl.bookingPage.title, description: tpl.bookingPage.description, published: false, resourceIds: [ans.result.resourceId] },
      "Europe/London", { timeZone: "Europe/London",
        applied: { templateId: id, pipelineId: ans.result.pipelineId, bookingPageId: ans.result.bookingPageId, published: false } },
      tpl.recommendedAgents.length]);
    for (const kind of tpl.recommendedAgents) {
      const s = await api.getTemplate(kind);
      expect([s.currentRevision, s.revisions[0]!.approved]).toEqual([1, false]);
    }
  });

  it("applies general with its facts, replays them, and refuses other facts or a stale revision (IT-12)", async () => {
    const api = adapter(), closed = { wed: null, thu: null, fri: null, sat: null, sun: null };
    const facts = { expectedRevision: 2, displayName: "Rowe Pianos", description: "We tune pianos.", services: ["Tuning"],
      hours: { mon: { open: "09:05", close: "12:00" }, tue: { open: "18:00", close: "24:00" }, ...closed } };
    const apply = (patch: object = {}, timeZone = "Europe/London") =>
      api.applyTemplate({ templateId: "general", timeZone, facts: { ...facts, ...patch } });
    api.editBusinessElsewhere({ tone: "Warm." });
    await expectFail(apply({ expectedRevision: 1 }), { kind: "conflict", reason: "stale_revision" });
    await expectFail(api.applyTemplate({ templateId: "general", timeZone: "Europe/London" }), { kind: "validation" });
    expect([(await api.getSetup()).applied, (await api.listPipelines()).length]).toEqual([null, 1]);

    const first = await apply(), after = await api.getBusiness();
    expect([first.replayed, Object.keys(first).sort(), after]).toMatchObject([false, ["actionId", "replayed", "result"],
      { displayName: "Rowe Pianos", services: ["Tuning"], hours: facts.hours, tone: "Warm.", timeZone: "Europe/London", revision: 3 }]);
    expect(Object.keys(after.factMarks).sort()).toEqual(["description", "displayName", "hours", "services", "timeZone", "tone"]);
    expect(await apply({ expectedRevision: 3 })).toEqual({ ...first, replayed: true });
    for (const again of [apply({ services: ["Repairs"] }), apply({}, "UTC")])
      await expectFail(again, { kind: "conflict", reason: "setup_facts_differ" });

    // Monday 9 November in London: the slot grid starts at 09:15, and Tuesday's last visit ends at midnight.
    const { slots } = await api.getSlots({ resourceId: first.result.resourceId, from: "2026-11-09T00:00:00.000Z", to: "2026-11-11T00:00:00.000Z" });
    expect([slots[0]!.startsAt, slots.at(-1)!.endsAt]).toEqual(["2026-11-09T09:15:00.000Z", "2026-11-11T00:00:00.000Z"]);
    expect((await api.listBookingPages()).find((p) => p.id === first.result.bookingPageId)!.published).toBe(false);
  });

  it("handles replay, existing wording, error order, zone aliases, staff reads, horizon, and page edits (P-24)", async () => {
    const api = adapter(), apply = (templateId: string, timeZone: string) => api.applyTemplate({ templateId, timeZone });
    const first = await apply("agency", "America/Chicago");
    expect([await apply("agency", "America/Chicago"), (await api.listPipelines()).length]).toEqual([{ ...first, replayed: true }, 2]);
    await expectFail(apply("fitness", "America/Chicago"), { kind: "conflict", status: 409, reason: "template_already_applied" });

    const ex = adapter();
    ex.writeTemplateElsewhere("appointment_reminder");
    expect([(await ex.applyTemplate({ templateId: "agency", timeZone: "America/Chicago" })).result.messageTemplateIds,
      (await ex.getTemplate("appointment_reminder")).currentRevision]).toEqual([[], 1]);
    const er = adapter();
    er.actAs("staff");
    await expectFail(er.applyTemplate({ templateId: "nope", timeZone: "Mars/Olympus" }), { ...FB, status: 403 });
    await expectFail(er.applyTemplate({ templateId: "general", timeZone: "UTC" }), { ...FB, status: 403 }); // Before the missing facts.
    er.actAs("owner");
    expect((await er.getSetup()).applied).toBeNull();
    await expectFails([[er.applyTemplate({ templateId: "nope", timeZone: "Mars/Olympus" }), { ...NF, status: 404 }],
      [er.applyTemplate({ templateId: "jewelry", timeZone: "Mars/Olympus" }),
        { kind: "validation", status: 422, reason: "invalid_time_zone" }],
      [adapter().applyTemplate({ templateId: "jewelry", timeZone: "america/los_angeles" }),
        { status: 422, reason: "invalid_time_zone" }]]);
    expect([(await er.getSetup()).applied, (await er.listPipelines()).length]).toEqual([null, 1]);
    for (const tz of ["Asia/Kolkata", "Etc/UTC", "UTC"]) {
      expect((await adapter().applyTemplate({ templateId: "jewelry", timeZone: tz })).result.timeZone, tz).toBe(tz);
    }
    const st = adapter(), { bookingPageId: cp } = st.applyTemplateElsewhere("crafts", "Europe/Paris");
    const owned = (await st.listBookingPages()).find((p) => p.id === cp)!;
    st.actAs("staff");
    expect((await st.getSetup()).applied).toMatchObject({ templateId: "crafts", published: false,
      bookingPageTitle: INDUSTRY_TEMPLATES.crafts.bookingPage.title, bookingUrl: owned.bookingUrl });
    await expectFail(st.listBookingPages(), { ...FB, status: 403 });

    const pipeline = (await api.listPipelines()).find((p) => p.id === first.result.pipelineId)!;
    const [horizon, day] = [INDUSTRY_TEMPLATES.agency.resource.bookingHorizonMinutes * 60_000, 86_400_000];
    const near = await api.getSlots({ resourceId: first.result.resourceId, from: NOW.toISOString(),
      to: new Date(NOW.getTime() + 7 * day).toISOString() });
    const at = (d: number) => new Date(Date.parse(near.slots[0]!.startsAt) + d * day).toISOString();
    expect([pipeline.stages.map((s) => s.position), near.slots.length > 0, (await api.getSlots({ resourceId: first.result.resourceId,
      from: new Date(NOW.getTime() + horizon).toISOString(),
      to: new Date(NOW.getTime() + horizon + 7 * day).toISOString() })).slots])
      .toEqual([pipeline.stages.map((_, i) => i), true, []]);
    await expect(api.createBooking({ resourceId: first.result.resourceId, startsAt: at(56) }, key())).resolves.toBeTruthy();
    await expectFail(api.createBooking({ resourceId: first.result.resourceId, startsAt: at(63) }, key()), { kind: "conflict" });
    const contact = (await api.listContacts()).items[0]!;
    const deal = await api.createDeal({ contactId: contact.id, pipelineId: pipeline.id,
      stageId: pipeline.stages[0]!.id, title: "Intro package" }, key());
    expect([deal, (await api.listDeals({ contactId: contact.id })).items.some((i) => i.id === deal.id && i.value === null)])
      .toMatchObject([{ contactId: contact.id, pipelineId: pipeline.id, stageId: pipeline.stages[0]!.id,
        title: "Intro package", revision: 1 }, true]);
    await expectFail(api.createDeal({ contactId: contact.id, pipelineId: pipeline.id,
      stageId: DEMO_PIPELINE.stages[0]!.id, title: "x" }, key()), FB);

    const ed = adapter(), { bookingPageId: pId } = ed.applyTemplateElsewhere("jewelry");
    const pub = (id: string, v: boolean) => ed.setBookingPagePublished(id, v, key());
    const upd = (id: string, patch: { title?: string; description?: string | null }, k = key()) => ed.updateBookingPage(id, patch, k);
    const title = (await ed.listBookingPages()).find((p) => p.id === pId)!.title;
    expect([await pub(pId, true), (await ed.getSetup()).applied?.published, await pub(pId, true), await pub(pId, false),
      await upd(pId, { description: "  Rings and repairs.  " }), await upd(pId, { description: "Rings and repairs." }),
      await upd(pId, { title: "Visit us" }), (await ed.getSetup()).applied?.bookingPageTitle,
      await upd(pId, { description: null })]).toMatchObject([
      { pageId: pId, published: true, changed: true }, true, { changed: false }, { published: false, changed: true },
      { pageId: pId, title, description: "Rings and repairs.", changed: true }, { changed: false },
      { title: "Visit us", description: "Rings and repairs.", changed: true }, "Visit us", { description: null, changed: true }]);
    const once = key(), saved = await upd(pId, { description: "Hello." }, once);
    await upd(pId, { description: "Other." });
    expect(await upd(pId, { description: "Hello." }, once)).toEqual(saved);
    await expectFails([[pub(MISSING, true), NF], [upd(pId, {}), { kind: "validation" }],
      [upd(pId, { title: "  " }), { kind: "validation" }], [upd(pId, { description: "x".repeat(2001) }), { kind: "validation" }],
      [upd(MISSING, { title: "x" }), NF]]);
    ed.actAs("staff");
    await expectFails([[pub(pId, true), FB], [upd(pId, { title: "x" }), FB]]);
  });
});
