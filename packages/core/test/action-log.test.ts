// Backlog B05: owner's redacted action log (two-tenant RLS denial, owner-only, redaction, paging).
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AGENT_KINDS, NotFound, TenantDenied, actionLogPageSchema } from "@zs/contracts";
import {
  agentActorId, automationActorId, emailFeedbackActorId, enrichmentActorId, imageActorId,
  inboundSmsActorId, intakeWorkerActorId, outreachOperatorActorId, publicIntakeActorId,
  smsStatusActorId, transcriptionActorId, unsubscribeActorId, voiceActorId,
} from "../src/index.js";
import { derivedId } from "../src/edge/ids.js";
import { OUTCOMES, serviceActors } from "../src/actions/log.js";
import { expectAll, openTwoTenant } from "./edge-helpers.js";

const START = Date.parse("2026-11-20T09:00:00.000Z"), at = (s: number) => new Date(START + s * 1000);
const EMAIL = "mira.rowe@haldenrowe.example", PHONE = "+15555550142", SECRET = "zs-test-token-9f3c2a7e-not-a-secret";
const BODY = "Hi Mira, your sapphire ring is ready for pickup on Saturday.", ASSET = "7a1c3e5f-2b4d-4c6e-8a0b-9d1f3e5a7c90";

let env: Awaited<ReturnType<typeof openTwoTenant>>;
let ownerA: string, ownerAMember: string, staffA: string, ownerB: string;
let sendId: string, approvalId: string, tokenId: string, contactId: string;
let standingId: string, skippedId: string, expiredId: string, expiredApprovalId: string;

const ins = async (
  t: string, actorId: string, actionType: string, s: number,
  opts: { type?: string; payload?: unknown; result?: unknown; approvalId?: string } = {},
) => {
  const id = randomUUID();
  await env.service((tx) => tx.query(
    "INSERT INTO actions (tenant_id,id,actor_id,action_type,target,payload,approval_reference,"
    + "idempotency_key,result,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
    [t, id, actorId, actionType, JSON.stringify({ tenantId: t, type: opts.type ?? "contact", id: randomUUID() }),
      JSON.stringify(opts.payload ?? {}), opts.approvalId ? JSON.stringify({ tenantId: t, id: opts.approvalId }) : null,
      randomUUID(), JSON.stringify(opts.result ?? {}), at(s)]));
  return id;
};
const insAppr = async (t: string, by: string, exp = at(86_400)) => {
  const id = randomUUID();
  await env.service((tx) => tx.query(
    "INSERT INTO approvals (tenant_id,id,action_type,target_type,target_id,payload,summary,"
    + "requested_by,requested_at,expires_at,status,decided_by,decided_at)"
    + " VALUES ($1,$2,'reply.send','reply',$3,$4,$5,$6,$7,$8,'approved',$6,$7)",
    [t, id, randomUUID(), JSON.stringify({ to: EMAIL, body: BODY }), `Send to ${EMAIL}`, by, at(-60), exp]));
  return id;
};

beforeAll(async () => {
  env = await openTwoTenant(START);
  ({ userId: ownerA, memberId: ownerAMember } = await env.addMember(env.a, "owner"));
  staffA = (await env.addMember(env.a, "staff")).userId; ownerB = (await env.addMember(env.b, "owner")).userId;
  const saved = await env.session(ownerA).upsertContact({ displayName: "Mira Rowe", email: EMAIL, phone: PHONE }, randomUUID());
  contactId = (saved.result as { contact: { id: string } }).contact.id;
  env.clk.now = at(1).getTime();
  await env.session(ownerA).upsertContact({ displayName: "Mira Rowe", email: EMAIL }, randomUUID());
  env.clk.now = START;
  approvalId = await insAppr(env.a, ownerA); expiredApprovalId = await insAppr(env.a, ownerA, at(-1));
  tokenId = randomUUID();
  await env.service((tx) => tx.query(
    "INSERT INTO automation_tokens (tenant_id,id,name,created_by,created_at) VALUES ($1,$2,'Zap',$3,$4)",
    [env.a, tokenId, ownerA, at(0)]));
  const rows: Parameters<typeof ins>[] = [
    [env.a, agentActorId(env.a), "reply.send", 10, { type: "reply", approvalId,
      payload: { to: EMAIL, body: BODY, apiKey: SECRET }, result: { status: "queued", to: EMAIL, preview: BODY } }],
    [env.a, publicIntakeActorId(env.a), "intake.submit", 20, { payload: { email: EMAIL }, result: { status: `sent to ${EMAIL}` } }],
    [env.a, randomUUID(), "contact.upsert", 30, { result: { token: SECRET } }],
    [env.a, automationActorId(env.a, tokenId), "approval.request", 40],
    [env.a, agentActorId(env.a, "appointment_reminder"), "agent.reminder.queue", 50, { approvalId: randomUUID(),
      payload: { standingApprovalId: approvalId, values: { name: "Mira" } }, result: { outcome: "queued", approvalId } }],
    [env.a, agentActorId(env.a, "review_request"), "agent.review.queue", 51, { approvalId: randomUUID(),
      payload: { standingApprovalId: approvalId }, result: { outcome: "skipped", reason: "daily_cap", approvalId: null } }],
    [env.a, ownerA, "site.release.publish", 52, { type: "site", approvalId: expiredApprovalId }],
    [env.a, ownerA, "booking.outcome.set", 53, { type: "booking", result: { outcome: "no_show", changed: true } }],
    [env.a, voiceActorId(env.a), "voice.textback.optin", 54, { result: { outcome: "denied", messageId: null } }],
    [env.a, ownerA, "source.observe", 55, { result: { applied: false } }],
    [env.a, ownerA, "booking.cancel", 56, { type: "booking", result: { customerNotice: "already_cancelled" } }],
    [env.a, ownerA, "media.asset.upload", 57, { type: "media_asset", result: { id: ASSET, sha256: "ab" } }],
    [env.a, smsStatusActorId(env.a), "sms.status", 60, { result: { status: "mira_rowe_haldenrowe" } }],
    [env.a, publicIntakeActorId(env.a), "booking.confirmation_send", 70, { result: { notice: "no_email" } }],
    [env.a, outreachOperatorActorId(env.a), "outreach.mailbox.connect", 80],
  ];
  const ids: string[] = []; for (const r of rows) ids.push(await ins(...r));
  sendId = ids[0]!; standingId = ids[4]!; skippedId = ids[5]!; expiredId = ids[6]!;
  await ins(env.b, ownerB, "contact.upsert", 15, { payload: { email: EMAIL } });
});
afterAll(() => env?.close());

describe("action log", () => {
  it("enforces owner-only, two-tenant denial (incl. RLS) and 404 on bad IDs", async () => {
    await expectAll([
      () => env.session(staffA).listActions({}), () => env.session(staffA).listActions({ limit: "500" }),
      () => env.session(staffA).getAction(sendId), () => env.session(randomUUID()).listActions({}),
      () => env.session(ownerA, env.b).listActions({}),
    ], TenantDenied);
    const aIds = new Set((await env.session(ownerA).listActions({ limit: 100 })).items.map((i) => i.id));
    const b = await env.session(ownerB, env.b).listActions({ limit: 100 });
    expect([b.items.length, b.items.some((i) => aIds.has(i.id))]).toEqual([1, false]);
    await expectAll([
      () => env.session(ownerB, env.b).getAction(sendId),
      () => env.session(ownerA).getAction(randomUUID()), () => env.session(ownerA).getAction("not-an-id"),
    ], NotFound);
    expect((await env.runB("SELECT count(*)::int AS n FROM actions WHERE tenant_id=$1", [env.a])).rows[0]).toEqual({ n: 0 });
  });

  it("redacts sensitive values, allowlists outcomes, links approvals/targets and classifies actors", async () => {
    const o = env.session(ownerA), page = await o.listActions({ limit: 100 }), text = JSON.stringify(page);
    expect(actionLogPageSchema.parse(page)).toEqual(page);
    for (const s of [EMAIL, "haldenrowe", PHONE, "5550142", BODY, "sapphire", "Mira", SECRET, "zs-test-token"]) {
      expect(text).not.toContain(s);
    }
    const receipt = await o.getAction(sendId);
    for (const s of [EMAIL, BODY, SECRET]) expect(JSON.stringify(receipt)).not.toContain(s);
    for (const w of ["dead_letter", "review", "blocked", "uncertain", "stopped", "bounced", "no_match"]) {
      expect(OUTCOMES.has(w), w).toBe(true);
    }
    for (const w of OUTCOMES) expect(w).toMatch(/^[a-z][a-z_]{0,39}$/);
    const byType = Object.fromEntries(page.items.map((i) => [i.actionType, i]));
    expect(Object.fromEntries(page.items.map((i) => [i.actionType, i.outcome]))).toMatchObject({
      "reply.send": "queued", "intake.submit": "done", "sms.status": "done",
      "booking.confirmation_send": "skipped", "agent.review.queue": "skipped", "agent.reminder.queue": "queued",
      "booking.outcome.set": "no_show", "voice.textback.optin": "denied", "source.observe": "no_change", "booking.cancel": "no_change",
    });
    const contacts = page.items.filter((i) => i.actionType === "crm.contact.create-or-find");
    expect(contacts.map((c) => [c.target, c.approval]))
      .toEqual([[{ type: "contact", id: contactId }, null], [{ type: "contact", id: contactId }, null]]);
    expect(byType["media.asset.upload"]!.target).toEqual({ type: "media_asset", id: ASSET });
    expect(page.items.filter((i) => i.approval !== null).map((i) => i.id).sort()).toEqual([sendId, standingId, expiredId].sort());
    expect(page.items.find((i) => i.id === skippedId)!.approval).toBeNull();
    expect((await o.getAction(expiredId)).approval).toEqual({ id: expiredApprovalId, status: "expired" });
    expect(await o.getAction(standingId)).toMatchObject({
      approval: { id: approvalId, status: "approved" }, outcome: "queued", actor: { kind: "agent", agent: "appointment_reminder" },
    });
    expect(receipt).toEqual({
      id: sendId, actionType: "reply.send", actor: { kind: "agent", agent: "inquiry_followup" },
      target: { type: "reply", id: expect.any(String) }, approval: { id: approvalId, status: "approved" },
      outcome: "queued", createdAt: at(10).toISOString(),
    });
    expect(Object.fromEntries(page.items.map((i) => [i.actionType, i.actor]))).toMatchObject({
      "crm.contact.create-or-find": { kind: "person", memberId: ownerAMember, role: "owner" },
      "reply.send": { kind: "agent", agent: "inquiry_followup" }, "intake.submit": { kind: "system", name: "public_intake" },
      "approval.request": { kind: "system", name: "automation" }, "outreach.mailbox.connect": { kind: "system", name: "outreach" },
    });
    expect(page.items.some((i) => i.actor.kind === "person" && i.actor.memberId === null)).toBe(true);
    const map = await env.service((tx) => serviceActors(tx, env.a));
    for (const [fn, name] of [
      [publicIntakeActorId, "public_intake"], [unsubscribeActorId, "unsubscribe"], [inboundSmsActorId, "inbound_sms"],
      [smsStatusActorId, "sms_status"], [emailFeedbackActorId, "email_feedback"], [voiceActorId, "voice"],
      [enrichmentActorId, "enrichment"], [transcriptionActorId, "transcription"], [intakeWorkerActorId, "document_intake"],
      [imageActorId, "images"], [outreachOperatorActorId, "outreach"], [(t: string) => derivedId(t, "outreach", "actor"), "outreach"],
      [(t: string) => automationActorId(t, tokenId), "automation"],
    ] as [(t: string) => string, string][]) expect(map.get(fn(env.a))).toEqual({ kind: "system", name });
    for (const a of AGENT_KINDS) expect(map.get(agentActorId(env.a, a))).toEqual({ kind: "agent", agent: a });
  });

  it("pages newest first stably, keeps tied timestamps apart, and refuses bad cursors/limit", async () => {
    const s = env.session(ownerB, env.b), ids: string[] = [], ties: string[] = [], seen: string[] = [];
    for (let i = 0; i < 5; i += 1) ids.push(await ins(env.b, ownerB, "deal.update", 100 + i));
    const p1 = await s.listActions({ limit: 2 });
    expect(p1.items.map((i) => i.id)).toEqual([ids[4], ids[3]]);
    await ins(env.b, ownerB, "deal.update", 200);
    const p2 = await s.listActions({ limit: 2, cursor: p1.nextCursor });
    const p3 = await s.listActions({ limit: 2, cursor: p2.nextCursor });
    expect([p2.items.map((i) => i.id), p3.items.map((i) => i.id), p3.nextCursor])
      .toEqual([[ids[2], ids[1]], [ids[0], expect.any(String)], null]);
    for (let i = 0; i < 4; i += 1) ties.push(await ins(env.b, ownerB, "deal.tie", 300));
    let cursor: string | null | undefined;
    do {
      const n = await s.listActions({ limit: 1, ...(cursor ? { cursor } : {}) });
      seen.push(...n.items.filter((i) => i.actionType === "deal.tie").map((i) => i.id));
      cursor = n.items.some((i) => i.actionType === "deal.tie") ? n.nextCursor : null;
    } while (cursor);
    expect(seen).toEqual([...ties].sort().reverse());
    for (const q of [
      { cursor: Buffer.from(JSON.stringify(["approvals.recent", "1", randomUUID()])).toString("base64url") },
      { cursor: Buffer.from(JSON.stringify(["actions.recent", "-999999999999999999", randomUUID()])).toString("base64url") },
      { limit: "500" },
    ]) await expect(env.session(ownerA).listActions(q)).rejects.toMatchObject({ code: "ValidationFailed" });
  });
});
