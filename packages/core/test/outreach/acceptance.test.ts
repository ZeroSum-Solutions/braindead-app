// outreach-sequencer.md "First slice" end-to-end acceptance against local Postgres and FakeGmail.
import { randomUUID } from "node:crypto";
import { NotFound, TenantDenied } from "@zs/contracts";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createUnsubscribeSession, HARD_SUPPRESSED_COMPANIES, parseSealPrivateKey, type FakeSentMessage, type OutreachReport,
} from "../../src/index.js";
import { ADDR, createRig, createWorld, MINUTE, MONDAY_0700_LA, OTHER, prospect, unsubToken, type World } from "./harness.js";

const SECRET = "outreach-acceptance-secret-0123456789";
const THURSDAY = Date.parse("2026-11-12T15:00:00.000Z"), NEXT_THURSDAY = Date.parse("2026-11-19T15:00:00.000Z");
let world: World;
beforeAll(async () => { world = await createWorld(); });
afterAll(async () => { await world?.close(); });

describe("the outreach sequencer, first slice", () => {
  it("runs the whole scenario: approval, windows, caps, threads, reply, bounce, unsubscribe, completion and isolation", async () => {
    const fetched = vi.spyOn(globalThis, "fetch"), events: OutreachReport[] = [];
    const r = await createRig(world, parseSealPrivateKey(world.seal.privateKey), events, {
      count: 0, addresses: [ADDR, OTHER], campaign: { dailyCapPerMailbox: 2 }, secret: SECRET,
    });
    const tenantB = await world.tenant("Tenant B"), staffA = await world.member(r.tenant, "staff");
    const ownerB = await world.member(tenantB, "owner");

    world.time.ms = MONDAY_0700_LA;
    await world.suppress(r.tenant, "gone@acme8.example");
    expect((await r.importP([
      prospect(1), prospect(2), prospect(3), prospect(4),
      prospect(5, { company: HARD_SUPPRESSED_COMPANIES[0] }), prospect(6, { email: "gone@acme8.example" }),
    ])).result).toEqual({
      imported: 4, excluded: 0, rejected: [{ index: 4, reason: "hard_suppressed" }, { index: 5, reason: "suppressed" }],
    });
    const perBox = await r.q<{ mailbox_id: string; n: number }>(
      "SELECT mailbox_id,count(*)::int AS n FROM outreach_prospects WHERE tenant_id=$1 GROUP BY mailbox_id ORDER BY mailbox_id");
    expect([perBox.map((row) => row.n), perBox.map((row) => row.mailbox_id).sort()]).toEqual([[2, 2], [...r.mailboxes].sort()]);

    const detail = (await r.session.getCampaign(r.campaignId)).campaign;
    await expect(world.directActivate(r.tenant, r.ownerId, r.campaignId, detail.contentDigest, 4)).rejects.toBeInstanceOf(TenantDenied);
    await expect(world.owner(r.tenant, staffA, [r.tenant]).requestActivation(r.campaignId, randomUUID()))
      .rejects.toBeInstanceOf(TenantDenied);
    const { approvalId } = await r.session.requestActivation(r.campaignId, randomUUID());
    expect((await r.campaign()).status).toBe("draft");
    await world.member_session(r.tenant, r.ownerId, [r.tenant]).approveApproval(approvalId, {}, randomUUID());
    expect((await r.campaign()).status).toBe("active");

    const tick = async (at: number, sendEnabled: boolean) => {
      world.time.ms = at;
      const before = new Map([ADDR, OTHER].map((a) => [a, r.fake.sent.filter((m) => m.mailbox === a).length]));
      const cfg = { sendEnabled, minGapMs: 240_000, probeDelayMs: 120_000 };
      await Promise.all([r.run(cfg), r.run(cfg)]);
      for (const a of [ADDR, OTHER]) {
        const delta = r.fake.sent.filter((m) => m.mailbox === a).length - before.get(a)!;
        expect(delta, `${a} at ${new Date(at).toISOString()}`).toBeLessThanOrEqual(1);
      }
    };
    const day = async (base: number, sendEnabled: boolean) => {
      for (let at = base + 55 * MINUTE; at <= base + 215 * MINUTE; at += 5 * MINUTE) await tick(at, sendEnabled);
    };
    const inWin = (m: FakeSentMessage, base: number) => m.at.getTime() - base >= 60 * MINUTE && m.at.getTime() - base < 210 * MINUTE;
    const sentTo = (n: number) => r.fake.sent.filter((m) => m.to === prospect(n).email);

    await day(MONDAY_0700_LA, false);
    expect([r.fake.sent, r.fake.sendCalls()]).toEqual([[], 0]);

    r.script("send", "timeout_after");
    await day(MONDAY_0700_LA, true);
    const countBox = (a: string) => r.fake.sent.filter((m) => m.mailbox === a).length;
    expect([r.fake.sent.length, countBox(ADDR), countBox(OTHER)]).toEqual([4, 2, 2]);
    for (const m of r.fake.sent) {
      expect([inWin(m, MONDAY_0700_LA), m.body.includes("Zero Sum Solutions LLC"), m.body.includes("1 Market St"),
        m.headers["list-unsubscribe-post"]], m.at.toISOString()).toEqual([true, true, true, "List-Unsubscribe=One-Click"]);
      expect(m.body).toMatch(/To stop these emails: https:\/\/hub\.example\/u\/zsu1_[A-Za-z0-9_-]+/);
      expect(m.headers["list-unsubscribe"]).toMatch(/^<https:\/\/hub\.example\/u\/zsu1_[A-Za-z0-9_-]+>$/);
    }
    const step1 = await r.sends();
    expect([r.fake.sent.map((m) => m.to).sort(), step1.length, step1.every((row) => row.status === "sent" && row.step_number === 1)])
      .toEqual([[1, 2, 3, 4].map((n) => prospect(n).email), 4, true]);

    r.fake.reply(sentTo(2)[0]!.mailbox, sentTo(2)[0]!.threadId, prospect(2).email);
    r.fake.bounce(sentTo(3)[0]!.mailbox, sentTo(3)[0]!.threadId, prospect(3).email);
    await tick(MONDAY_0700_LA + 225 * MINUTE, true);
    expect([await r.status(prospect(2).email), await r.status(prospect(3).email),
      (await r.q("SELECT reason FROM suppressions WHERE tenant_id=$1 AND reason='bounce'")).length, r.fake.sent.length])
      .toEqual(["replied", "bounced", 1, 4]);

    await day(THURSDAY, true);
    expect(r.fake.sent).toHaveLength(6);
    for (const n of [1, 4]) {
      const [first, second] = sentTo(n);
      expect(second).toMatchObject({ threadId: first!.threadId, mailbox: first!.mailbox, subject: `Re: ${first!.subject}` });
      expect([second!.headers["in-reply-to"], second!.headers.references?.includes(first!.headers["message-id"]!),
        second!.body.includes("Following up"), inWin(second!, THURSDAY)]).toEqual([first!.headers["message-id"], true, true, true]);
    }
    for (const n of [2, 3]) expect(sentTo(n)).toHaveLength(1);

    await createUnsubscribeSession(world.deps([r.tenant]), { current: SECRET }).unsubscribe(unsubToken(sentTo(4)[1]!.body));
    await day(NEXT_THURSDAY, true);
    const sends = await r.sends();
    expect([r.fake.sent.length, sentTo(1)[2]!.threadId, sentTo(1)[2]!.body.includes("Last note for Acme 1"), sentTo(4).length,
      (await r.campaign()).status, r.fake.sendCalls(), sends.length, sends.every((row) => row.status === "sent")])
      .toEqual([7, sentTo(1)[0]!.threadId, true, 2, "completed", 7, 7, true]);
    expect(await Promise.all([1, 2, 3, 4].map((n) => r.status(prospect(n).email))))
      .toEqual(["completed", "replied", "bounced", "unsubscribed"]);
    expect(await r.q("SELECT 1 FROM suppressions WHERE tenant_id=$1 AND address=$2 AND reason='unsubscribe'",
      prospect(4).email)).toHaveLength(1);
    expect(await r.q("SELECT prospect_id,step_number FROM outreach_sends WHERE tenant_id=$1 GROUP BY 1,2 HAVING count(*)>1")).toEqual([]);

    for (const table of ["outreach_campaigns", "outreach_prospects", "outreach_mailboxes", "outreach_sends"]) {
      const seen = await world.database.db.tenant(tenantB, async (tx) =>
        (await tx.query(`SELECT 1 FROM ${table} WHERE tenant_id=$1`, [r.tenant])).rows);
      expect(seen, table).toEqual([]);
    }
    const inside = world.owner(tenantB, ownerB, [r.tenant, tenantB]), outside = world.owner(tenantB, ownerB, [r.tenant]);
    expect([(await inside.listCampaigns()).items, (await inside.listMailboxes()).items]).toEqual([[], []]);
    for (const fn of [
      () => inside.getCampaign(r.campaignId), () => inside.listProspects(r.campaignId, {}),
      () => inside.pauseCampaign(r.campaignId, randomUUID()),
      () => outside.listCampaigns(), () => outside.getCampaign(r.campaignId), () => outside.listMailboxes(),
    ]) await expect(fn()).rejects.toBeInstanceOf(NotFound);

    expect(fetched).not.toHaveBeenCalled();
    fetched.mockRestore();
  }, 180_000);
});
