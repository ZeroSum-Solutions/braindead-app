// outreach-sequencer.md OS-1, OS-10..OS-16, OS-18..OS-20 against local Postgres and FakeGmail.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createUnsubscribeSession, HARD_SUPPRESSED_COMPANIES, parseSealPrivateKey, type OutreachReport, type OutreachRunCounts,
} from "../../src/index.js";
import {
  ADDR, createRig, createWorld, DAY, MINUTE, MONDAY_0700_LA, OPEN, OTHER, prospect, THURSDAY, unsubToken,
  WINDOW_START, type PrivateKey, type Rig, type RigOpts, type World,
} from "./harness.js";

const SECRET = "outreach-worker-test-secret-0123456789";
const email = (n: number) => prospect(n).email;
const sentN = (r: Rig) => r.fake.sent.length;
const pause = (ms: number) => new Promise((res) => setTimeout(res, ms));
const morning = (d: string) => Date.parse(`${d}T16:30:00.000Z`);
const events: OutreachReport[] = [];
const kinds = () => events.map((e) => e.kind);
let world: World;
let privateKey: PrivateKey;
const rig = (opts?: RigOpts) => createRig(world, privateKey, events, { secret: SECRET, ...opts });
const after1 = async (opts?: RigOpts) => { const r = await rig(opts); await r.run(); return r; };
const sent = async (count = 1) => { const r = await rig({ count }); await r.run({ sendsPerTick: count }); return r; };
const stopIds = (r: Rig, ids: string[]) =>
  r.q("UPDATE outreach_prospects SET status='stopped',next_step=NULL,next_due_on=NULL WHERE tenant_id=$1 AND id=ANY($2)", ids);
const due = (r: Rig, d: string) => r.setP("next_due_on=$2", d);
const clearMsgId = (r: Rig) => r.q("UPDATE outreach_sends SET rfc_message_id=NULL WHERE tenant_id=$1");
const seedSent = async (r: Rig, items: Array<{ id: string }>, date: string, at?: Date) => {
  for (const [i, item] of items.entries()) {
    await r.q("UPDATE outreach_prospects SET next_due_on='2026-12-01',thread_id=$3 WHERE tenant_id=$1 AND id=$2",
      item.id, `thr-seed-${i}`);
    await r.seed(item.id, 1, "sent", { date, thread: `thr-seed-${i}`, ...(at ? { at } : {}) });
  }
};
const bounceRig = async (earlier: number, bounced: number) => {
  const r = await rig({ count: 45 });
  const all = await r.prospects();
  await seedSent(r, all.slice(0, earlier), "2026-10-01");
  await r.setBox("history_id='1000'");
  for (const item of all.slice(0, bounced)) r.fake.bounce(ADDR, undefined, item.email);
  return r;
};
const step = (subject: string, body: string) => [{ subject, body, delayBusinessDays: 0 }];
const ibKinds = (r: Rig) => r.q<{ kind: string }>("SELECT kind FROM outreach_inbound_events WHERE tenant_id=$1 ORDER BY kind");

beforeAll(async () => { world = await createWorld(); privateKey = parseSealPrivateKey(world.seal.privateKey); });
afterAll(async () => { await world?.close(); });
beforeEach(() => { world.time.ms = OPEN; events.length = 0; });

describe("access, send switch, contract message and opener (OS-1, OS-5, OS-7, OS-10, OS-14)", () => {
  it("skips off-allowlist tenants and polls without sending while sendEnabled is false", async () => {
    const off = await rig();
    expect((await off.run({ tenants: [randomUUID()] })).mailboxes).toBe(0);
    expect([off.fake.calls, await off.sends()]).toEqual([[], []]);

    const r = await rig();
    await r.run({ sendEnabled: false });
    expect([r.fake.sendCalls(), r.fake.calls.some((c) => c.op === "profile" || c.op === "history"), await r.sends()])
      .toEqual([0, true, []]);
    await r.run({ sendEnabled: true });
    expect([r.fake.sendCalls(), sentN(r)]).toEqual([1, 1]);
  });

  it("sends contract message with footer, unsubscribe link, headers, and x-zs-ref", async () => {
    const r = await rig();
    await r.run();
    const [[msg], [row]] = [r.fake.sent, await r.sends()];
    expect(msg).toMatchObject({ mailbox: ADDR, to: email(1), subject: "Quick idea for Acme 1" });
    for (const part of ["Hi Pat1, I help Plumbing teams.", "Zero Sum Solutions LLC", "1 Market St"]) expect(msg!.body).toContain(part);
    expect(msg!.body).toMatch(/To stop these emails: https:\/\/hub\.example\/u\/zsu1_[A-Za-z0-9_-]+/);
    expect([msg!.headers["x-zs-ref"], msg!.headers["list-unsubscribe-post"]]).toEqual([row!.id, "List-Unsubscribe=One-Click"]);
    expect(row).toMatchObject({
      status: "sent", step_number: 1, local_send_date: "2026-11-09", rfc_message_id: msg!.headers["message-id"],
    });
    expect((await r.prospects())[0]).toMatchObject({ status: "active", next_step: 2, due: "2026-11-12", thread_id: msg!.threadId });
  });

  it("renders {{opener}} literally and stops prospects missing it after import", async () => {
    const r = await rig({ count: 0, campaign: { steps: step("Quick idea for {{company}}", "Hi {{first_name}},\n\n{{opener}}\n\nBest") } });
    const opener = "Saw {{company}} opened a second shop on Main St.";
    expect((await r.importP([prospect(1, { opener: `  ${opener}  ` })])).result).toMatchObject({ imported: 1, rejected: [] });
    expect((await r.q<{ opener: string }>("SELECT opener FROM outreach_prospects WHERE tenant_id=$1"))[0]!.opener).toBe(opener);
    await r.activate();
    await r.run();
    expect(r.fake.sent[0]!.body).toContain(`Hi Pat1,\n\n${opener}\n\nBest`);

    const miss = await rig({ count: 0, campaign: { steps: step("Hi {{first_name}}", "{{opener}}") } });
    await miss.importP([prospect(1, { opener: "A real first line." })]);
    await miss.activate();
    await miss.setP("opener=NULL");
    await miss.run();
    expect([sentN(miss), await miss.status(email(1))]).toEqual([0, "stopped"]);
  });
});

describe("caps, warm-up, pacing, worker run and holidays (OS-11..OS-13)", () => {
  const ticks = async (r: Rig, n: number) => {
    for (let i = 0; i < n; i += 1) { world.time.ms = WINDOW_START + i * 5 * MINUTE; await r.run({ minGapMs: 240_000 }); }
  };

  it("caps 28-day mailbox at 20 with min gap, day-zero at 5, and enforces race/campaign/limit/gap/priority", async () => {
    const warm = await rig({ count: 26 });
    const [first] = await warm.prospects();
    await stopIds(warm, [first!.id]);
    await warm.seed(first!.id, 1, "sent", { date: "2026-10-12", at: new Date(Date.parse("2026-10-12T17:00:00Z")) });
    await ticks(warm, 30);
    expect(sentN(warm)).toBe(20);
    const ts = warm.fake.sent.map((m) => m.at.getTime());
    for (let i = 1; i < ts.length; i += 1) expect(ts[i]! - ts[i - 1]!).toBeGreaterThanOrEqual(240_000);

    const fresh = await rig({ count: 25 });
    await ticks(fresh, 30);
    expect(sentN(fresh)).toBe(5);

    const race = await rig({ count: 6 });
    const stopped = (await race.prospects()).slice(0, 4);
    await stopIds(race, stopped.map((p) => p.id));
    for (const p of stopped) await race.seed(p.id, 1, "sent");
    await Promise.all([race.run(), race.run()]);
    expect(sentN(race)).toBe(1);

    const cCap = await rig({ count: 4, campaign: { dailyCapPerMailbox: 2 } });
    await cCap.run({ sendsPerTick: 5 });
    await cCap.run({ sendsPerTick: 5 });
    expect(sentN(cCap)).toBe(2);

    const mCap = await rig({ count: 4, dailyLimit: 2 });
    await mCap.run({ sendsPerTick: 5, mailboxDailyLimit: 20, warmup: { start: 50, step: 0, periodDays: 7 } });
    expect(sentN(mCap)).toBe(2);

    const gap = await rig({ count: 3 });
    await gap.run({ sendsPerTick: 5, minGapMs: 240_000 });
    expect(sentN(gap)).toBe(1);

    const prio = await rig({ count: 2 });
    await prio.run();
    world.time.ms = THURSDAY;
    await prio.run();
    expect([prio.fake.sent[1]!.to, prio.fake.sent[1]!.subject]).toEqual([prio.fake.sent[0]!.to, expect.stringMatching(/^Re: /)]);
  });

  it("leases disjoint mailboxes, skips held/reauth, stops on lease expiry/budget, completes 3-step thread", async () => {
    const r = await rig({ addresses: [ADDR, OTHER] });
    const [a, b] = await Promise.all([r.run({ mailboxesPerRun: 1 }), r.run({ mailboxesPerRun: 1 })]);
    expect(a.mailboxes + b.mailboxes).toBe(2);
    expect(await r.q("SELECT 1 FROM outreach_mailboxes WHERE tenant_id=$1 AND history_checked_at IS NOT NULL")).toHaveLength(2);
    expect(await r.q("SELECT 1 FROM outreach_mailboxes WHERE tenant_id=$1 AND lease_token IS NOT NULL")).toHaveLength(0);
    await r.q("UPDATE outreach_mailboxes SET lease_token=$3,lease_expires_at=$4 WHERE tenant_id=$1 AND id=$2",
      r.mailboxes[0], randomUUID(), new Date(world.time.ms + DAY));
    expect((await r.run()).mailboxes).toBe(1);
    await r.q("UPDATE outreach_mailboxes SET status='reauthorize' WHERE tenant_id=$1 AND id=$2", r.mailboxes[1]);
    expect((await r.run()).mailboxes).toBe(0);

    const exp = await rig();
    const jump = { ...exp.fake.oauth, refreshAccessToken: async (t: string) => {
      const minted = await exp.fake.oauth.refreshAccessToken(t);
      world.time.ms += 10_000;
      return minted;
    } };
    const lost = await exp.worker({ leaseMs: 1000 }, { oauth: jump }).runOnce();
    expect([lost.lostLeases, exp.fake.sendCalls(), await exp.sends(), (await exp.box()).history_id]).toEqual([1, 0, [], null]);
    expect(kinds()).toContain("outreach_lost_lease");

    const bud = await rig();
    let tick = world.time.ms;
    expect((await bud.worker({ runBudgetMs: 1 }, { clock: { now: () => new Date((tick += 1)) } }).runOnce()).deadlineStops).toBe(1);
    expect(bud.fake.calls).toEqual([]);
    expect(() => bud.worker({ runBudgetMs: 20_001 })).toThrow();
    await stopIds(bud, (await bud.prospects()).map((p) => p.id));
    expect([(await bud.run()).campaignsCompleted, (await bud.campaign()).status]).toEqual([1, "completed"]);

    const thr = await rig();
    await thr.run();
    world.time.ms = THURSDAY;
    await thr.run();
    world.time.ms = Date.parse("2026-11-19T16:30:00.000Z");
    const done = await thr.run();
    const [m1, m2, m3] = thr.fake.sent;
    expect(thr.fake.sent.map((m) => m.subject))
      .toEqual(["Quick idea for Acme 1", "Re: Quick idea for Acme 1", "Re: Quick idea for Acme 1"]);
    expect([m2!.threadId, m3!.threadId, m2!.headers["in-reply-to"], m3!.headers["in-reply-to"]])
      .toEqual([m1!.threadId, m1!.threadId, m1!.headers["message-id"], m2!.headers["message-id"]]);
    expect(m3!.headers.references).toContain(m1!.headers["message-id"]);
    expect([(await thr.prospects())[0]!.status, done.campaignsCompleted, (await thr.campaign()).status])
      .toEqual(["completed", 1, "completed"]);
  });

  it("holds Thanksgiving, Christmas, shifts follow-ups from real send, and uses tenant local zone", async () => {
    const t = await rig();
    await due(t, "2026-11-26");
    for (const d of ["2026-11-26", "2026-11-27", "2026-11-28", "2026-11-29"]) {
      world.time.ms = morning(d);
      await t.run();
      expect(t.fake.sendCalls(), d).toBe(0);
    }
    world.time.ms = morning("2026-11-30");
    await t.run();
    expect((await t.sends())[0]).toMatchObject({ status: "sent", local_send_date: "2026-11-30" });

    const x = await rig();
    await due(x, "2026-12-25");
    world.time.ms = Date.parse("2026-12-25T17:30:00.000Z");
    await x.run();
    expect(x.fake.sendCalls()).toBe(0);
    world.time.ms = morning("2026-12-28");
    await x.run();
    expect((await x.sends())[0]).toMatchObject({ status: "sent", local_send_date: "2026-12-28" });

    const sh = await rig();
    await due(sh, "2026-11-24");
    world.time.ms = morning("2026-11-24");
    await sh.run();
    expect((await sh.prospects())[0]).toMatchObject({ next_step: 2, due: "2026-11-30" });
    world.time.ms = morning("2026-11-27");
    await sh.run();
    expect(sh.fake.sendCalls()).toBe(1);
    world.time.ms = morning("2026-11-30");
    await sh.run();
    expect([sh.fake.sendCalls(), (await sh.prospects())[0]!.due]).toEqual([2, "2026-12-07"]);

    const nz = await rig();
    await world.profile(nz.tenant, { timeZone: "Pacific/Auckland" });
    await due(nz, "2026-11-26");
    for (const iso of ["2026-11-25T20:30:00.000Z", "2026-11-26T20:30:00.000Z"]) {
      world.time.ms = Date.parse(iso);
      await nz.run();
      expect(nz.fake.sendCalls(), iso).toBe(0);
    }
    await due(nz, "2026-11-30");
    world.time.ms = Date.parse("2026-11-29T20:30:00.000Z");
    await nz.run();
    expect(nz.fake.sendCalls()).toBe(1);
  });
});

describe("the pre-send check (OS-14)", () => {
  type Case = {
    name: string; change: (r: Rig) => Promise<unknown>; prospect: string; campaign?: { status: string; paused_reason: string };
  };
  const cases: Case[] = [
    { name: "paused mailbox", prospect: "active", change: (r) => r.setBox("paused_until=$2", new Date(world.time.ms + DAY)) },
    { name: "paused campaign", prospect: "active", change: (r) => r.session.pauseCampaign(r.campaignId, randomUUID()) },
    { name: "revoked approval", prospect: "active", campaign: { status: "paused", paused_reason: "approval_revoked" },
      change: async (r) => world.member_session(r.tenant, r.ownerId, [r.tenant])
        .revokeApproval((await r.campaign()).activation_approval_id, {}, randomUUID()) },
    { name: "not yet due", prospect: "active", change: (r) => due(r, "2026-11-10") },
    { name: "before window", prospect: "active", change: async () => { world.time.ms = MONDAY_0700_LA; } },
    { name: "at window end", prospect: "active", change: async () => { world.time.ms = MONDAY_0700_LA + 210 * MINUTE; } },
    { name: "Saturday", prospect: "active",
      change: async (r) => { await due(r, "2026-11-09"); world.time.ms = Date.parse("2026-11-14T18:00:00.000Z"); } },
    { name: "placeholder address", prospect: "active", campaign: { status: "paused", paused_reason: "postal_address_placeholder" },
      change: (r) => r.q(
        `UPDATE business_profiles SET postal_address=postal_address||'{"line1":"Placeholder St"}'::jsonb WHERE tenant_id=$1`) },
    { name: "missing address", prospect: "active", campaign: { status: "paused", paused_reason: "postal_address_missing" },
      change: (r) => r.q("UPDATE business_profiles SET postal_address=NULL WHERE tenant_id=$1") },
    { name: "unsubscribe suppression", prospect: "unsubscribed", change: (r) => world.suppress(r.tenant, email(1), "unsubscribe") },
    { name: "bounce suppression", prospect: "bounced", change: (r) => world.suppress(r.tenant, email(1), "bounce") },
    { name: "manual suppression", prospect: "suppressed", change: (r) => world.suppress(r.tenant, email(1), "manual") },
    { name: "hard-suppressed company", prospect: "hard_suppressed", change: (r) => r.setP("company=$2", HARD_SUPPRESSED_COMPANIES[0]) },
    { name: "denied email consent", prospect: "consent_denied", change: (r) => world.denyConsent(r.tenant, email(1)) },
    { name: "missing template value", prospect: "stopped", change: (r) => r.setP("company=''") },
    { name: "read-only plan", prospect: "active", change: (r) => r.q(
      "INSERT INTO tenant_plans (tenant_id,status,read_only_after,created_at,updated_at) VALUES ($1,'none',$2,now(),now())",
      new Date(world.time.ms - DAY)) },
  ];
  it.each(cases)("sends nothing for $name", async ({ change, prospect: exp, campaign }) => {
    const r = await rig();
    await change(r);
    await r.run();
    expect([r.fake.sendCalls(), await r.sends(), (await r.prospects())[0]!.status]).toEqual([0, [], exp]);
    if (campaign) expect(await r.campaign()).toMatchObject(campaign);
  });

  it("stops follow-ups on prospect/owner reply, deleted thread, and missing Message-ID wait", async () => {
    const p = await after1();
    world.time.ms = THURSDAY;
    p.fake.reply(ADDR, p.fake.sent[0]!.threadId, email(1));
    await p.run();
    expect([sentN(p), await p.status(email(1))]).toEqual([1, "replied"]);

    world.time.ms = OPEN;
    const o = await sent(2);
    world.time.ms = THURSDAY;
    o.fake.receive(ADDR, { from: ADDR, threadId: o.fake.sent[0]!.threadId, labels: ["SENT"] });
    o.fake.deleteThread(ADDR, o.fake.sent[1]!.threadId);
    await o.run({ sendsPerTick: 2 });
    expect([sentN(o), await o.status(o.fake.sent[0]!.to), await o.status(o.fake.sent[1]!.to)])
      .toEqual([2, "owner_replied", "thread_unavailable"]);

    world.time.ms = OPEN;
    const mr = await after1();
    world.time.ms = THURSDAY;
    await clearMsgId(mr);
    mr.script("getMessage", { status: 500 });
    await mr.run({ messageIdWaitMs: 10 * DAY });
    expect([sentN(mr), await mr.status(email(1))]).toEqual([1, "active"]);
    const [st] = await mr.q<{ t: Date | null }>("SELECT message_id_first_failed_at AS t FROM outreach_sends WHERE tenant_id=$1");
    expect(st!.t).not.toBeNull();
    world.time.ms += DAY;
    mr.script("getMessage", { status: 500 });
    await mr.run({ messageIdWaitMs: DAY });
    expect([sentN(mr), await mr.status(email(1))]).toEqual([1, "thread_unavailable"]);

    world.time.ms = OPEN;
    const ok = await after1();
    world.time.ms = THURSDAY;
    await clearMsgId(ok);
    await ok.run();
    expect([sentN(ok), ok.fake.sent[1]!.headers["in-reply-to"]]).toEqual([2, ok.fake.sent[0]!.headers["message-id"]]);
  });
});

describe("send errors, probes, inbound, unsubscribe, bounce rate and sign-in (OS-3, OS-15..OS-20)", () => {
  it("enforces at-most-once concurrently, marks crashed sending lost, handles 429/403/400/401/503 and probes", async () => {
    const conc = await rig();
    await Promise.all([conc.run(), conc.run(), conc.run()]);
    expect([sentN(conc), (await conc.sends()).length]).toEqual([1, 1]);

    const c = await rig();
    await c.seed((await c.prospects())[0]!.id, 1, "sending");
    await c.run();
    await c.run();
    expect([c.fake.sendCalls(), (await c.sends()).map((s) => s.status), await c.status(email(1))])
      .toEqual([0, ["lost"], "send_outcome_unknown"]);
    expect(kinds()).toContain("outreach_send_outcome_unknown");

    const r429 = await rig();
    r429.script("send", { status: 429 });
    await r429.run();
    expect(await r429.sends()).toMatchObject([{ status: "not_sent", error_code: "google_429" }]);
    expect([(await r429.box()).paused_until!.getTime(), await r429.status(email(1))]).toEqual([world.time.ms + 15 * MINUTE, "active"]);
    await r429.run();
    expect(sentN(r429)).toBe(0);
    world.time.ms += 16 * MINUTE;
    await r429.run();
    expect((await r429.sends()).map((s) => s.status)).toEqual(["not_sent", "sent"]);

    world.time.ms = OPEN;
    const rl = await rig();
    rl.script("send", { status: 403, reason: "userRateLimitExceeded" });
    await rl.run();
    expect([(await rl.sends())[0]!.status, (await rl.box()).pause_reason]).toEqual(["not_sent", "gmail_rate_limit"]);

    const dl = await rig();
    dl.script("send", { status: 403, reason: "dailyLimitExceeded" });
    await dl.run();
    expect((await dl.box()).paused_until!.toISOString()).toBe("2026-11-10T08:00:00.000Z");
    expect(kinds()).toContain("outreach_gmail_daily_limit");

    const r400 = await rig({ count: 2 });
    r400.script("send", { status: 400 });
    await r400.run();
    expect([(await r400.sends())[0]!.status, (await r400.prospects()).filter((p) => p.status === "invalid_address").length])
      .toEqual(["rejected", 1]);
    r400.script("send", { status: 401 });
    await r400.run();
    expect((await r400.box()).status).toBe("reauthorize");
    expect(kinds()).toContain("outreach_mailbox_reauthorize");

    const r503 = await rig();
    r503.script("send", { status: 503 });
    await r503.run();
    expect([(await r503.sends()).map((s) => s.status), sentN(r503)]).toEqual([["uncertain"], 0]);

    const ok = await rig();
    ok.script("send", "timeout_after");
    await ok.run();
    expect([(await ok.sends()).map((s) => s.status), sentN(ok)]).toEqual([["uncertain"], 1]);
    await ok.run();
    expect([(await ok.sends()).map((s) => s.status), sentN(ok)]).toEqual([["sent"], 1]);
    expect((await ok.prospects())[0]).toMatchObject({ status: "active", next_step: 2, due: "2026-11-12" });

    const lost = await rig();
    lost.script("send", "timeout_before");
    for (let i = 0; i < 3; i += 1) await lost.run();
    expect([sentN(lost), (await lost.sends()).map((s) => s.status), await lost.status(email(1))])
      .toEqual([0, ["lost"], "send_outcome_unknown"]);
    expect(events.filter((e) => e.kind === "outreach_send_outcome_unknown" && e.tenantId === lost.tenant)).toHaveLength(1);

    const ex = await rig();
    ex.script("send", "timeout_after");
    await ex.run();
    ex.fake.expireHistoryThrough(ADDR, 1_000_000);
    await ex.run();
    expect([(await ex.sends()).map((s) => s.status), await ex.status(email(1))]).toEqual([["lost"], "send_outcome_unknown"]);

    const dly = await rig();
    dly.script("send", "timeout_after");
    await dly.run({ probeDelayMs: 120_000 });
    await dly.run({ probeDelayMs: 120_000 });
    expect((await dly.sends()).map((s) => s.status)).toEqual(["uncertain"]);
    world.time.ms += 3 * MINUTE;
    await dly.run({ probeDelayMs: 120_000 });
    expect((await dly.sends()).map((s) => s.status)).toEqual(["sent"]);
  });

  it("handles replies, bounces, OOO, owner replies, cursors, paging (B3), unsubscribe, bounce rate, auth, redaction", async () => {
    const rep = await sent();
    rep.fake.reply(ADDR, rep.fake.sent[0]!.threadId, email(1));
    expect((await rep.run()).replies).toBe(1);
    expect([await rep.status(email(1)), await rep.run(), await ibKinds(rep)])
      .toEqual(["replied", expect.objectContaining({ replies: 0, inboundRead: 0 }), [{ kind: "reply" }]]);

    const newT = await sent();
    newT.fake.receive(ADDR, { from: `Pat <${email(1)}>`, subject: "Other" });
    await newT.run({ sendEnabled: false });
    expect(await newT.status(email(1))).toBe("replied");

    const bIn = await sent();
    const bounce = bIn.fake.bounce(ADDR, bIn.fake.sent[0]!.threadId, email(1));
    await bIn.run();
    await bIn.run();
    expect([await bIn.status(email(1)), await ibKinds(bIn)]).toEqual(["bounced", [{ kind: "bounce" }]]);
    expect(await bIn.q("SELECT reason,source FROM suppressions WHERE tenant_id=$1"))
      .toEqual([{ reason: "bounce", source: `outreach-bounce:${bounce.id}` }]);
    expect(await bIn.q("SELECT 1 FROM actions WHERE tenant_id=$1 AND action_type='suppression.record'")).toHaveLength(1);

    const bOut = await sent();
    bOut.fake.bounce(ADDR, undefined, email(1));
    await bOut.run();
    expect(await bOut.status(email(1))).toBe("bounced");

    const ooo = await sent();
    ooo.fake.outOfOffice(ADDR, ooo.fake.sent[0]!.threadId, email(1));
    expect([(await ooo.run()).autoReplies, await ooo.status(email(1)), await ibKinds(ooo)])
      .toEqual([1, "active", [{ kind: "auto_reply" }]]);

    const own = await sent(2);
    own.fake.receive(ADDR, { from: ADDR, threadId: own.fake.sent[0]!.threadId, labels: ["SENT"] });
    own.fake.receive(ADDR, { from: ADDR, labels: ["SENT"], subject: "Unrelated" });
    await own.run();
    expect([await own.status(own.fake.sent[0]!.to), await ibKinds(own)]).toEqual(["owner_replied", [{ kind: "owner_reply" }]]);

    const r0 = await rig({ count: 0 });
    await r0.run();
    expect(events).toContainEqual({ kind: "outreach_history_reset", tenantId: r0.tenant, mailboxId: r0.mailboxes[0], reason: "no_cursor" });
    r0.fake.expireHistoryThrough(ADDR, 1_000_000);
    await r0.run();
    expect(events.filter((e) => e.kind === "outreach_history_reset" && e.tenantId === r0.tenant)).toHaveLength(2);

    const pg = await sent();
    const before = (await pg.box()).history_id;
    pg.fake.setHistoryPageSize(ADDR, 1);
    for (let i = 0; i < 3; i += 1) pg.fake.receive(ADDR, { from: "someone@else.example" });
    await pg.run({ maxInboundMessages: 1 });
    expect(await pg.box()).toMatchObject({ history_id: before, history_resume_token: expect.any(String) });
    await pg.run({ maxInboundMessages: 1 });
    await pg.run({ maxInboundMessages: 1 });
    const after = await pg.box();
    expect([after.history_resume_token, BigInt(after.history_id) > BigInt(before)]).toEqual([null, true]);

    const hold = await sent();
    const f1 = hold.fake.sent[0]!;
    hold.fake.setHistoryPageSize(ADDR, 1);
    hold.fake.receive(ADDR, { from: "someone@else.example" });
    hold.fake.reply(ADDR, f1.threadId, f1.to);
    world.time.ms = THURSDAY;
    await hold.run({ maxInboundMessages: 1 });
    await hold.run({ maxInboundMessages: 1 });
    expect([sentN(hold), await hold.status(f1.to)]).toEqual([1, "replied"]);

    world.time.ms = OPEN;
    const u = await after1();
    await createUnsubscribeSession(world.deps([u.tenant]), { current: SECRET }).unsubscribe(unsubToken(u.fake.sent[0]!.body));
    world.time.ms = THURSDAY;
    await u.run();
    expect([sentN(u), await u.status(email(1))]).toEqual([1, "unsubscribed"]);

    world.time.ms = OPEN;
    const b2 = await bounceRig(39, 2);
    await b2.run({ sendEnabled: false });
    expect([(await b2.prospects()).filter((p) => p.status === "bounced").length, (await b2.campaign()).status]).toEqual([2, "active"]);
    await b2.run();
    expect([sentN(b2), await b2.campaign()]).toEqual([1, expect.objectContaining({ status: "paused", paused_reason: "bounce_rate" })]);
    expect(kinds()).toContain("outreach_bounce_rate");

    const b1 = await bounceRig(40, 1);
    await b1.run();
    expect([(await b1.prospects()).filter((p) => p.status === "bounced").length, (await b1.campaign()).status]).toEqual([1, "active"]);

    const auth = await rig();
    auth.script("refresh", { status: "invalid_grant" });
    expect([(await auth.run()).reauthorized, (await auth.box()).status]).toEqual([1, "reauthorize"]);
    expect(events).toContainEqual({
      kind: "outreach_mailbox_reauthorize", tenantId: auth.tenant, mailboxId: auth.mailboxes[0], code: "invalid_grant",
    });
    await auth.run();
    expect(sentN(auth)).toBe(0);
    await world.mailbox(auth.tenant, ADDR);
    await auth.run();
    expect(sentN(auth)).toBe(1);

    const spies = (["log", "info", "warn", "error", "debug"] as const).map((n) => vi.spyOn(console, n).mockImplementation(() => {}));
    try {
      const sec = await rig({ count: 2 });
      sec.script("send", { status: 503 });
      await sec.run({ sendsPerTick: 2 });
      await sec.run();
      const logged = JSON.stringify(spies.flatMap((s) => s.mock.calls)) + JSON.stringify(events);
      const stored = JSON.stringify(await sec.q("SELECT error_code,subject,body FROM outreach_sends WHERE tenant_id=$1")) +
        JSON.stringify(await sec.q("SELECT pause_reason FROM outreach_mailboxes WHERE tenant_id=$1"));
      expect(sec.fake.accessTokens.length).toBeGreaterThan(0);
      for (const text of [logged, stored]) {
        for (const tok of sec.fake.accessTokens) expect(text).not.toContain(tok);
        expect(text).not.toMatch(/fake-refresh-|zsg1\./);
      }
    } finally { for (const s of spies) s.mockRestore(); }
  });
});

describe("review fixes", () => {
  type Tx = Parameters<Parameters<typeof world.fixture.service>[0]>[0];
  const lock = (tx: Tx, key: string) => tx.query("SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1,0))", [key]);
  async function raceWith(r: Rig, hold: (tx: Tx) => Promise<unknown>) {
    let pending: Promise<OutreachRunCounts> | undefined;
    await world.fixture.service(async (tx) => {
      await hold(tx);
      pending = r.run();
      await pause(600);
      expect(r.fake.sendCalls(), "the run must wait for the writer's lock").toBe(0);
    });
    return pending!;
  }

  it.each([
    ["copies our X-Zs-Ref", (id: string) => id],
    ["carries an unknown X-Zs-Ref", () => randomUUID()],
  ])("B1: treats a reply that %s as a reply", async (_label, ref) => {
    const r = await after1();
    r.fake.reply(ADDR, r.fake.sent[0]!.threadId, email(1), { "X-Zs-Ref": ref((await r.sends())[0]!.id) });
    world.time.ms = THURSDAY;
    await r.run();
    expect([await r.status(email(1)), sentN(r)]).toEqual(["replied", 1]);
  });

  it("B2/B4: holds sends until inbound/settlement finish and pauses on history gap", async () => {
    const r = await after1();
    world.time.ms = THURSDAY;
    r.script("history", { status: 500 });
    expect([(await r.run()).stepsFailed, sentN(r)]).toEqual([1, 1]);
    await r.run();
    expect(sentN(r)).toBe(2);

    world.time.ms = OPEN;
    const u = await after1({ count: 2 });
    await u.seed((await u.prospects()).find((p) => p.email !== u.fake.sent[0]!.to)!.id, 1, "uncertain", { history: "1" });
    u.fake.setHistoryPageSize(ADDR, 1);
    for (let i = 0; i < 3; i += 1) u.fake.receive(ADDR, { from: "someone@else.example" });
    world.time.ms = THURSDAY;
    await u.run({ maxHistoryPages: 1 });
    expect(sentN(u)).toBe(1);
    await u.run({ maxHistoryPages: 50 });
    expect(sentN(u)).toBe(2);

    world.time.ms = OPEN;
    const g = await after1();
    world.time.ms = THURSDAY;
    g.fake.expireHistoryThrough(ADDR, Number((await g.box()).history_id) + 1);
    g.fake.receive(ADDR, { from: "someone@else.example" });
    await g.run();
    expect(events).toContainEqual({
      kind: "outreach_history_reset", tenantId: g.tenant, mailboxId: g.mailboxes[0], reason: "expired", paused: true,
    });
    const box = await g.box();
    expect([box.pause_reason, box.paused_until!.getUTCFullYear()]).toEqual(["history_gap", 9999]);
    await g.run();
    expect(sentN(g)).toBe(1);
    await world.mailbox(g.tenant, ADDR);
    expect(await g.box()).toMatchObject({ paused_until: null, pause_reason: null });
    await g.run();
    expect(sentN(g)).toBe(2);

    const idle = await rig();
    await idle.run({ sendEnabled: false });
    expect((await idle.box()).pause_reason).toBeNull();
  });

  it.each<{ name: string; hold: (r: Rig, tx: Tx) => Promise<unknown>; sent: number; status?: string; campaign?: object }>([
    { name: "approval revoked", sent: 0, campaign: { status: "paused", paused_reason: "approval_revoked" },
      hold: async (r, tx) => tx.query(
        "UPDATE approvals SET status='revoked',revoked_by=$3,revoked_at=$4 WHERE tenant_id=$1 AND id=$2",
        [r.tenant, (await r.campaign()).activation_approval_id, r.ownerId, new Date(world.time.ms)]) },
    { name: "campaign paused", sent: 0, campaign: { status: "paused", paused_reason: "owner" },
      hold: (r, tx) => tx.query("UPDATE outreach_campaigns SET status='paused',paused_reason='owner' WHERE tenant_id=$1 AND id=$2",
        [r.tenant, r.campaignId]) },
    { name: "address suppressed (advisory lock)", sent: 0, status: "suppressed",
      hold: async (r, tx) => {
        await lock(tx, `suppression:${r.tenant}:email:${email(1)}`);
        return tx.query(
          "INSERT INTO suppressions (tenant_id,channel,address,reason,source,created_at) VALUES ($1,'email',$2,'manual','test',$3)",
          [r.tenant, email(1), new Date(world.time.ms)]);
      } },
    { name: "CRM identity lock held (released unchanged)", sent: 1,
      hold: (r, tx) => lock(tx, `crm:contact:email:${r.tenant}:${email(1)}`) },
    { name: "prospect stopped", sent: 0, status: "stopped",
      hold: (r, tx) => tx.query(
        "UPDATE outreach_prospects SET status='stopped',next_step=NULL,next_due_on=NULL,stopped_at=$3 WHERE tenant_id=$1 AND email=$2",
        [r.tenant, email(1), new Date(world.time.ms)]) },
    { name: "postal address cleared", sent: 0, campaign: { status: "paused", paused_reason: "postal_address_missing" },
      hold: (r, tx) => tx.query("UPDATE business_profiles SET postal_address=NULL WHERE tenant_id=$1", [r.tenant]) },
  ])("B5: waits for competing lock and rechecks: $name", async ({ hold, sent: n, status, campaign }) => {
    const r = await rig();
    expect([(await raceWith(r, (tx) => hold(r, tx))).sends, sentN(r)]).toEqual([n, n]);
    if (status) expect(await r.status(email(1))).toBe(status);
    if (campaign) expect(await r.campaign()).toMatchObject(campaign);
  });

  it.each([
    ["another target", "UPDATE approvals SET target_id=gen_random_uuid() WHERE tenant_id=$1 AND id=$2"],
    ["another action", "UPDATE approvals SET action_type='outreach.campaign.pause' WHERE tenant_id=$1 AND id=$2"],
  ])("B6: pauses campaign when approval is %s", async (_label, change) => {
    const r = await rig();
    await r.q(change, (await r.campaign()).activation_approval_id);
    await r.run();
    expect([sentN(r), await r.campaign()]).toEqual([0, expect.objectContaining({ status: "paused", paused_reason: "approval_invalid" })]);
  });

  it("B7..B9 and warnings: open attempt, 401/wait lookup, out_of_time, A6, A11, rotation, future warm-up, A10", async () => {
    const b7 = await rig({ count: 2 });
    await b7.seed((await b7.prospects())[0]!.id, 1, "uncertain", { history: "1" });
    expect([(await b7.run({ probeDelayMs: DAY })).stepsFailed, sentN(b7), b7.fake.sent[0]!.to]).toEqual([0, 1, email(2)]);

    const b8 = await after1();
    await clearMsgId(b8);
    world.time.ms = THURSDAY;
    b8.script("getMessage", { status: 401 });
    await b8.run();
    expect([(await b8.box()).status, await b8.status(email(1))]).toEqual(["reauthorize", "active"]);

    world.time.ms = OPEN;
    const b9 = await rig();
    let ids = 0;
    let jumped = false;
    const counts = await b9.worker({}, {
      clock: { now: () => new Date(world.time.ms + (jumped ? 25_000 : 0)) },
      generateId: () => { if (++ids >= 2) jumped = true; return randomUUID(); },
    }).runOnce();
    expect([b9.fake.sendCalls(), counts.notSent, await b9.status(email(1))]).toEqual([0, 1, "active"]);
    expect(await b9.sends()).toMatchObject([{ status: "not_sent", error_code: "out_of_time" }]);
    await b9.run();
    expect(sentN(b9)).toBe(1);

    const a6 = await rig({ count: 45 });
    const all = await a6.prospects();
    await seedSent(a6, all.slice(0, 39), "2026-10-01");
    await a6.setBox("history_id='1000'");
    for (const item of all.slice(39, 44)) await world.suppress(a6.tenant, item.email, "bounce");
    await a6.run({ sendsPerTick: 5 });
    expect([(await a6.prospects()).filter((p) => p.status === "bounced").length, (await a6.campaign()).status]).toEqual([5, "active"]);

    const a11 = await rig();
    await world.profile(a11.tenant, { timeZone: null });
    await a11.run();
    expect([sentN(a11), await a11.campaign()])
      .toEqual([0, expect.objectContaining({ status: "paused", paused_reason: "time_zone_missing" })]);

    const rot = await rig({ count: 2, addresses: [ADDR, OTHER] });
    await rot.run({ mailboxesPerRun: 1 });
    await rot.run({ mailboxesPerRun: 1 });
    expect(new Set(rot.fake.calls.map((c) => c.mailbox).filter((m) => m !== null)).size).toBe(2);

    const fut = await rig({ count: 2 });
    await fut.seed((await fut.prospects())[1]!.id, 1, "sent", { date: "2026-11-10", thread: "thr-future" });
    expect([(await fut.run()).stepsFailed, sentN(fut)]).toEqual([0, 1]);

    const b8c = await after1();
    await clearMsgId(b8c);
    world.time.ms = THURSDAY;
    b8c.script("getMessage", { status: 500 });
    await b8c.run({ messageIdWaitMs: DAY });
    world.time.ms = THURSDAY + 2 * 60 * MINUTE;
    b8c.script("getMessage", { status: 500 });
    await b8c.run({ messageIdWaitMs: DAY });
    expect(await b8c.status(email(1))).toBe("active");

    world.time.ms = OPEN;
    const a10i = await rig({ count: 0, campaign: { steps: step("{{company}}".repeat(6), "Hi {{first_name}}") } });
    expect((await a10i.importP([prospect(1, { company: "C".repeat(190) }), prospect(2)])).result)
      .toMatchObject({ imported: 1, rejected: [{ index: 0, reason: "render_too_long" }] });

    const a10w = await rig({ count: 2, campaign: { steps: step("{{company}}".repeat(3), "Hi {{first_name}}") } });
    await a10w.q("UPDATE outreach_prospects SET company=$3 WHERE tenant_id=$1 AND email=$2", email(1), "C".repeat(190));
    expect([(await a10w.run({ sendsPerTick: 2 })).stepsFailed, await a10w.status(email(1)), sentN(a10w)]).toEqual([0, "stopped", 1]);
  });
});
