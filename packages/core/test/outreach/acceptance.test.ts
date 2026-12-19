// outreach-sequencer.md "First slice" end-to-end acceptance against local Postgres and FakeGmail.
import { randomUUID } from "node:crypto";
import { NotFound, TenantDenied } from "@zs/contracts";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createUnsubscribeSession, HARD_SUPPRESSED_COMPANIES, parseSealPrivateKey, type FakeSentMessage, type OutreachReport,
} from "../../src/index.js";
import {
  ADDR, createRig, createWorld, MINUTE, MONDAY_0700_LA, OTHER, prospect, unsubToken, type World,
} from "./harness.js";

const SECRET = "outreach-acceptance-secret-0123456789";
const THURSDAY = Date.parse("2026-11-12T15:00:00.000Z");
const NEXT_THURSDAY = Date.parse("2026-11-19T15:00:00.000Z");
let world: World;
beforeAll(async () => { world = await createWorld(); });
afterAll(async () => { await world?.close(); });

describe("the outreach sequencer, first slice", () => {
  it("runs the whole scenario: approval, windows, caps, threads, reply, bounce, unsubscribe, completion and isolation", async () => {
    const fetched = vi.spyOn(globalThis, "fetch");
    const events: OutreachReport[] = [];
    const r = await createRig(world, parseSealPrivateKey(world.seal.privateKey), events, {
      count: 0, addresses: [ADDR, OTHER], campaign: { dailyCapPerMailbox: 2 }, secret: SECRET,
    });
    const tenantB = await world.tenant("Tenant B");
    const staffA = await world.member(r.tenant, "staff");
    const ownerB = await world.member(tenantB, "owner");

    world.time.ms = MONDAY_0700_LA;
    await world.suppress(r.tenant, "gone@acme8.example");
    const imported = await r.session.importProspects(r.campaignId, {
      prospects: [
        prospect(1), prospect(2), prospect(3), prospect(4),
        prospect(5, { company: HARD_SUPPRESSED_COMPANIES[0] }), prospect(6, { email: "gone@acme8.example" }),
      ],
    }, randomUUID());
    expect(imported.result).toEqual({
      imported: 4, excluded: 0, rejected: [{ index: 4, reason: "hard_suppressed" }, { index: 5, reason: "suppressed" }],
    });
    const perBox = await r.sql<{ mailbox_id: string; n: number }>(
      "SELECT mailbox_id,count(*)::int AS n FROM outreach_prospects WHERE tenant_id=$1 GROUP BY mailbox_id ORDER BY mailbox_id");
    expect([perBox.map((row) => row.n), perBox.map((row) => row.mailbox_id).sort()]).toEqual([[2, 2], [...r.mailboxes].sort()]);

    const detail = (await r.session.getCampaign(r.campaignId)).campaign;
    await expect(world.directActivate(r.tenant, r.ownerId, r.campaignId, detail.contentDigest, 4)).rejects.toBeInstanceOf(TenantDenied);
    const staffSess = world.owner(r.tenant, staffA, [r.tenant]);
    await expect(staffSess.requestActivation(r.campaignId, randomUUID())).rejects.toBeInstanceOf(TenantDenied);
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

    r.fake.script(ADDR, "send", "timeout_after");
    await day(MONDAY_0700_LA, true);
    expect(r.fake.sent).toHaveLength(4);
    expect(r.fake.sent.filter((m) => m.mailbox === ADDR)).toHaveLength(2);
    expect(r.fake.sent.filter((m) => m.mailbox === OTHER)).toHaveLength(2);
    for (const m of r.fake.sent) {
      expect(inWin(m, MONDAY_0700_LA), m.at.toISOString()).toBe(true);
      expect(m.body).toContain("Zero Sum Solutions LLC");
      expect(m.body).toContain("1 Market St");
      expect(m.body).toMatch(/To stop these emails: https:\/\/hub\.example\/u\/zsu1_[A-Za-z0-9_-]+/);
      expect(m.headers["list-unsubscribe"]).toMatch(/^<https:\/\/hub\.example\/u\/zsu1_[A-Za-z0-9_-]+>$/);
      expect(m.headers["list-unsubscribe-post"]).toBe("List-Unsubscribe=One-Click");
    }
    expect(r.fake.sent.map((m) => m.to).sort()).toEqual([1, 2, 3, 4].map((n) => prospect(n).email));
    const step1 = await r.sends();
    expect(step1).toHaveLength(4);
    expect(step1.every((row) => row.status === "sent" && row.step_number === 1)).toBe(true);

    r.fake.reply(sentTo(2)[0]!.mailbox, sentTo(2)[0]!.threadId, prospect(2).email);
    r.fake.bounce(sentTo(3)[0]!.mailbox, sentTo(3)[0]!.threadId, prospect(3).email);
    await tick(MONDAY_0700_LA + 225 * MINUTE, true);
    expect([await r.status(prospect(2).email), await r.status(prospect(3).email)]).toEqual(["replied", "bounced"]);
    expect(await r.sql("SELECT reason FROM suppressions WHERE tenant_id=$1 AND reason='bounce'")).toHaveLength(1);
    expect(r.fake.sent).toHaveLength(4);

    await day(THURSDAY, true);
    expect(r.fake.sent).toHaveLength(6);
    for (const n of [1, 4]) {
      const [first, second] = sentTo(n);
      expect(second).toMatchObject({ threadId: first!.threadId, mailbox: first!.mailbox, subject: `Re: ${first!.subject}` });
      expect(second!.headers["in-reply-to"]).toBe(first!.headers["message-id"]);
      expect(second!.headers.references).toContain(first!.headers["message-id"]);
      expect(second!.body).toContain("Following up");
      expect(inWin(second!, THURSDAY)).toBe(true);
    }
    for (const n of [2, 3]) expect(sentTo(n)).toHaveLength(1);

    await createUnsubscribeSession(world.deps([r.tenant]), { current: SECRET }).unsubscribe(unsubToken(sentTo(4)[1]!.body));
    await day(NEXT_THURSDAY, true);
    expect(r.fake.sent).toHaveLength(7);
    expect(sentTo(1)[2]).toMatchObject({ threadId: sentTo(1)[0]!.threadId });
    expect(sentTo(1)[2]!.body).toContain("Last note for Acme 1");
    expect(sentTo(4)).toHaveLength(2);
    expect(await Promise.all([1, 2, 3, 4].map((n) => r.status(prospect(n).email))))
      .toEqual(["completed", "replied", "bounced", "unsubscribed"]);
    expect(await r.sql("SELECT 1 FROM suppressions WHERE tenant_id=$1 AND address=$2 AND reason='unsubscribe'",
      [prospect(4).email])).toHaveLength(1);
    expect([(await r.campaign()).status, r.fake.sendCalls()]).toEqual(["completed", 7]);
    const sends = await r.sends();
    expect([sends.length, sends.every((row) => row.status === "sent")]).toEqual([7, true]);
    expect(await r.sql("SELECT prospect_id,step_number FROM outreach_sends WHERE tenant_id=$1 GROUP BY 1,2 HAVING count(*)>1"))
      .toEqual([]);

    for (const table of ["outreach_campaigns", "outreach_prospects", "outreach_mailboxes", "outreach_sends"]) {
      const seen = await world.database.db.tenant(tenantB, async (tx) =>
        (await tx.query(`SELECT 1 FROM ${table} WHERE tenant_id=$1`, [r.tenant])).rows);
      expect(seen, table).toEqual([]);
    }
    const inside = world.owner(tenantB, ownerB, [r.tenant, tenantB]);
    expect([(await inside.listCampaigns()).items, (await inside.listMailboxes()).items]).toEqual([[], []]);
    for (const fn of [
      () => inside.getCampaign(r.campaignId), () => inside.listProspects(r.campaignId, {}),
      () => inside.pauseCampaign(r.campaignId, randomUUID()),
    ]) await expect(fn()).rejects.toBeInstanceOf(NotFound);
    const outside = world.owner(tenantB, ownerB, [r.tenant]);
    for (const fn of [
      () => outside.listCampaigns(), () => outside.getCampaign(r.campaignId), () => outside.listMailboxes(),
    ]) await expect(fn()).rejects.toBeInstanceOf(NotFound);

    expect(fetched).not.toHaveBeenCalled();
    fetched.mockRestore();
  }, 180_000);
});
