// industry-templates.md IT-4, IT-5, IT-6, IT-11, IT-12 and booking.page.update (P-24) under zs_runtime.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  BindingMismatch, BOOKING_PAGE_UPDATE_ACTION, Conflict, INDUSTRY_TEMPLATE_IDS, INDUSTRY_TEMPLATES,
  NotFound, Refused, TEMPLATE_APPLY_ACTION, TenantDenied, weeklyFromHours, type IndustryTemplateId,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { NEVER_APPROVED_ACTIONS, cannotBeApproved } from "../src/approvals/policy.js";
import { applyTemplateHandler, createTemplateSession, updateBookingPageHandler, type ActionHandler } from "../src/index.js";
import { holdLock, waitForLock } from "./edge-helpers.js";
import { afterFirstTenantTx, createTestEnv, dispatchDirect, mkCmd, type TestEnv } from "./kit.js";

const NOW = "2026-10-19T08:00:00.000Z";
const TABLES = ["tenant_setups", "actions", "outbox", "crm_pipelines", "crm_stages", "booking_resources", "booking_pages",
  "booking_page_resources", "booking_page_disclosures", "message_templates", "message_template_revisions"];
let env: TestEnv;
const s = (t: string, a: string) => env.session(t, a);
const bookingKeys = { secret: ["test", "booking", "k".repeat(32)].join("-"), publicBaseUrl: "http://book.test/" };
const counts = async (tid: string) => Object.fromEntries((await env.rows<{ t: string; n: number }>(
  TABLES.map((tb) => `SELECT '${tb}' AS t, count(*)::int AS n FROM ${tb} WHERE tenant_id=$1`).join(" UNION ALL "), [tid],
)).map((r) => [r.t, r.n])) as Record<string, number>;
const prof = (t: string) => env.one<{ time_zone: string | null; revision: number }>(
  "SELECT time_zone, revision FROM business_profiles WHERE tenant_id=$1", [t]);
const pageRow = (t: string, id: string) => env.one<{ title: string; description: string | null; published: boolean }>(
  "SELECT title, description, published FROM booking_pages WHERE tenant_id=$1 AND id=$2", [t, id]);
const NINE = { open: "09:00", close: "17:00" };
const HOURS = { mon: NINE, tue: { open: "10:30", close: "24:00" }, wed: null, thu: null, fri: null, sat: null, sun: null };
const FACTS = { expectedRevision: 1, displayName: "Rowe Pianos", description: "We tune and repair pianos.",
  services: ["Tuning", "Repairs"], hours: HOURS };
/** A request body; `general` always carries facts. */
const req = (templateId: IndustryTemplateId, timeZone = "UTC", facts: object = {}) => structuredClone({ templateId, timeZone,
  ...(templateId === "general" ? { facts: { ...FACTS, ...facts } } : {}) });
const countTx = (tx: Transaction, tally: { n: number }): Transaction => new Proxy(tx, {
  get(tgt, prop, recv) {
    const val = Reflect.get(tgt, prop, recv) as unknown;
    return prop === "query" && typeof val === "function"
      ? (...a: unknown[]) => (tally.n += 1, val.apply(tgt, a))
      : typeof val === "function" ? val.bind(tgt) : val;
  },
});

beforeAll(async () => { env = await createTestEnv(NOW); });
afterAll(async () => { await env?.close(); });

describe("tenant.template.apply, set_published, update (IT-4, IT-5, IT-11, P-24)", () => {
  it.each(INDUSTRY_TEMPLATE_IDS)("applies %s atomically with page offline and zone confirmed", async (id) => {
    const { tenantId, ownerId } = await env.freshTenant(), sess = s(tenantId, ownerId), tpl = INDUSTRY_TEMPLATES[id];
    expect((await sess.getSetup()).applied).toBeNull();
    const ap = await sess.applyTemplate(req(id, "America/Los_Angeles"));
    expect([ap.replayed, ap.result.stageIds.length, ap.result.messageTemplateIds.length, await prof(tenantId)])
      .toEqual([false, tpl.pipeline.stages.length, tpl.messages.length, { time_zone: "America/Los_Angeles", revision: 2 }]);
    expect(await counts(tenantId)).toEqual({
      tenant_setups: 1, actions: 1, outbox: 1, crm_pipelines: 1, crm_stages: tpl.pipeline.stages.length,
      booking_resources: 1, booking_pages: 1, booking_page_resources: 1, booking_page_disclosures: 1,
      message_templates: tpl.messages.length, message_template_revisions: tpl.messages.length });
    expect(await env.one("SELECT action_id, pipeline_id, resource_id, booking_page_id FROM tenant_setups WHERE tenant_id=$1", [tenantId]))
      .toEqual({ action_id: ap.actionId, pipeline_id: ap.result.pipelineId,
        resource_id: ap.result.resourceId, booking_page_id: ap.result.bookingPageId });
    expect(await env.one("SELECT id, idempotency_key, action_type FROM actions WHERE tenant_id=$1", [tenantId]))
      .toEqual({ id: ap.actionId, idempotency_key: `template:${id}`, action_type: TEMPLATE_APPLY_ACTION });
    expect(await env.one("SELECT event_type, payload FROM outbox WHERE tenant_id=$1", [tenantId]))
      .toMatchObject({ event_type: "tenant.template.applied", payload: { actionId: ap.actionId, templateId: id } });
    expect(await env.one("SELECT title, description, published, disclosure_text FROM booking_pages WHERE tenant_id=$1", [tenantId]))
      .toEqual({ title: tpl.bookingPage.title, description: tpl.bookingPage.description, published: false,
        disclosure_text: tpl.bookingPage.disclosureText });
    expect(await env.one("SELECT time_zone, weekly, buffer_after_minutes FROM booking_resources WHERE tenant_id=$1", [tenantId]))
      .toEqual({ time_zone: "America/Los_Angeles", weekly: id === "general" ? weeklyFromHours(HOURS) : tpl.resource.weekly,
        buffer_after_minutes: tpl.resource.bufferAfterMinutes });
    expect(await env.rows("SELECT name, outcome FROM crm_stages WHERE tenant_id=$1 ORDER BY position", [tenantId]))
      .toEqual(tpl.pipeline.stages);
    expect((await env.rows("SELECT standing_approval_id FROM message_template_revisions WHERE tenant_id=$1", [tenantId]))
      .every((r) => r.standing_approval_id === null)).toBe(true);
    expect((await sess.getSetup()).applied).toEqual({
      templateId: id, templateVersion: 1, appliedAt: NOW, pipelineId: ap.result.pipelineId, resourceId: ap.result.resourceId,
      bookingPageId: ap.result.bookingPageId, bookingPageTitle: tpl.bookingPage.title, bookingUrl: null, published: false });
    expect(BindingMismatch).toBeDefined();
  });

  it("handles bookingUrl visibility, direct dispatch, replays, validation, NEVER_APPROVED, prefix and existing rows", async () => {
    const a = await env.freshTenant(), st = (await env.addMember(a.tenantId, "staff")).userId;
    const wk = (actor: string) => env.session(a.tenantId, actor, { bookingKeys });
    const ap = await wk(a.ownerId).applyTemplate({ templateId: "jewelry", timeZone: "UTC" });
    const seen = (await wk(st).getSetup()).applied;
    expect(seen).toMatchObject({ bookingPageId: ap.result.bookingPageId, bookingPageTitle: INDUSTRY_TEMPLATES.jewelry.bookingPage.title });
    expect(seen?.bookingUrl).toBe((await wk(a.ownerId).listBookingPages())[0]!.bookingUrl);
    await expect(wk(st).listBookingPages()).rejects.toBeInstanceOf(TenantDenied);
    expect((await s(a.tenantId, st).getSetup()).applied?.bookingUrl).toBeNull();

    const d = await env.freshTenant();
    const run = (key: string, templateId: IndustryTemplateId, timeZone: string) =>
      dispatchDirect(env, { [TEMPLATE_APPLY_ACTION]: applyTemplateHandler }, d.tenantId, d.ownerId,
        mkCmd(d.tenantId, TEMPLATE_APPLY_ACTION, "tenant_setup", d.tenantId, { templateId, timeZone }, key));
    await expect(run("my-own-key", "agency", "UTC")).rejects.toThrow(/template key/);
    await expect(run("template:agency", "agency", "SystemV/AST4")).rejects.toThrow(/Unknown time zone/);
    expect(Object.values(await counts(d.tenantId)).every((n) => n === 0)).toBe(true);
    await run("template:agency", "agency", "UTC");
    const bef = await counts(d.tenantId);
    await expect(run("template:fitness", "fitness", "UTC")).rejects.toBeInstanceOf(Conflict);
    expect(await counts(d.tenantId)).toEqual(bef);

    const r = await env.freshTenant();
    const f = await s(r.tenantId, r.ownerId).applyTemplate({ templateId: "crafts", timeZone: "Europe/London" });
    const rBef = await counts(r.tenantId), o2 = (await env.addMember(r.tenantId, "owner")).userId;
    expect([await s(r.tenantId, r.ownerId).applyTemplate({ templateId: "crafts", timeZone: "Europe/London" }),
      await s(r.tenantId, o2).applyTemplate({ templateId: "crafts", timeZone: "Asia/Tokyo" })])
      .toEqual([{ ...f, replayed: true }, { ...f, replayed: true }]);
    expect([await counts(r.tenantId), (await prof(r.tenantId)).time_zone]).toEqual([rBef, "Europe/London"]);
    expect(await s(r.tenantId, r.ownerId).applyTemplate({ templateId: "fitness", timeZone: "UTC" }).catch((e: unknown) => e))
      .toMatchObject({ details: { reason: "template_already_applied" } });

    const g = await env.freshTenant(), gSt = (await env.addMember(g.tenantId, "staff")).userId;
    for (const body of [{ templateId: "agency", timeZone: "UTC" }, { templateId: "bakery", timeZone: "UTC" },
      { templateId: "agency", timeZone: "Mars/Olympus" }, { nonsense: true }, null])
      await expect(s(g.tenantId, gSt).applyTemplate(body)).rejects.toBeInstanceOf(TenantDenied);
    await expect(s(g.tenantId, g.ownerId).applyTemplate({ templateId: "bakery", timeZone: "UTC" })).rejects.toBeInstanceOf(NotFound);
    for (const tz of ["Mars/Olympus", "EST5EDT-not", "america/los_angeles"])
      expect(await s(g.tenantId, g.ownerId).applyTemplate({ templateId: "agency", timeZone: tz }).catch((x: unknown) => x))
        .toMatchObject({ status: 422, reason: "invalid_time_zone" });
    expect([Refused, NEVER_APPROVED_ACTIONS.has(TEMPLATE_APPLY_ACTION), cannotBeApproved(TEMPLATE_APPLY_ACTION),
      Object.values(await counts(g.tenantId)).every((n) => n === 0)]).toEqual([Refused, true, true, true]);
    for (const fn of [
      () => s(g.tenantId, g.ownerId).updateBusiness({ expectedRevision: 1, changes: { currency: "EUR" } }, "template:agency"),
      () => s(g.tenantId, g.ownerId).upsertContact({ displayName: "Ada", email: "ada@example.com" }, "Template:jewelry")])
      await expect(fn()).rejects.toMatchObject({ code: "ValidationFailed", message: "Invalid Idempotency-Key" });

    const ex = await env.freshTenant();
    await env.service(async (tx) => {
      await tx.query("INSERT INTO crm_pipelines (tenant_id,id,name) VALUES ($1,$2,'Old')", [ex.tenantId, randomUUID()]);
      await tx.query("INSERT INTO booking_resources (tenant_id,id,name,slot_length_minutes,slot_step_minutes,buffer_before_minutes,"
        + "buffer_after_minutes,minimum_notice_minutes,booking_horizon_minutes) VALUES ($1,$2,'Old',60,60,0,0,0,1440)",
      [ex.tenantId, randomUUID()]);
      await tx.query("INSERT INTO booking_pages (tenant_id,id,title,published,created_at) VALUES ($1,$2,'Old',true,$3)",
        [ex.tenantId, randomUUID(), NOW]);
    });
    await createTemplateSession(env.deps(), { tenantId: ex.tenantId, actorId: ex.ownerId }).createRevision("appointment_reminder",
      { expectedRevision: 0, channel: "email", subject: "Mine", body: "See you, {customer_first_name}", timingHours: 48 }, randomUUID());
    expect((await s(ex.tenantId, ex.ownerId).applyTemplate({ templateId: "jewelry", timeZone: "UTC" })).result.messageTemplateIds)
      .toHaveLength(1);
    expect(await env.rows("SELECT name FROM crm_pipelines WHERE tenant_id=$1 ORDER BY name", [ex.tenantId]))
      .toEqual([{ name: "Custom & bridal" }, { name: "Old" }]);
    expect(await env.rows("SELECT r.subject, r.timing_hours FROM message_templates t JOIN message_template_revisions r "
      + "ON r.tenant_id=t.tenant_id AND r.template_id=t.id AND r.revision=t.current_revision "
      + "WHERE t.tenant_id=$1 AND t.agent_kind='appointment_reminder'", [ex.tenantId])).toEqual([{ subject: "Mine", timing_hours: 48 }]);
  });

  it.each(["same", "other", "different-template"] as const)("handles concurrent apply (%s)", async (mode) => {
    const { tenantId, ownerId } = await env.freshTenant();
    const other = mode === "same" ? ownerId : (await env.addMember(tenantId, "owner")).userId;
    const res = await Promise.allSettled([
      s(tenantId, ownerId).applyTemplate({ templateId: "jewelry", timeZone: "UTC" }),
      s(tenantId, other).applyTemplate({ templateId: mode === "different-template" ? "agency" : "jewelry", timeZone: "UTC" }),
    ]);
    const c = await counts(tenantId), ok = res.filter((r) => r.status === "fulfilled").map((r) => r.value);
    expect([c.tenant_setups, c.actions, c.outbox, c.crm_pipelines, c.booking_pages]).toEqual([1, 1, 1, 1, 1]);
    if (mode === "different-template") {
      expect([ok.length, (res.find((r) => r.status === "rejected") as PromiseRejectedResult).reason])
        .toEqual([1, expect.objectContaining({ details: { reason: "template_already_applied" } })]);
    } else expect([ok.length, ok.map((r) => r.replayed).sort(), ok[0]!.actionId]).toEqual([2, [false, true], ok[1]!.actionId]);
  });

  it("stays <= 10 queries per template, applies all < 10s, and handles publish/update/races/guards", async () => {
    for (const id of INDUSTRY_TEMPLATE_IDS) {
      const { tenantId, ownerId } = await env.freshTenant(), tally = { n: 0 };
      const h: ActionHandler = { ...applyTemplateHandler, handle: (i) => applyTemplateHandler.handle({ ...i, tx: countTx(i.tx, tally) }) };
      await dispatchDirect(env, { [TEMPLATE_APPLY_ACTION]: h }, tenantId, ownerId,
        mkCmd(tenantId, TEMPLATE_APPLY_ACTION, "tenant_setup", tenantId, req(id), `template:${id}`));
      expect(tally.n).toBeGreaterThan(0);
      expect(tally.n).toBeLessThanOrEqual(10);
    }
    const warm = await env.freshTenant();
    await s(warm.tenantId, warm.ownerId).applyTemplate({ templateId: "agency", timeZone: "UTC" });
    const each = await Promise.all(INDUSTRY_TEMPLATE_IDS.map(() => env.freshTenant())), t0 = performance.now();
    for (const [i, tpl] of INDUSTRY_TEMPLATE_IDS.entries())
      await s(each[i]!.tenantId, each[i]!.ownerId).applyTemplate(req(tpl));
    expect(performance.now() - t0).toBeLessThan(10_000);

    const a = await env.freshTenant(), b = await env.freshTenant(), sess = s(a.tenantId, a.ownerId);
    const page = (await sess.applyTemplate({ templateId: "jewelry", timeZone: "UTC" })).result.bookingPageId;
    const onK = randomUUID(), on = await sess.setBookingPagePublished(page, { published: true }, onK);
    const offK = randomUUID(), off = await sess.setBookingPagePublished(page, { published: false }, offK);
    expect([on.result.changed, (await sess.setBookingPagePublished(page, { published: false }, randomUUID())).result.changed,
      await sess.setBookingPagePublished(page, { published: true }, onK),
      await sess.setBookingPagePublished(page, { published: false }, offK)])
      .toEqual([true, false, { ...on, replayed: true }, { ...off, replayed: true }]);

    const orig = await pageRow(a.tenantId, page), key = randomUUID();
    const f = await sess.updateBookingPage(page, { changes: { title: "  Visit us  ", description: "  Rings.  " } }, key);
    expect(f).toMatchObject({ result: { pageId: page, title: "Visit us", description: "Rings.", changed: true }, replayed: false });
    expect([await pageRow(a.tenantId, page), (await sess.getSetup()).applied?.bookingPageTitle])
      .toEqual([{ title: "Visit us", description: "Rings.", published: orig.published }, "Visit us"]);
    expect((await sess.updateBookingPage(page, { changes: { title: "Book" } }, randomUUID())).result)
      .toMatchObject({ title: "Book", description: "Rings." });
    expect((await sess.updateBookingPage(page, { changes: { description: null } }, randomUUID())).result)
      .toMatchObject({ title: "Book", description: null, changed: true });
    expect([await sess.updateBookingPage(page, { changes: { title: "  Visit us  ", description: "  Rings.  " } }, key),
      (await sess.updateBookingPage(page, { changes: { description: null } }, randomUUID())).result.changed])
      .toEqual([{ ...f, replayed: true }, false]);
    expect(await env.count("SELECT o.event_type FROM outbox o JOIN actions ac ON ac.tenant_id=o.tenant_id AND ac.id=o.action_id "
      + "WHERE o.tenant_id=$1 AND ac.idempotency_key=$2", [a.tenantId, key])).toBe(1);
    const edits = await Promise.all([sess.updateBookingPage(page, { changes: { title: "1", description: "A" } }, randomUUID()),
      sess.updateBookingPage(page, { changes: { title: "2", description: "B" } }, randomUUID())]);
    const fin = await pageRow(a.tenantId, page);
    expect(edits.every((e) => !e.replayed)).toBe(true);
    expect([{ title: "1", description: "A" }, { title: "2", description: "B" }])
      .toContainEqual({ title: fin.title, description: fin.description });

    const chg = { changes: { description: "Hijacked" } }, st = (await env.addMember(a.tenantId, "staff")).userId;
    const actsBef = await env.count("SELECT 1 FROM actions WHERE tenant_id=$1 AND action_type='booking.page.update'", [a.tenantId]);
    for (const [actor, t, id] of [[b.ownerId, b.tenantId, page], [a.ownerId, a.tenantId, randomUUID()],
      [a.ownerId, a.tenantId, "not-a-page"]] as const) {
      await expect(s(t, actor).setBookingPagePublished(id, { published: true }, randomUUID())).rejects.toBeInstanceOf(NotFound);
      await expect(s(t, actor).updateBookingPage(id, chg, randomUUID())).rejects.toBeInstanceOf(NotFound);
    }
    for (const [id, bPub, bUpd] of [[page, { published: true }, chg], [randomUUID(), { published: true }, chg],
      ["not-a-page", { published: true }, chg], [page, { published: "yes" }, { changes: {} }]] as const) {
      await expect(s(a.tenantId, st).setBookingPagePublished(id, bPub, randomUUID())).rejects.toBeInstanceOf(TenantDenied);
      await expect(s(a.tenantId, st).updateBookingPage(id, bUpd, randomUUID())).rejects.toBeInstanceOf(TenantDenied);
    }
    for (const body of [{ changes: {} }, { changes: { title: "  " } }, { changes: { title: null } },
      { changes: { description: "x".repeat(2001) } }, { changes: { published: true } }, {}])
      await expect(sess.updateBookingPage(page, body as never, randomUUID())).rejects.toMatchObject({ code: "ValidationFailed" });
    expect([await pageRow(a.tenantId, page),
      await env.count("SELECT 1 FROM actions WHERE tenant_id=$1 AND action_type='booking.page.update'", [a.tenantId])])
      .toEqual([fin, actsBef]);
    const runU = (actor: string, target: string, payloadPage: string) =>
      dispatchDirect(env, { [BOOKING_PAGE_UPDATE_ACTION]: updateBookingPageHandler }, a.tenantId, actor,
        mkCmd(a.tenantId, BOOKING_PAGE_UPDATE_ACTION, "booking_page", target, { pageId: payloadPage, changes: { description: "Dir" } }));
    await expect(runU(a.ownerId, page, randomUUID())).rejects.toBeDefined();
    await expect(runU(st, page, page)).rejects.toBeInstanceOf(TenantDenied);
    expect((await pageRow(a.tenantId, page)).description).not.toBe("Dir");
  });
});

describe("general template and confirmed facts (IT-6, IT-12)", () => {
  const facts = (t: string) => env.one("SELECT display_name, description, services, hours, time_zone, tone, policies, fact_marks, "
    + "revision, updated_by FROM business_profiles WHERE tenant_id=$1", [t]);
  const err = (work: Promise<unknown>) => work.then(() => "no error", (e: unknown) => e);
  const differ = { code: "Conflict", details: { reason: "setup_facts_differ" } };
  const run = (t: { tenantId: string; ownerId: string }, payload: ReturnType<typeof req>, actor = t.ownerId) =>
    dispatchDirect(env, { [TEMPLATE_APPLY_ACTION]: applyTemplateHandler }, t.tenantId, actor,
      mkCmd(t.tenantId, TEMPLATE_APPLY_ACTION, "tenant_setup", t.tenantId, payload, `template:${payload.templateId}`));

  it("lists general on request only", async () => {
    const { tenantId, ownerId } = await env.freshTenant(), ids = async (opts?: { general?: boolean }) =>
      (await s(tenantId, ownerId).getSetup(opts)).templates.map((x) => x.id);
    const four = INDUSTRY_TEMPLATE_IDS.filter((id) => id !== "general");
    expect([await ids(), await ids({ general: false }), await ids({ general: true })]).toEqual([four, four, [...INDUSTRY_TEMPLATE_IDS]]);
  });

  it("saves the facts in the same action, with the owner's mark on each changed value only", async () => {
    const { tenantId, ownerId } = await env.freshTenant("Halden & Rowe"), first = await env.addMember(tenantId, "owner");
    const sess = s(tenantId, ownerId);
    await s(tenantId, first.userId).updateBusiness({ expectedRevision: 1, changes: {
      services: FACTS.services, tone: "Warm.", policies: [{ title: "Refunds", text: "Ten days." }] } }, randomUUID());
    const before = await facts(tenantId), other = await facts(env.b);
    const ap = await sess.applyTemplate(req("general", "Europe/London", { expectedRevision: 2, displayName: "  Rowe Pianos " }));
    const after = await facts(tenantId), owner = await env.one<{ id: string }>(
      "SELECT id FROM tenant_members WHERE tenant_id=$1 AND user_id=$2", [tenantId, ownerId]);
    const mark = { setBy: owner.id, setAt: NOW, revision: 3 };
    expect(after).toEqual({ ...before, display_name: "Rowe Pianos", description: FACTS.description, hours: HOURS,
      time_zone: "Europe/London", revision: 3, updated_by: ownerId,
      fact_marks: { ...before.fact_marks, displayName: mark, description: mark, hours: mark, timeZone: mark } });
    expect([before.fact_marks.services.setBy, after.fact_marks.services]).toEqual([first.memberId, before.fact_marks.services]);
    expect([(await env.one("SELECT name FROM tenants WHERE tenant_id=$1", [tenantId])).name, await facts(env.b)])
      .toEqual(["Rowe Pianos", other]);

    const saved = await env.one("SELECT a.payload, a.result, o.payload AS event FROM actions a JOIN outbox o ON o.tenant_id=a.tenant_id "
      + "AND o.action_id=a.id WHERE a.tenant_id=$1 AND a.id=$2", [tenantId, ap.actionId]);
    expect(saved.payload).toEqual(req("general", "Europe/London", { expectedRevision: 2 }));
    for (const out of [ap, saved.result, saved.event])
      expect(JSON.stringify(out)).not.toMatch(/Rowe|Tuning|Repairs|repair pianos|10:30|24:00/);
    expect(await sess.getSetup()).toMatchObject({ timeZone: "Europe/London", applied: { templateId: "general", published: false } });
  });

  it("leaves the zone of an industry template unmarked", async () => {
    const { tenantId, ownerId } = await env.freshTenant();
    await s(tenantId, ownerId).applyTemplate(req("agency", "Europe/London"));
    const row = await facts(tenantId);
    expect([row.time_zone, row.fact_marks, row.description, row.hours]).toEqual(["Europe/London", {}, null, null]);
    expect(await err(s(tenantId, ownerId).applyTemplate(req("general", "Europe/London", { expectedRevision: 2 }))))
      .toMatchObject({ code: "Conflict", details: { reason: "template_already_applied" } });
    expect(await facts(tenantId)).toEqual(row);
  });

  it("replays the same facts for any owner and refuses other facts", async () => {
    const t = await env.freshTenant(), o2 = (await env.addMember(t.tenantId, "owner")).userId, sess = s(t.tenantId, t.ownerId);
    const first = await sess.applyTemplate(req("general", "Europe/London")), kept = await facts(t.tenantId);
    const n = await counts(t.tenantId), again = { ...first, replayed: true };
    const reordered = { hours: Object.fromEntries(Object.entries(HOURS).reverse()) };
    for (const [actor, patch] of [[t.ownerId, {}], [o2, {}], [o2, { expectedRevision: 2 }], [t.ownerId, reordered]] as const)
      expect(await s(t.tenantId, actor).applyTemplate(req("general", "Europe/London", patch))).toEqual(again);
    for (const patch of [{ displayName: "Rowe" }, { description: "Pianos." }, { services: ["Repairs", "Tuning"] },
      { hours: { ...HOURS, wed: NINE } }]) {
      expect(await err(sess.applyTemplate(req("general", "Europe/London", patch)))).toMatchObject(differ);
      expect(await err(s(t.tenantId, o2).applyTemplate(req("general", "Europe/London", patch)))).toMatchObject(differ);
    }
    expect(await err(sess.applyTemplate(req("general", "UTC")))).toMatchObject(differ);
    expect(await err(sess.applyTemplate(req("agency")))).toMatchObject({ details: { reason: "template_already_applied" } });
    expect([await counts(t.tenantId), await facts(t.tenantId)]).toEqual([n, kept]);
    // The owner edits a fact later: the replay still answers from what was applied.
    await sess.updateBusiness({ expectedRevision: 2, changes: { displayName: "Rowe & Daughters" } }, randomUUID());
    expect(await sess.applyTemplate(req("general", "Europe/London"))).toEqual(again);
    expect((await facts(t.tenantId)).display_name).toBe("Rowe & Daughters");
  });

  it("trims the facts and the zone on both sides, also after a direct dispatch", async () => {
    const [t, u] = [await env.freshTenant(), await env.freshTenant()];
    const spaced = req("general", " UTC ", { displayName: " Rowe Pianos ", description: `${FACTS.description}\n`, services: [" Tuning", "Repairs "] });
    await run(t, spaced);
    expect(await facts(t.tenantId)).toMatchObject({ display_name: "Rowe Pianos", services: FACTS.services, time_zone: "UTC" });
    for (const body of [spaced, req("general")]) expect(await s(t.tenantId, t.ownerId).applyTemplate(body)).toMatchObject({ replayed: true });
    const sess = s(u.tenantId, u.ownerId), first = await sess.applyTemplate(req("agency", " UTC "));
    expect([first.result.timeZone, await sess.applyTemplate(req("agency", " UTC "))]).toEqual(["UTC", { ...first, replayed: true }]);
  });

  it.each(["agency", "general"] as const)("aborts %s when the profile update changes no row (IT-4)", async (id) => {
    const t = await env.freshTenant(), command = mkCmd(t.tenantId, TEMPLATE_APPLY_ACTION, "tenant_setup", t.tenantId, req(id), `template:${id}`);
    const { idempotencyKey: _key, ...bound } = command;
    const work = env.database.db.tenant(t.tenantId, (tx) => {
      const query = (text: string, values?: unknown[]) => tx.query(text.replace(/^(UPDATE business_profiles .*?WHERE tenant_id=\$\d+)/s, "$1 AND false"), values);
      return applyTemplateHandler.handle({ tx: { ...tx, query } as typeof tx, command, config: {}, now: env.clock.now(), clock: env.clock.now,
        generateId: randomUUID, actionId: randomUUID, binding: { ...bound, tenantId: t.tenantId, actorId: t.ownerId } });
    });
    expect(await err(work)).toBeInstanceOf(NotFound);
    expect((await counts(t.tenantId)).tenant_setups).toBe(0);
  });

  // On the free plan the winner also uses up the one bookable resource, and the loser must not hear `plan_limit` (PL-27).
  it.each([["the same facts", req("general"), req("general"), null],
    ["other facts", req("general"), req("general", "UTC", { displayName: "Rowe" }), "setup_facts_differ"],
    ["another zone", req("general"), req("general", "Europe/London"), "setup_facts_differ"],
    ["general, then another template", req("general"), req("agency"), "template_already_applied"],
    ["another template, then general", req("agency"), req("general"), "template_already_applied"],
  ].flatMap(([name, ...rest]) => [false, true].map((free) => [name, free ? "the free plan" : "no plan", free, ...rest] as const)) as
    [string, string, boolean, ReturnType<typeof req>, ReturnType<typeof req>, string | null][],
  )("answers the loser of a race: %s, on %s", async (_, _plan, free, first, late, reason) => {
    const twoOwners = async () => {
      const t = await env.freshTenant(), o2 = (await env.addMember(t.tenantId, "owner")).userId;
      if (free) await env.rows("INSERT INTO tenant_plans (tenant_id,free_tier,created_at,updated_at) VALUES ($1,true,now(),now())", [t.tenantId]);
      return { t, o2 };
    };
    const { t, o2 } = await twoOwners();
    // The other owner wins right after this request read "no setup yet".
    let reads = 0;
    const db = env.database.db, winner = () => s(t.tenantId, o2).applyTemplate(first);
    const lost = env.session(t.tenantId, t.ownerId, { db: { ...db, tenant: async (id, work, opts) => {
      const n = ++reads, out = await db.tenant(id, work, opts);
      if (n === 2) await winner();
      return out;
    } } as typeof db });
    const res = await err(lost.applyTemplate(late).then((r) => ({ replayed: r.replayed })));
    expect(reads).toBeGreaterThan(2);
    if (reason) expect(res).toMatchObject({ code: "Conflict", details: { reason } }); else expect(res).toBe("no error");
    const c = await counts(t.tenantId);
    expect([c.tenant_setups, c.actions, c.outbox, c.booking_pages, (await facts(t.tenantId)).display_name])
      .toEqual([1, 1, 1, 1, first.templateId === "general" ? "Rowe Pianos" : "Halden & Rowe"]);

    const { t: both, o2: b2 } = await twoOwners();
    const all = await Promise.allSettled([s(both.tenantId, both.ownerId).applyTemplate(first), s(both.tenantId, b2).applyTemplate(late)]);
    const refused = all.flatMap((r) => r.status === "rejected" ? [r.reason] : []);
    expect(refused).toMatchObject(reason ? [{ code: "Conflict", details: { reason } }] : []);
    const bc = await counts(both.tenantId);
    expect([bc.tenant_setups, bc.actions, bc.outbox, bc.booking_pages]).toEqual([1, 1, 1, 1]);
  });

  it.each([["agency", "general"], ["general", "agency"]] as const)(
    "applies %s while %s waits for the profile row: the second one sees the setup, not a stale revision", async (first, second) => {
      const t = await env.freshTenant(), db = env.database.db;
      let release!: () => void, holding!: (pid: number) => void;
      const gate = new Promise<void>((r) => { release = r; }), held = new Promise<number>((r) => { holding = r; });
      const won = dispatchDirect(env, { [TEMPLATE_APPLY_ACTION]: { ...applyTemplateHandler, handle: async (i) => {
        const out = await applyTemplateHandler.handle(i);
        holding((await i.tx.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid);
        await gate;
        return out;
      } } }, t.tenantId, t.ownerId, mkCmd(t.tenantId, TEMPLATE_APPLY_ACTION, "tenant_setup", t.tenantId, req(first), `template:${first}`));
      const pid = await held;
      // Straight to the handler: the dispatcher's plan lock would make the two take turns before the profile row matters.
      const command = mkCmd(t.tenantId, TEMPLATE_APPLY_ACTION, "tenant_setup", t.tenantId, req(second), `template:${second}`);
      const { idempotencyKey: _key, ...bound } = command;
      const lost = err(db.tenant(t.tenantId, (tx) => applyTemplateHandler.handle({ tx, command, config: {}, now: env.clock.now(),
        clock: env.clock.now, generateId: randomUUID, actionId: randomUUID, binding: { ...bound, tenantId: t.tenantId, actorId: t.ownerId } })));
      await waitForLock(env.database.pool, pid).finally(release);
      await won;
      expect(await lost).toMatchObject({ code: "Conflict", details: { reason: "template_already_applied" } });
      expect((await counts(t.tenantId)).tenant_setups).toBe(1);
    });

  it("writes nothing on a stale revision, and the same key works with the new one", async () => {
    const t = await env.freshTenant(), sess = s(t.tenantId, t.ownerId);
    // A Settings save lands after the screen read the profile, before the apply runs.
    const racing = env.session(t.tenantId, t.ownerId, { db: afterFirstTenantTx(env, () =>
      sess.updateBusiness({ expectedRevision: 1, changes: { description: "Saved in Settings." } }, randomUUID())) });
    const stale = { code: "Conflict", details: { reason: "stale_revision", currentRevision: 2 } };
    expect(await err(racing.applyTemplate(req("general")))).toMatchObject(stale);
    expect(await err(run(t, req("general")))).toMatchObject(stale);
    expect([(await facts(t.tenantId)).description, (await counts(t.tenantId)).tenant_setups,
      await env.count("SELECT 1 FROM actions WHERE tenant_id=$1 AND action_type=$2", [t.tenantId, TEMPLATE_APPLY_ACTION])])
      .toEqual(["Saved in Settings.", 0, 0]);
    expect((await sess.applyTemplate(req("general", "UTC", { expectedRevision: 2 }))).replayed).toBe(false);
    expect((await facts(t.tenantId)).description).toBe(FACTS.description);
  });

  it.each(["setup", "settings"] as const)("waits for a save that is still open, then refuses the old revision: %s", async (via) => {
    const t = await env.freshTenant(), sess = s(t.tenantId, t.ownerId);
    const save = await holdLock(env.service, "UPDATE business_profiles SET description='Saved first.', revision=revision+1 WHERE tenant_id=$1", [t.tenantId]);
    const late = err(via === "setup" ? sess.applyTemplate(req("general"))
      : sess.updateBusiness({ expectedRevision: 1, changes: { description: "Saved second." } }, randomUUID()));
    await waitForLock(env.database.pool, save.pid).finally(save.release);
    expect(await late).toMatchObject({ code: "Conflict", details: { reason: "stale_revision", currentRevision: 2 } });
    expect([(await facts(t.tenantId)).description, (await counts(t.tenantId)).tenant_setups]).toEqual(["Saved first.", 0]);
  });

  it("checks the owner first, then the shape, and stores nothing for a refused request", async () => {
    const t = await env.freshTenant(), staff = (await env.addMember(t.tenantId, "staff")).userId, sess = s(t.tenantId, t.ownerId);
    const before = await facts(t.tenantId), bare = { templateId: "general", timeZone: "UTC" };
    for (const body of [req("general"), bare]) {
      await expect(s(t.tenantId, staff).applyTemplate(body)).rejects.toBeInstanceOf(TenantDenied);
      await expect(s(env.b, t.ownerId).applyTemplate(body)).rejects.toBeInstanceOf(TenantDenied);
    }
    await expect(run(t, req("general"), staff)).rejects.toBeInstanceOf(TenantDenied);
    const closed = Object.fromEntries(Object.keys(HOURS).map((day) => [day, null]));
    for (const body of [bare, { ...req("general"), templateId: "agency" }, req("general", "UTC", { services: [] }),
      req("general", "UTC", { hours: closed }),
      req("general", "UTC", { hours: { ...HOURS, mon: { open: "09:00", close: "09:20" } } })]) {
      expect(await err(sess.applyTemplate(body))).toMatchObject({ code: "ValidationFailed" });
      expect(await err(run(t, body as ReturnType<typeof req>))).toMatchObject({ code: "ValidationFailed" });
    }
    expect(await err(sess.applyTemplate({ ...req("general"), templateId: "bakery" }))).toBeInstanceOf(NotFound);
    expect(await err(sess.applyTemplate(req("general", "Mars/Olympus")))).toMatchObject({ status: 422, reason: "invalid_time_zone" });
    expect([await facts(t.tenantId), Object.values(await counts(t.tenantId)).every((n) => n === 0)]).toEqual([before, true]);
  });
});
