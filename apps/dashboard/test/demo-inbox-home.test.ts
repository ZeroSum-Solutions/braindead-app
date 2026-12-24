// Demo Inbox, Home results, and deal details (inbox-home.md).
import { describe, expect, it } from "vitest";
import { homeBriefingSchema, homeResultsSchema, replyRecordSchema, threadDetailSchema, threadPageSchema } from "@zs/contracts";
import { isDealChanged } from "../src/lib/api/errors";
import { DEMO_BUSINESS_SUBJECT, DEMO_PIPELINE, REPAIR_ID, STAGE_IDS } from "../src/lib/api/demo/seed";
import { type DemoWithClock, expectFail, expectFails, failure, FB, makeDemo, mkKeys, NF, NY } from "./fixture-kit";

const [NOW, BAD_ID] = [new Date("2026-10-18T13:00:00.000Z"), "00000000-0000-4000-8000-999999999999"];
const WEEK = { zone: NY, weekStart: "monday" as const };
const [adapter, key] = [() => makeDemo(NOW), mkKeys("inbox")];
const thread = async (api: DemoWithClock, name: string) => {
  const s = (await api.listThreads({ limit: 100 })).items.find((i) => i.name === name);
  if (!s) throw new Error(`no thread for ${name}`);
  return api.getThread(s.id);
};

describe("demo adapter: inbox, home results, and deal details", () => {
  it("lists/pages threads, orders entries oldest-first, and checks bad IDs", async () => {
    const api = adapter(), page = await api.listThreads({ limit: 100 });
    threadPageSchema.parse({ ...page, limit: 100, offset: 0, nextOffset: null });
    const byName = (n: string) => page.items.find((i) => i.name === n)!;
    const vis = byName("M. Okafor"), times = page.items.map((i) => i.lastActivityAt);
    expect(page.items.map((i) => i.name)).toEqual(expect.arrayContaining([
      "Linnea Castellanos", "Noor Haddad", "Marguerite Okafor", "M. Okafor", "Teo Lindqvist", "Celeste Vandermeer"]));
    expect([[...times].sort().reverse(), vis, byName("Linnea Castellanos"), byName("Noor Haddad"), byName("Marguerite Okafor")])
      .toMatchObject([times, { kind: "visitor", id: `v_${vis.intakeItemId}`, contactId: null, needsReview: true,
        needsReply: false, drafts: 0 }, { kind: "customer", needsReply: true, preview: "Looking at sapphire halos." },
      { needsReply: true, drafts: 1 }, { needsReply: false, drafts: 0 }]);
    const seen: string[] = [];
    for (let p = 0, cursor: string | undefined; p < 10; p++) {
      const next = await api.listThreads({ limit: 2, ...(cursor ? { cursor } : {}) });
      seen.push(...next.items.map((i) => i.id));
      if (!next.nextCursor) break;
      cursor = next.nextCursor;
    }
    const d = threadDetailSchema.parse(await thread(api, "Noor Haddad"));
    expect([seen, d.entries.map((e) => e.type), d.entries[0]?.type === "request" && Boolean(d.entries[0].booking?.startsAt),
      d.entries[1]?.type === "reply" && d.entries[1].reply.status, d.olderEntries])
      .toEqual([page.items.map((i) => i.id), ["request", "reply"], true, "draft", false]);
    expect(d.entries[0]).toMatchObject({ type: "request", channel: "booking_page", notes: expect.stringContaining("engraving") });
    await expectFails([[api.getThread("x_nope"), NF], [api.getThread(`c_${BAD_ID}`), NF]]);
  });

  it("drafts, approves, discards, enforces conflicts/400/403, replays, and links visitor", async () => {
    const api = adapter(), linnea = await thread(api, "Linnea Castellanos");
    const dr = (contactId: string, subject: string | null, body: string, k = key()) => api.draftReply({ contactId, subject, body }, k);
    const draft = replyRecordSchema.parse(await dr(linnea.contactId!, null, "  Hello Linnea, sapphire halos are ready to view.  "));
    expect([draft, (await thread(api, "Linnea Castellanos")).drafts]).toMatchObject([
      { status: "draft", subject: DEMO_BUSINESS_SUBJECT, body: "Hello Linnea, sapphire halos are ready to view.", approvedAt: null }, 1]);
    api.advance(60_000);
    expect([await api.approveReply(draft.id, key()), await thread(api, "Linnea Castellanos")]).toMatchObject([
      { status: "approved", settledAt: null, approvedAt: new Date(NOW.getTime() + 60_000).toISOString() },
      { needsReply: false, drafts: 0 }]);
    await expectFail(api.discardReply(draft.id, key()), { kind: "conflict", reason: "not_draft",
      details: { reason: "not_draft", status: "approved" },
      message: "This reply is no longer a draft. Someone approved or discarded it first." });
    const custom = await dr(linnea.contactId!, " Your visit ", "See you Tuesday.");
    expect([custom.subject, (await api.discardReply(custom.id, key())).status,
      (await thread(api, "Linnea Castellanos")).entries.filter((e) => e.type === "reply").length]).toEqual(["Your visit", "discarded", 1]);
    await expectFails([[dr(linnea.contactId!, null, "   "), { kind: "validation", status: 400 }],
      [dr(BAD_ID, null, "Hi"), { ...FB, status: 403 }]]);
    const dDraft = (await thread(api, "Dashiell Moreau")).entries.find((e) => e.type === "reply" && e.reply.status === "draft")!;
    await expectFail(api.approveReply(dDraft.type === "reply" ? dDraft.reply.id : "", key()), { kind: "conflict", reason: "no_email" });
    const nDraft = (await thread(api, "Noor Haddad")).entries.find((e) => e.type === "reply")!;
    const nId = nDraft.type === "reply" ? nDraft.reply.id : "";
    api.approveReplyElsewhere(nId);
    await expectFail(api.approveReply(nId, key()), { reason: "not_draft", details: { status: "approved" } });
    const opts = key();
    api.loseNextResponse();
    await expectFail(dr(linnea.contactId!, null, "Once only.", opts), { kind: "network" });
    const rep = await dr(linnea.contactId!, null, "Once only.", opts);
    expect((await thread(api, "Linnea Castellanos")).entries.filter((e) => e.type === "reply" && e.reply.id === rep.id)).toHaveLength(1);
    const vis = (await api.listThreads({ limit: 100 })).items.find((i) => i.name === "M. Okafor")!;
    const hasClasp = async () =>
      (await thread(api, "Marguerite Okafor")).entries.some((e) => e.type === "request" && e.notes === "Clasp keeps opening.");
    expect(await hasClasp()).toBe(false);
    const item = (await api.listIntakeItems({ status: "possible_match" })).items.find((r) => r.id === vis.intakeItemId)!;
    await api.linkIntakeItem({ itemId: item.id, contactId: item.matchedContactIds[0]! }, key());
    await expectFail(api.getThread(vis.id), NF);
    expect([await hasClasp(), (await thread(api, "Marguerite Okafor")).needsReply]).toEqual([true, true]);
  });

  it("counts the briefing from the same data, and starts the next one where the last was opened (H-9, H-10)", async () => {
    const api = adapter(), read = async () => homeBriefingSchema.parse(await api.getBriefing(NY));
    const counts = async () => Object.fromEntries((await read()).lines.map((l) => [l.kind, l.count]));
    const first = await read(), threads = (await api.listThreads({ limit: 100 })).items;
    expect(first).toMatchObject({ asOf: NOW.toISOString(), since: "2026-10-17T13:00:00.000Z", opened: false, setup: null });
    expect(await counts()).toMatchObject({ approvals: (await api.countApprovals()).pending,
      threads: threads.filter((t) => t.needsReply || t.needsReview).length });
    expect(await api.openBriefing({ asOf: first.asOf }, key())).toEqual({ openedAt: first.asOf, since: first.since });
    api.advance(60_000);
    const before = (await counts()).new_leads ?? 0;
    await api.createOrFindContact({ displayName: "Lior Benzaquen", email: "lior@example.com", phone: null }, key());
    expect([await counts(), (await read()).opened, (await read()).since]).toMatchObject([{ new_leads: before + 1 }, true, first.since]);
    api.advance(4 * 3_600_000);
    expect([await counts(), (await read()).opened, (await read()).since]).toMatchObject([{ new_leads: 1 }, false, first.asOf]);
    api.actAs("staff");
    expect([await counts(), (await read()).since]).toEqual([expect.not.objectContaining({ approvals: expect.anything() }),
      "2026-10-17T17:01:00.000Z"]);
    await expectFail(api.getBriefing("Mars/Olympus"), { kind: "validation" });
  });

  it("computes home results and updates deal details/wonAt/revenue with validation", async () => {
    const api = adapter(), res = homeResultsSchema.parse(await api.getResults(WEEK));
    expect([res.thisWeek, res.lastWeek, res.wonDeals, res.bookings.thisWeek, res.bookings.bySource.map((i) => i.source), res.revenue])
      .toEqual([{ from: "2026-10-12T04:00:00.000Z", to: "2026-10-19T04:00:00.000Z" },
        { from: "2026-10-05T04:00:00.000Z", to: "2026-10-11T13:00:00.000Z" }, { thisWeek: 2, lastWeek: 1 },
        res.bookings.bySource.reduce((s, i) => s + i.thisWeek, 0), ["website", "owner"],
        [{ currency: "USD", thisWeek: 1_375_000, lastWeek: 125_000, bySource: [
          { source: "website", thisWeek: 735_000, lastWeek: 0 }, { source: "walk_in", thisWeek: 640_000, lastWeek: 0 },
          { source: "referral", thisWeek: 0, lastWeek: 125_000 }] }]]);
    expect(res.leads).toMatchObject({ thisWeek: 2, lastWeek: 3,
      bySource: [{ source: "website", thisWeek: 1, lastWeek: 0 }, { source: "manual", thisWeek: 1, lastWeek: 3 }] });
    const { slots } = await api.getSlots({ resourceId: REPAIR_ID, from: "2026-10-19T04:00:00.000Z", to: "2026-10-26T04:00:00.000Z" });
    await api.createBooking({ resourceId: REPAIR_ID, startsAt: slots[0]!.startsAt }, key());
    await api.createOrFindContact({ displayName: "Lior Benzaquen", email: "lior@example.com", phone: null }, key());
    const after = await api.getResults(WEEK), sun = await adapter().getResults({ zone: NY, weekStart: "sunday" });
    expect([after.bookings.thisWeek, after.bookings.bySource[1]!.thisWeek, after.leads.bySource[1]!.thisWeek,
      sun.thisWeek.from, sun.lastWeek]).toEqual([res.bookings.thisWeek + 1, res.bookings.bySource[1]!.thisWeek + 1,
      res.leads.bySource[1]!.thisWeek + 1, "2026-10-18T04:00:00.000Z",
      { from: "2026-10-11T04:00:00.000Z", to: "2026-10-11T13:00:00.000Z" }]);
    await expectFail(adapter().getResults({ zone: "Mars/Olympus", weekStart: "monday" }), { kind: "validation" });

    const deal = (await api.listDeals()).items.find((i) => i.title === "Matching wedding bands")!;
    const money = { amountMinor: 520_000, currency: "USD" };
    const setD = (id: string, rev: number, value: { amountMinor: number; currency: string } | null, leadSource: "referral" | null = null) =>
      api.setDealDetails({ dealId: id, expectedRevision: rev, value, leadSource }, key());
    const upd = await setD(deal.id, deal.revision, money, "referral");
    const stale = await failure(setD(deal.id, deal.revision, null));
    const moved = await api.moveDealStage(
      { dealId: deal.id, pipelineId: DEMO_PIPELINE.id, stageId: STAGE_IDS.delivered, expectedRevision: upd.revision }, key());
    const won = await api.getResults(WEEK);
    const back = await api.moveDealStage(
      { dealId: deal.id, pipelineId: DEMO_PIPELINE.id, stageId: STAGE_IDS.inquiry, expectedRevision: moved.revision }, key());
    expect([deal, upd, isDealChanged(stale), stale?.details.currentRevision, won.revenue[0]!.thisWeek, won.wonDeals.thisWeek,
      (await api.listDeals()).items.find((i) => i.id === back.id)!.wonAt]).toMatchObject([
      { value: null, leadSource: "social", wonAt: null }, { value: money, leadSource: "referral", revision: deal.revision + 1 },
      true, deal.revision + 1, 1_375_000 + 520_000, 3, null]);
    expect(moved).not.toHaveProperty("wonAt");
    await expectFails([[setD(deal.id, back.revision, { amountMinor: -1, currency: "USD" }), { kind: "validation" }],
      [setD(deal.id, back.revision, { amountMinor: 1, currency: "usd" }), { kind: "validation" }], [setD(BAD_ID, 1, null), FB]]);
  });
});
