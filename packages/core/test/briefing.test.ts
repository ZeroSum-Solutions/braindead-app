// The briefing on Home (inbox-home.md H-9..H-13) under the runtime role, with the real follow-up agent and the fake model.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BRIEFING_OPEN_ACTION, BRIEFING_TARGET, TenantDenied, briefingText, homeBriefingSchema, type BriefingLineKind, type HomeBriefing } from "@zs/contracts";
import { cannotBeApproved } from "../src/approvals/index.js";
import { agentActorId, seatActorId, type Session } from "../src/index.js";
import { dayRange } from "../src/home/week.js";
import { DAY, HOUR, expectErr, holdWork, openFollowUpWorld, uid, waitForLock } from "./edge-helpers.js";

let w: Awaited<ReturnType<typeof openFollowUpWorld>>;
const iso = (ms: number) => new Date(ms).toISOString();
const read = async (s: Session = w.o(), zone = "UTC") => homeBriefingSchema.parse(await s.homeBriefing({ zone }));
const figures = (b: HomeBriefing) => Object.fromEntries(b.lines.map((l) => [l.kind, l.count])) as Partial<Record<BriefingLineKind, number>>;
const open = async (s: Session, asOf: string) => (await s.openBriefing({ asOf }, uid())).result;
const lead = async (s = w.o()) => (await s.upsertContact({ displayName: "Lead", email: `${uid()}@example.com` }, uid())).result.contact.id;
const book = async (startsAt: string, resourceId = w.resourceId) => (await w.o().createBooking({ resourceId, startsAt }, uid())).result.id;
/** What a templated run leaves behind for one booking. */
const decide = async (agent: "appointment_reminder" | "review_request", outcome: "queued" | "skipped", tenantId = w.a) => {
  const run = uid(), at = w.clk.clock.now();
  await w.exec("INSERT INTO agent_runs (tenant_id,id,agent,started_at,max_decisions) VALUES ($1,$2,$3,$4,10)", [tenantId, run, agent, at]);
  await w.exec(`INSERT INTO agent_decisions (tenant_id,id,run_id,agent_kind,subject_id,outcome,reason,message_id,created_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [tenantId, uid(), run, agent, uid(), outcome, outcome === "skipped" ? "no_address" : null,
    outcome === "queued" ? uid() : null, at]);
};
const received = async () => {
  const { id } = await w.one<{ id: string }>("SELECT id FROM inbound_email_addresses WHERE tenant_id=$1 AND status='active'", [w.a]);
  await w.runA(`INSERT INTO inbound_emails (tenant_id,id,address_id,provider,provider_email_id,from_address,subject,received_at,sender_key,created_at)
    VALUES ($1,$2,$3,'resend',$4,'sam@example.org','Ring sizing',$5,$6,$5)`, [w.a, uid(), id, uid(), w.clk.clock.now(), uid()]);
};
const unmatched = () => w.exec(`INSERT INTO intake_items (tenant_id,id,status,channel,page_id,submitted_name,submitted_email,notes,created_at)
  VALUES ($1,$2,'possible_match','widget',$3,'M.','m@example.org','Is it you?',$4)`, [w.a, uid(), w.pageId, w.clk.clock.now()]);
const newTenant = async () => {
  const tenantId = uid();
  await w.exec("INSERT INTO tenants (tenant_id,name) VALUES ($1,'Fresh')", [tenantId]);
  const [owner, staff] = [await w.addMember(tenantId, "owner"), await w.addMember(tenantId, "staff")];
  return { tenantId, o: () => w.session(owner.userId, tenantId), st: () => w.session(staff.userId, tenantId), staffId: staff.memberId };
};

beforeAll(async () => { w = await openFollowUpWorld("2026-10-20T12:00:00.000Z", true); });
afterAll(() => w?.close());

describe("figures (H-9, H-11)", () => {
  it("counts each line from the records, says the same figure in its text and shows nothing of another tenant", async () => {
    await w.nextEpoch();
    const now = () => w.clk.now, today = Math.floor(now() / DAY) * DAY;
    await w.dueInquiries(3); // 25 hours old by now, so none of them is a new lead.
    const day = today + DAY, drafted = (await w.sch()).drafted;
    await lead(); await lead();
    const cancelled = await book(iso(day + 14 * HOUR)); await book(iso(day + 15 * HOUR)); await book(iso(day + 16 * HOUR));
    await book(iso(day + DAY + 9 * HOUR)); await w.o().cancelBooking(cancelled, {}, uid());
    for (const o of ["queued", "queued", "skipped", "queued"] as const) await decide("appointment_reminder", o);
    await decide("review_request", "queued"); await decide("review_request", "queued", w.b);
    await w.ob().upsertContact({ displayName: "B", email: "b@example.com" }, uid());
    w.clk.now -= DAY; for (const k of ["appointment_reminder", "review_request"] as const) await decide(k, "queued"); // At `since`, not after it.
    w.clk.now += DAY;
    await received(); await unmatched(); // Neither is linked to a customer, and both wait for a review.
    // A person's own draft is no agent's work.
    await w.st().draftReply({ contactId: await lead(), body: "Yes, we do." }, uid());

    const b = await read(), at = new Date(now()), since = new Date(now() - DAY);
    expect(b).toMatchObject({ asOf: at.toISOString(), since: since.toISOString(), zone: "UTC", opened: false, setup: null });
    const threads = (await w.o().listThreads({ limit: 100 }, { includeEmail: true })).items;
    const truth: Partial<Record<BriefingLineKind, number>> = {
      approvals: await w.count("SELECT count(*) AS n FROM approvals WHERE tenant_id=$1 AND status='pending' AND expires_at>$2", [w.a, at]),
      threads: threads.filter((t) => t.needsReply || t.needsReview).length,
      bookings_today: await w.count(`SELECT count(*) AS n FROM bookings WHERE tenant_id=$1 AND status='confirmed'
        AND (starts_at AT TIME ZONE 'UTC')::date = ($2::timestamptz AT TIME ZONE 'UTC')::date`, [w.a, at]),
      new_leads: await w.count("SELECT count(*) AS n FROM crm_contacts WHERE tenant_id=$1 AND created_at>$2", [w.a, since]),
      reply_drafts: await w.count("SELECT count(*) AS n FROM agent_followups WHERE tenant_id=$1 AND outcome='drafted' AND created_at>$2", [w.a, since]),
      reminders: 3, review_requests: 1,
    };
    expect(figures(b)).toEqual(truth);
    expect(truth).toEqual({ approvals: 4, threads: 5, bookings_today: 2, new_leads: 3, reply_drafts: 3, reminders: 3, review_requests: 1 });
    expect(drafted).toBe(3);
    for (const l of b.lines) expect(l.text.match(/\d+/g), l.kind).toEqual([String(truth[l.kind])]);
    expect(b.lines.map((l) => [l.text, l.target, l.seat])).toEqual([
      ["4 approvals wait for you.", "approvals", null], ["5 conversations wait for you.", "inbox", null],
      ["2 bookings today.", "calendar", null], ["3 new leads.", "customers", null],
      ["Your Assistant drafted 3 replies.", "agents", "assistant"],
      ["Your Front desk queued 3 appointment reminders.", "agents", "front_desk"],
      ["Your Front desk queued 1 review request.", "agents", "front_desk"]]);
    // Staff may not approve, so they do not hear of it.
    const { approvals: _owner, ...rest } = truth;
    expect(figures(await read(w.st()))).toEqual(rest);
    expect(figures(await read(w.ob()))).toEqual({ new_leads: 1, review_requests: 1 });
  });

  it("counts a draft of the seat's own principal, and today in the zone that was asked for", async () => {
    await w.nextEpoch(); w.clk.now = Date.parse(iso(w.clk.now).slice(0, 10) + "T09:00:00.000Z");
    const contact = await lead(), at = w.clk.clock.now(), day = iso(w.clk.now).slice(0, 10);
    const since = new Date(w.clk.now - DAY), assistant = seatActorId(w.a, "assistant");
    for (const [by, drafted] of [[assistant, at], [agentActorId(w.a), at], [assistant, since], [seatActorId(w.a, "sales"), at]])
      await w.runA("INSERT INTO inbox_replies (tenant_id,id,contact_id,channel,subject,body,drafted_by,created_at) VALUES ($1,$2,$3,'email','Hi','Hello',$4,$5)",
        [w.a, uid(), contact, by, drafted]);
    expect(figures(await read()).reply_drafts).toBe(2);
    await book(`${day}T16:00:00.000Z`);
    // 09:00 UTC is 22:00 on the same day in Auckland (UTC+13), and 16:00 UTC is the day after there.
    expect([figures(await read()).bookings_today, figures(await read(w.o(), "Pacific/Auckland")).bookings_today]).toEqual([1, undefined]);
    // Midnight in Brisbane is 14:00 UTC: a booking at the end of today belongs to tomorrow, and starts tomorrow.
    await book(`${day}T14:00:00.000Z`);
    const brisbane = async () => figures(await read(w.o(), "Australia/Brisbane")).bookings_today;
    expect(await brisbane()).toBeUndefined();
    w.clk.now = Date.parse(`${day}T15:00:00.000Z`);
    expect(await brisbane()).toBe(2);
    for (const q of [{ zone: "Mars/Olympus" }, { since: iso(0) }]) await expectErr((async () => w.o().homeBriefing(q))(), "ValidationFailed");
  });

  it("takes a day with a clock change as long as it is", () => {
    const span = (at: string, zone: string) => { const r = dayRange(Date.parse(at), zone); return [iso(r.from), iso(r.to)]; };
    expect(span("2026-11-01T12:00:00Z", "America/New_York")).toEqual(["2026-11-01T04:00:00.000Z", "2026-11-02T05:00:00.000Z"]);
    expect(span("2026-03-08T12:00:00Z", "America/New_York")).toEqual(["2026-03-08T05:00:00.000Z", "2026-03-09T04:00:00.000Z"]);
    expect(span("2026-03-08T12:00:00Z", "America/Havana")).toEqual(["2026-03-08T05:00:00.000Z", "2026-03-09T04:00:00.000Z"]); // No midnight.
  });
});

describe("since the last briefing (H-10)", () => {
  it("keeps one briefing for 4 hours, then starts the next where that one was opened, and loses nothing in between", async () => {
    const t = await newTenant(), T0 = w.clk.now, s = t.o();
    await lead(s); // At the same instant as the read: told now, and not again next time.
    const first = await read(s);
    expect([first.since, first.opened, figures(first)]).toEqual([iso(T0 - DAY), false, { new_leads: 1 }]);
    w.clk.add(1_000); await lead(s); w.clk.add(1_000); // Comes in while the screen shows the first one.
    expect(await open(s, first.asOf)).toEqual({ openedAt: first.asOf, since: first.since });
    const again = await read(s);
    expect([again.opened, again.since, figures(again)]).toEqual([true, first.since, { new_leads: 2 }]);
    w.clk.now = T0 + 4 * HOUR - 1; await open(s, iso(w.clk.now)); // One millisecond too early.
    expect((await read(s)).since).toBe(first.since);
    w.clk.add(1);
    const next = await read(s);
    expect([next.opened, next.since, figures(next)]).toEqual([false, first.asOf, { new_leads: 1 }]);
    await open(s, next.asOf);
    // An older screen and a clock ahead of the server's cannot move it.
    await open(s, first.asOf); await open(s, iso(w.clk.now + DAY));
    expect(await read(s)).toMatchObject({ opened: true, since: first.asOf });
    w.clk.add(30 * DAY);
    const month = await read(s); // A month away from the phone is still "since the last one".
    expect([month.since, figures(month)]).toEqual([next.asOf, {}]);
    await open(s, iso(w.clk.now + DAY));
    expect(await w.one("SELECT opened_at, covers_from FROM home_briefings WHERE tenant_id=$1", [t.tenantId]))
      .toEqual({ opened_at: new Date(w.clk.now), covers_from: new Date(next.asOf) });
  });

  it("is one per member, opens once for two screens, and goes with its member", async () => {
    const m = await w.addMember(w.a, "staff"), s = () => w.session(m.userId), asOf = iso(w.clk.now);
    await open(s(), asOf);
    expect([(await read(s())).opened, (await read()).opened]).toEqual([true, false]);
    w.clk.add(5 * HOUR);
    const at = iso(w.clk.now), mine = "home_briefings WHERE tenant_id=$1 AND member_id=$2", ids = [w.a, m.memberId];
    const h = await holdWork((work) => w.fixture.a.run(work), (tx) => tx.query(`SELECT 1 FROM ${mine} FOR UPDATE`, ids));
    const both = Promise.all([open(s(), at), open(s(), at)]);
    await waitForLock(w.database.pool, h.pid); h.release(); await h.done;
    expect(await both).toEqual([{ openedAt: at, since: asOf }, { openedAt: at, since: asOf }]);
    await w.o().removeMember(m.memberId, uid());
    expect(await w.count(`SELECT count(*) AS n FROM ${mine}`, ids)).toBe(0);
    for (const run of [() => s().homeBriefing({}), () => s().openBriefing({ asOf: at }, uid())])
      await expect(run()).rejects.toBeInstanceOf(TenantDenied);
  });

  it("cannot be put in an owner's queue as a request", async () => {
    const action = { actionType: BRIEFING_OPEN_ACTION, target: { type: BRIEFING_TARGET, id: uid() }, payload: { asOf: iso(w.clk.now) } };
    await expectErr(w.st().requestApproval({ action, summary: "Open it" }, uid()), "ValidationFailed");
    expect(cannotBeApproved(BRIEFING_OPEN_ACTION)).toBe(true);
  });

  it("denies another tenant its times, and a read-only plan keeps the start it had", async () => {
    const t = await newTenant(), asOf = iso(w.clk.now); await open(t.o(), asOf);
    expect((await w.runB("SELECT 1 FROM home_briefings WHERE tenant_id=$1", [t.tenantId])).rowCount).toBe(0);
    await expect(w.runB("INSERT INTO home_briefings (tenant_id,member_id,opened_at,covers_from) VALUES ($1,$2,now(),now()-interval '1 day')",
      [t.tenantId, t.staffId])).rejects.toMatchObject({ code: "42501" });
    await w.exec(`INSERT INTO tenant_plans (tenant_id,plan,plan_interval,status,read_only_after,created_at,updated_at)
      VALUES ($1,'studio','month','canceled',$2,$2,$2)`, [t.tenantId, new Date(w.clk.now)]);
    w.clk.add(5 * HOUR);
    await expectErr(open(t.o(), iso(w.clk.now)), "Conflict", "plan_read_only");
    expect(await read(t.o())).toMatchObject({ since: asOf, opened: false });
  });
});

describe("no data yet (H-12)", () => {
  it("names the next setup step to an owner until the first record comes in", async () => {
    const t = await newTenant(), step = async (s = t.o()) => { const b = await read(s); return [b.lines, b.setup?.step ?? null, briefingText(b)]; };
    const quiet = "Nothing waits for you, nothing is booked today and nothing is new.";
    expect(await step()).toEqual([[], "choose_template", "Your business isn't set up yet. Choose a template to start."]);
    expect(await step(t.st())).toEqual([[], null, quiet]);
    await t.o().applyTemplate({ templateId: "agency", timeZone: "UTC" });
    expect((await step())[1]).toBe("publish_booking_page");
    const page = (await t.o().getSetup()).applied!.bookingPageId;
    await t.o().setBookingPagePublished(page, { published: true }, uid());
    expect((await step())[1]).toBe("share_booking_page");
    await lead(t.o());
    expect((await step()).slice(1)).toEqual([null, "1 new lead."]);
    w.clk.add(2 * DAY);
    expect(await step()).toEqual([[], null, quiet]);
  });
});
