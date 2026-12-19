// outreach-sequencer.md OS-1, OS-3, OS-4, OS-7, OS-8, OS-9, OS-22 against local Postgres.
import { randomUUID } from "node:crypto";
import {
  NotFound, OUTREACH_CAMPAIGN_ACTIVATE_ACTION, OUTREACH_ERROR_CODES, TenantDenied, ValidationFailed,
} from "@zs/contracts";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createOutreachOperator } from "../../src/edge/outreach-session.js";
import { derivedId } from "../../src/index.js";
import { ADDR, ADDRESS, campaignBody, createWorld, OTHER, prospect, SCOPES, type World } from "./harness.js";

let world: World;
let tA: string;
let tB: string;
let oA: string;
let sA: string;
let oB: string;
let boxes: [string, string];

beforeAll(async () => { world = await createWorld(); });
afterAll(async () => { await world?.close(); });
beforeEach(async () => {
  tA = await world.tenant("Tenant A");
  tB = await world.tenant("Tenant B");
  oA = await world.member(tA, "owner");
  sA = await world.member(tA, "staff");
  oB = await world.member(tB, "owner");
  boxes = [await world.mailbox(tA, ADDR, { displayName: "Owner A" }), await world.mailbox(tA, OTHER, { displayName: "Owner B" })];
});

const own = () => world.owner(tA, oA, [tA]);
const mem = (allowed = [tA]) => world.member_session(tA, oA, allowed);
const q = <T extends Record<string, any> = Record<string, any>>(sql: string, ...p: unknown[]) => world.rows<T>(sql, [tA, ...p]);
const camp = async (change: Record<string, unknown> = {}) => (await own().createCampaign(campaignBody(boxes, change), randomUUID())).result;
const imp = (id: string, rows: unknown[]) => own().importProspects(id, { prospects: rows }, randomUUID());
const pRows = (id: string) => q(
  "SELECT email,status,mailbox_id,next_step,to_char(next_due_on,'YYYY-MM-DD') AS next_due_on " +
  "FROM outreach_prospects WHERE tenant_id=$1 AND campaign_id=$2 ORDER BY email", id);
const activate = (id: string, sess?: ReturnType<World["member_session"]>) => world.activate(tA, oA, id, sess);
const expectRefused = (p: Promise<unknown>, code: string, reason?: string) =>
  expect(p).rejects.toMatchObject(reason ? { code, details: { reason } } : { code });
const seedBulk = (campaignId: string) => q(
  "INSERT INTO outreach_prospects (tenant_id,id,campaign_id,mailbox_id,email,first_name,company,created_at,updated_at) " +
  "SELECT $1,gen_random_uuid(),$2,$3,'bulk'||n||'@bulk.example','B','C',now(),now() FROM generate_series(1,4999) n",
  campaignId, boxes[0]);
const oneStep = (subject: string, body: string) => [{ subject, body, delayBusinessDays: 0 }];

describe("access (OS-1)", () => {
  it("answers NotFound off-allowlist, TenantDenied for staff, and isolates tenant B", async () => {
    const made = await camp();
    await imp(made.id, [prospect(1)]);
    const pid = (await q<{ id: string }>("SELECT id FROM outreach_prospects WHERE tenant_id=$1"))[0]!.id;
    const out = world.owner(tB, oB, [tA]);
    const offAllow = [
      () => out.listCampaigns(), () => out.listMailboxes(), () => out.createCampaign(campaignBody(boxes), randomUUID()),
      () => out.getCampaign("not-a-uuid"), () => out.listProspects("not-a-uuid", {}), () => world.owner(tA, oA, []).listCampaigns(),
    ];
    for (const fn of offAllow) await expect(fn()).rejects.toBeInstanceOf(NotFound);

    const staff = world.owner(tA, sA, [tA]);
    for (const fn of [
      () => staff.listCampaigns(), () => staff.createCampaign(campaignBody(boxes), randomUUID()),
      () => staff.requestActivation(made.id, randomUUID()), () => staff.pauseCampaign(made.id, randomUUID()),
    ]) await expect(fn()).rejects.toBeInstanceOf(TenantDenied);

    const b = world.owner(tB, oB, [tA, tB]);
    for (const fn of [
      () => b.getCampaign(made.id), () => b.listProspects(made.id, {}), () => b.pauseCampaign(made.id, randomUUID()),
      () => b.stopProspect(pid, randomUUID()), () => b.requestActivation(made.id, randomUUID()),
      () => b.importProspects(made.id, { prospects: [prospect(2)] }, randomUUID()),
    ]) await expect(fn()).rejects.toBeInstanceOf(NotFound);
    expect([(await b.listCampaigns()).items, (await b.listMailboxes()).items]).toEqual([[], []]);

    const { approvalId } = await own().requestActivation(made.id, randomUUID());
    await expect(mem([]).approveApproval(approvalId, {}, randomUUID())).rejects.toBeInstanceOf(TenantDenied);
    expect((await own().getCampaign(made.id)).campaign.status).toBe("draft");
  });
});

describe("mailboxes (OS-3)", () => {
  const boxRow = (id: string) => q<any>(
    "SELECT status,sealed_refresh_token AS t,display_name,daily_limit,paused_until,pause_reason " +
    "FROM outreach_mailboxes WHERE tenant_id=$1 AND id=$2", id).then((r) => r[0]!);

  it("connects, lists without secrets, reconnects clearing pause/reauthorize, disconnects, replays, denies off-list", async () => {
    const listed = (await own().listMailboxes()).items;
    expect(listed.map((m) => [m.email, m.status, m.dailyLimit, m.sendsToday])).toEqual([[ADDR, "active", 20, 0], [OTHER, "active", 20, 0]]);
    expect(JSON.stringify(listed)).not.toMatch(/zsg1|sealed|history|lease/);

    await q("UPDATE outreach_mailboxes SET status='reauthorize',paused_until='9999-12-31T00:00:00Z'," +
      "pause_reason='history_gap' WHERE tenant_id=$1 AND id=$2", boxes[0]);
    const before = (await boxRow(boxes[0])).t;
    expect(await world.mailbox(tA, ADDR, { displayName: "Owner D", dailyLimit: 10 })).toBe(boxes[0]);
    const after = await boxRow(boxes[0]);
    expect(after).toMatchObject({ status: "active", display_name: "Owner D", daily_limit: 10, paused_until: null, pause_reason: null });
    expect(after.t).not.toBe(before);
    expect(await q("SELECT 1 FROM outreach_mailboxes WHERE tenant_id=$1")).toHaveLength(2);

    await world.disconnect(tA, boxes[1]);
    expect(await boxRow(boxes[1])).toMatchObject({ status: "disconnected", t: null });
    await world.mailbox(tA, OTHER);
    expect((await boxRow(boxes[1])).status).toBe("active");

    const op = createOutreachOperator(world.deps([tA]), tA);
    const cmd = {
      mailboxId: boxes[0], email: ADDR, displayName: "Owner A", dailyLimit: 20,
      sealedRefreshToken: after.t, grantedScopes: SCOPES, idempotencyKey: `outreach:mailbox:${boxes[0]}:retry-1`,
    };
    const first = await op.connectMailbox(cmd);
    expect((await op.connectMailbox(cmd)).result).toEqual(first.result);
    await expectRefused(op.connectMailbox({ ...cmd, mailboxId: randomUUID(), idempotencyKey: `outreach:mailbox:${boxes[0]}:retry-2` }),
      "Conflict");
    await expect(world.mailbox(tB, "x@zerosum-solutions.com", { allowed: [tA] })).rejects.toBeInstanceOf(TenantDenied);
    expect(await world.rows("SELECT 1 FROM outreach_mailboxes WHERE tenant_id=$1", [tB])).toHaveLength(0);
  });
});

describe("campaign create (OS-4, OS-5)", () => {
  it("creates a draft with digest/steps, replays, and rejects foreign mailbox", async () => {
    const key = randomUUID();
    const first = await own().createCampaign(campaignBody(boxes), key);
    expect(first.result).toMatchObject({
      name: "Spring outreach", status: "draft", pausedReason: null, window: { start: "08:00", end: "10:30" },
      dailyCapPerMailbox: 2, activationApprovalId: null, activatedAt: null, mailboxIds: [...boxes].sort(),
    });
    expect(first.result.contentDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(await own().createCampaign(campaignBody(boxes), key)).toEqual(first);
    expect(await q("SELECT step_number,delay_business_days,subject FROM outreach_campaign_steps " +
      "WHERE tenant_id=$1 AND campaign_id=$2 ORDER BY 1", first.result.id)).toEqual([
      { step_number: 1, delay_business_days: 0, subject: "Quick idea for {{company}}" },
      { step_number: 2, delay_business_days: 3, subject: null }, { step_number: 3, delay_business_days: 5, subject: null }]);
    expect((await camp()).contentDigest).toBe(first.result.contentDigest);
    expect((await camp({ dailyCapPerMailbox: 3 })).contentDigest).not.toBe(first.result.contentDigest);
    expect((await camp({ dailyCapPerMailbox: undefined })).dailyCapPerMailbox).toBe(20);

    const other = await world.mailbox(tB, "b@zerosum-solutions.com", { allowed: [tB] });
    await expectRefused(own().createCampaign(campaignBody([boxes[0], other]), randomUUID()), "ValidationFailed");
    expect(await q("SELECT 1 FROM outreach_campaigns WHERE tenant_id=$1")).toHaveLength(4);
  });

  const s0 = { subject: "s", body: "b", delayBusinessDays: 0 };
  const invalid: Array<[string, Record<string, unknown>, string]> = [
    ["no steps", { steps: [] }, "steps"],
    ["six steps", { steps: [s0, ...Array.from({ length: 5 }, () => ({ body: "b", delayBusinessDays: 1 }))] }, "steps"],
    ["step 1 delay", { steps: [{ ...s0, delayBusinessDays: 1 }] }, "steps.0.delayBusinessDays"],
    ["step 1 no subject", { steps: [{ body: "b", delayBusinessDays: 0 }] }, "steps.0.subject"],
    ["follow-up subject", { steps: [s0, { subject: "x", body: "b", delayBusinessDays: 1 }] }, "steps.1.subject"],
    ["follow-up no delay", { steps: [s0, { body: "b", delayBusinessDays: 0 }] }, "steps.1.delayBusinessDays"],
    ["subject newline", { steps: [{ ...s0, subject: "a\nb" }] }, "steps.0.subject"],
    ["window < 30m", { window: { start: "08:00", end: "08:20" } }, "window.end"],
    ["window reversed", { window: { start: "10:00", end: "09:00" } }, "window.end"],
    ["cap 0", { dailyCapPerMailbox: 0 }, "dailyCapPerMailbox"],
    ["cap 51", { dailyCapPerMailbox: 51 }, "dailyCapPerMailbox"],
    ["no mailboxes", { mailboxIds: [] }, "mailboxIds"],
    ["repeated mailbox", { mailboxIds: ["dup"] }, "mailboxIds"],
    ["unknown body var", { steps: [{ ...s0, body: "Hi {{name}}" }] }, "steps.0.body"],
    ["unknown subject var", { steps: [{ ...s0, subject: "{{ company }}" }] }, "steps.0.subject"],
    ["unknown follow-up var", { steps: [s0, { body: "{{first_name}} }}", delayBusinessDays: 1 }] }, "steps.1.body"],
  ];
  it.each(invalid)("refuses %s with field path", async (label, change, path) => {
    const body = campaignBody(boxes, change);
    if (change.mailboxIds && (change.mailboxIds as string[])[0] === "dup") body.mailboxIds = [boxes[0], boxes[0]];
    const err = await own().createCampaign(body, randomUUID()).then(() => null, (e: unknown) =>
      e as ValidationFailed & { details: { issues: Array<{ path: string; message: string }> } });
    expect(err).toMatchObject({ code: "ValidationFailed" });
    expect(err!.details.issues.map((i) => i.path)).toContain(path);
    if (label.includes("unknown")) expect(err!.details.issues.find((i) => i.path === path)!.message).toBe("unknown_variable");
  });
});

describe("prospect import (OS-7)", () => {
  it("reports each rejection reason, splits valid rows across mailboxes, reserves excluded, derives id, enforces limits", async () => {
    const made = await camp();
    await world.denyConsent(tA, "denied@acme9.example");
    await world.suppress(tA, "gone@acme8.example");
    const res = (await imp(made.id, [
      prospect(1), prospect(2), prospect(3), prospect(4), prospect(5, { company: "Broken English Jewelry" }),
      prospect(6, { email: "gone@acme8.example" }), prospect(7, { email: "denied@acme9.example" }),
      prospect(1, { firstName: "Again" }), prospect(8, { email: "postmaster@acme10.example" }),
      prospect(9, { industry: "" }), prospect(10, { email: "not-an-email" }), prospect(11, { mailboxId: randomUUID() }),
    ])).result;
    expect(res).toEqual({
      imported: 4, excluded: 0, rejected: [
        { index: 4, reason: "hard_suppressed" }, { index: 5, reason: "suppressed" }, { index: 6, reason: "consent_denied" },
        { index: 7, reason: "duplicate" }, { index: 8, reason: "role_address" }, { index: 9, reason: "missing_field" },
        { index: 10, reason: "invalid_email" }, { index: 11, reason: "mailbox_not_in_campaign" },
      ],
    });
    for (const { reason } of res.rejected) expect(OUTREACH_ERROR_CODES).toContain(reason);
    const stored = await pRows(made.id);
    expect(stored.map((r) => r.email)).toEqual([1, 2, 3, 4].map((n) => `pat${n}@acme${n}.example`));
    expect(stored.every((r) => r.status === "pending" && r.next_step === null)).toBe(true);
    const counts = new Map<string, number>();
    for (const r of stored) counts.set(r.mailbox_id, (counts.get(r.mailbox_id) ?? 0) + 1);
    expect([...counts.values()]).toEqual([2, 2]);
    const pid = (await q<{ id: string }>("SELECT id FROM outreach_prospects WHERE tenant_id=$1 AND email=$2", "pat1@acme1.example"))[0]!.id;
    expect(pid).toBe(derivedId(tA, "outreach-prospect", "pat1@acme1.example"));

    const plain = await camp({ steps: oneStep("Hello", "A note.") });
    const ex = { email: "excluded@acme2.example", firstName: "", company: "", excluded: true };
    const resEx = (await imp(plain.id, [
      prospect(12, { firstName: "", company: "", industry: undefined, mailboxId: boxes[1] }), ex, ex,
      { email: "postmaster@acme3.example", firstName: "", company: "", excluded: true },
      { email: "denied-excluded@acme4.example", firstName: "", company: "Broken English", excluded: true },
    ])).result;
    expect(resEx).toEqual({ imported: 1, excluded: 3, rejected: [{ index: 2, reason: "duplicate" }] });
    const pStored = await pRows(plain.id);
    expect(pStored.find((r) => r.email === "pat12@acme12.example")!.mailbox_id).toBe(boxes[1]);
    expect(pStored.filter((r) => r.status === "excluded")).toHaveLength(3);
    expect((await imp(made.id, [prospect(2, { email: ex.email })])).result.rejected).toEqual([{ index: 0, reason: "duplicate" }]);

    expect((await activate(made.id)).execution.result).toMatchObject({ status: "active" });
    await expectRefused(imp(made.id, [prospect(20)]), "Conflict", "campaign_active");
  });

  it("handles {{opener}} requirement, trimming, bounds, DB constraint, and 500/5,000 limits", async () => {
    const made = await camp({ steps: oneStep("Hi {{first_name}}", "{{opener}}\n\nWorth a chat?") });
    const res = (await imp(made.id, [
      prospect(1, { opener: "  Loved your talk on wholesale pricing.  " }), prospect(2), prospect(3, { opener: "   " }),
      prospect(4, { opener: "{{company}} just opened a store." }),
      { email: "ex@acme5.example", firstName: "", company: "", opener: "ignored", excluded: true },
    ])).result;
    expect(res).toEqual({
      imported: 2, excluded: 1, rejected: [{ index: 1, reason: "missing_field" }, { index: 2, reason: "missing_field" }],
    });
    expect((await q<{ email: string; opener: string | null }>(
      "SELECT email,opener FROM outreach_prospects WHERE tenant_id=$1 ORDER BY email")).map((r) => [r.email, r.opener]))
      .toEqual([["ex@acme5.example", null], ["pat1@acme1.example", "Loved your talk on wholesale pricing."],
        ["pat4@acme4.example", "{{company}} just opened a store."]]);

    const bounded = await camp({ steps: oneStep("Hi {{first_name}}", "{{opener}}") });
    expect((await imp(bounded.id, [prospect(6, { opener: "o".repeat(300) })])).result.imported).toBe(1);
    expect((await imp(bounded.id, [prospect(11, { opener: ` ${"o".repeat(300)} ` })])).result.imported).toBe(1);
    for (const opener of ["o".repeat(301), "line one\nline two", "line one\rline two"]) {
      await expect(imp(bounded.id, [prospect(7), prospect(8, { opener })])).rejects.toMatchObject({
        code: "ValidationFailed", details: { issues: [{ path: "prospects.1.opener" }] },
      });
    }
    expect(await q("SELECT 1 FROM outreach_prospects WHERE tenant_id=$1 AND email IN ('pat7@acme7.example','pat8@acme8.example')"))
      .toHaveLength(0);
    const plain = await camp();
    expect((await imp(plain.id, [prospect(9), prospect(10, { opener: "A line." })])).result.imported).toBe(2);
    expect((await own().listProspects(plain.id, {})).items.map((i: { opener: string | null }) => i.opener ?? "none").sort())
      .toEqual(["A line.", "none"]);
    for (const bad of ["a\nb", "a\rb", "", "   ", "o".repeat(301)]) {
      await expect(q("UPDATE outreach_prospects SET opener=$2 WHERE tenant_id=$1", bad)).rejects.toThrow(/outreach_prospects_opener/);
    }

    const lim = await camp();
    await expectRefused(imp(lim.id, Array.from({ length: 501 }, (_, i) => prospect(i))), "ValidationFailed");
    await seedBulk(lim.id);
    await expectRefused(imp(lim.id, [prospect(501), prospect(502)]), "ValidationFailed");
    const kept = (await imp(lim.id, [
      { email: "not-an-email", firstName: "X", company: "Y" }, { ...prospect(502), email: "bulk1@bulk.example" }, prospect(501),
    ])).result;
    expect([kept.imported, kept.rejected.length]).toEqual([1, 2]);
  });
});

describe("activation, pause, stop and reads (OS-8, OS-9, OS-22)", () => {
  let from = 0;
  async function ready(count = 4) {
    const made = await camp();
    const start = from;
    from += count;
    await imp(made.id, Array.from({ length: count }, (_, i) => prospect(start + i + 1 + (start > 0 ? 100 : 0))));
    return made;
  }

  it("requires approval, summarizes/truncates fields, activates with tenant local date, refuses active", async () => {
    const made = await ready();
    await expect(world.directActivate(tA, oA, made.id, made.contentDigest, 4)).rejects.toBeInstanceOf(TenantDenied);
    await expect(world.owner(tA, sA, [tA]).requestActivation(made.id, randomUUID())).rejects.toBeInstanceOf(TenantDenied);
    const key = randomUUID();
    const { approvalId } = await own().requestActivation(made.id, key);
    expect((await own().requestActivation(made.id, key)).approvalId).toBe(approvalId);
    const ap = (await q<any>("SELECT status,summary,action_type,payload FROM approvals WHERE tenant_id=$1 AND id=$2", approvalId))[0]!;
    expect(ap).toMatchObject({
      status: "pending", action_type: OUTREACH_CAMPAIGN_ACTIVATE_ACTION,
      payload: { campaignId: made.id, contentDigest: made.contentDigest, prospectCount: 4 },
    });
    for (const part of ["Spring outreach", "4 prospects", ADDR, "08:00-10:30", "Quick idea for {{company}}"]) {
      expect(ap.summary).toContain(part);
    }
    await expect(world.member_session(tA, sA, [tA]).approveApproval(approvalId, {}, randomUUID())).rejects.toBeInstanceOf(TenantDenied);
    expect((await mem().approveApproval(approvalId, {}, randomUUID())).execution.result)
      .toMatchObject({ status: "active", activationApprovalId: approvalId, pausedReason: null });
    expect((await pRows(made.id)).every((r) => r.status === "active" && r.next_step === 1 && r.next_due_on === "2026-11-09")).toBe(true);
    const row = (await q<{ activated_at: Date }>("SELECT activated_at FROM outreach_campaigns WHERE tenant_id=$1 AND id=$2", made.id))[0]!;
    expect(row.activated_at.toISOString()).toBe(new Date(world.time.ms).toISOString());
    await expectRefused(activate(made.id), "Conflict", "campaign_not_activatable");

    const long = await camp({ name: "N".repeat(100), steps: oneStep("S".repeat(140), "Hi") });
    await imp(long.id, [prospect(201), prospect(202), prospect(203)]);
    const longId = (await own().requestActivation(long.id, randomUUID())).approvalId;
    const summary = (await q<{ summary: string }>("SELECT summary FROM approvals WHERE tenant_id=$1 AND id=$2", longId))[0]!.summary;
    expect(summary.length).toBeLessThanOrEqual(500);
    expect([summary.includes("3 prospects"), summary.includes("08:00-10:30"), summary.endsWith('"')]).toEqual([true, true, true]);

    const tz = await ready(1);
    const saved = world.time.ms;
    world.time.ms = Date.parse("2026-11-10T03:00:00.000Z");
    try {
      await activate(tz.id);
      expect((await pRows(tz.id))[0]!.next_due_on).toBe("2026-11-09");
    } finally { world.time.ms = saved; }
  });

  it.each([
    ["an import", async (id: string) => { await imp(id, [prospect(50)]); }],
    ["a prospect stop", async () => {
      const target = (await q<{ id: string }>("SELECT id FROM outreach_prospects WHERE tenant_id=$1 ORDER BY email LIMIT 1"))[0]!.id;
      await own().stopProspect(target, randomUUID());
    }],
  ])("is campaign_changed when %s lands between request and approval", async (_label, mutate) => {
    const made = await ready(2);
    const { approvalId } = await own().requestActivation(made.id, randomUUID());
    await mutate(made.id);
    await expectRefused(mem().approveApproval(approvalId, {}, randomUUID()), "Conflict", "campaign_changed");
    expect((await own().getCampaign(made.id)).campaign.status).toBe("draft");
  });

  it.each<[string, () => Promise<string>]>([
    ["no_prospects", async () => (await camp()).id],
    ["mailbox_unavailable", async () => {
      const made = await ready(1);
      await q("UPDATE outreach_mailboxes SET status='reauthorize' WHERE tenant_id=$1 AND id=$2", boxes[0]);
      return made.id;
    }],
    ["time_zone_missing", async () => { await world.profile(tA, { timeZone: null }); return (await ready(1)).id; }],
    ["postal_address_missing", async () => { await world.profile(tA, { postalAddress: null }); return (await ready(1)).id; }],
    ["postal_address_placeholder", async () => {
      await world.profile(tA, { postalAddress: { ...ADDRESS, line1: "PLACEHOLDER: postal address" } });
      return (await ready(1)).id;
    }],
    ["template_placeholder", async () => {
      const made = await camp({ steps: oneStep("Hello", "Replace this Placeholder text") });
      await imp(made.id, [prospect(301)]);
      return made.id;
    }],
  ])("refuses activation with %s", async (reason, setup) => {
    const id = await setup();
    await expectRefused(activate(id), "Conflict", reason);
    expect((await own().getCampaign(id)).campaign.status, reason).toBe("draft");
  });

  it("pauses/resumes keeping schedules, stops open prospect only, and pages prospects by cursor", async () => {
    const draft = await camp();
    expect((await own().pauseCampaign(draft.id, randomUUID())).result).toMatchObject({ status: "draft", pausedReason: null });
    const made = await camp();
    await imp(made.id, [prospect(1), prospect(2)]);
    await activate(made.id);
    const key = randomUUID();
    const paused = await own().pauseCampaign(made.id, key);
    expect(paused.result).toMatchObject({ status: "paused", pausedReason: "owner" });
    expect(await own().pauseCampaign(made.id, key)).toEqual(paused);
    expect((await own().pauseCampaign(made.id, randomUUID())).result.status).toBe("paused");
    await q("UPDATE outreach_prospects SET next_step=2,next_due_on='2026-11-12' WHERE tenant_id=$1 AND email='pat1@acme1.example'");
    await imp(made.id, [prospect(3)]);
    expect((await activate(made.id)).execution.result).toMatchObject({ status: "active", pausedReason: null });
    expect((await pRows(made.id)).map((r) => [r.email, r.status, r.next_step, r.next_due_on])).toEqual([
      ["pat1@acme1.example", "active", 2, "2026-11-12"], ["pat2@acme2.example", "active", 1, "2026-11-09"],
      ["pat3@acme3.example", "active", 1, "2026-11-09"]]);

    const [first, second] = await q<{ id: string }>("SELECT id FROM outreach_prospects WHERE tenant_id=$1 ORDER BY email");
    expect((await own().stopProspect(first!.id, randomUUID())).result).toMatchObject({
      id: first!.id, status: "stopped", nextStep: null, nextDueOn: null, stoppedAt: new Date(world.time.ms).toISOString(),
    });
    expect((await own().stopProspect(first!.id, randomUUID())).result.status).toBe("stopped");
    await q("UPDATE outreach_prospects SET status='replied',next_step=NULL,next_due_on=NULL WHERE tenant_id=$1 AND id=$2", second!.id);
    expect((await own().stopProspect(second!.id, randomUUID())).result.status).toBe("replied");

    const pg = await camp();
    await imp(pg.id, [
      ...Array.from({ length: 5 }, (_, i) => prospect(i + 10)),
      { email: "ex@acme.example", firstName: "", company: "", excluded: true },
    ]);
    const detail = await own().getCampaign(pg.id);
    expect([detail.campaign.id, detail.prospectCounts, detail.sendsToday]).toEqual([
      pg.id, { pending: 5, excluded: 1 }, [...boxes].sort().map((mailboxId) => ({ mailboxId, count: 0 })),
    ]);
    expect(detail.steps.map((s) => [s.stepNumber, s.delayBusinessDays, s.subject]))
      .toEqual([[1, 0, "Quick idea for {{company}}"], [2, 3, null], [3, 5, null]]);
    expect((await own().listCampaigns()).items.map((c) => c.id)).toContain(pg.id);
    const seen: string[] = [];
    for (let cursor: string | undefined, guard = 0; guard < 5; guard += 1) {
      const page = await own().listProspects(pg.id, { limit: "2", ...(cursor ? { cursor } : {}) });
      seen.push(...page.items.map((p) => p.email));
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    expect(seen).toEqual(["ex@acme.example", ...[10, 11, 12, 13, 14].map((n) => `pat${n}@acme${n}.example`)]);
    expect((await own().listProspects(pg.id, { status: "excluded" })).items.map((p) => p.email)).toEqual(["ex@acme.example"]);
    for (const qObj of [{ cursor: "not-a-cursor" }, { limit: "500" }]) {
      await expectRefused(own().listProspects(pg.id, qObj), "ValidationFailed");
    }
  });
});
