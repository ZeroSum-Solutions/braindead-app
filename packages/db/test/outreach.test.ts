// Outreach storage rules (20261109100000_outreach_sequencer.sql; OS-4, OS-5, OS-7, OS-15, OS-24, B6).
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { denySql, expectCode, useTwoTenantDb, type DbRole } from "./helpers.js";

const T0 = "2026-11-09T16:00:00.000Z", SEALED = `zsg1.${"A".repeat(43)}.${"B".repeat(16)}.${"C".repeat(60)}`;
const t = useTwoTenantDb();
const ids = {
  mbx: randomUUID(), camp: randomUUID(), app: randomUUID(), pros: randomUUID(), send: randomUUID(), inb: randomUUID(),
};
const TABLES = ["outreach_mailboxes", "outreach_campaigns", "outreach_campaign_steps", "outreach_campaign_mailboxes",
  "outreach_prospects", "outreach_sends", "outreach_inbound_events"] as const;
const sendSql = "INSERT INTO outreach_sends (tenant_id,id,campaign_id,prospect_id,mailbox_id,step_number,status,recipient_address,"
  + "subject,body,local_send_date,attempt_started_at,created_at,updated_at)"
  + " VALUES ($1,$2,$3,$4,$5,$6,$7,'sam@acme.example','S','B','2026-11-09',$8,$8,$8)";
const insSend = (r: DbRole, step: number, st: string) => r.exec(sendSql, [t.a.id, randomUUID(), ids.camp, ids.pros, ids.mbx, step, st, T0]);
const mbxSql = "INSERT INTO outreach_mailboxes (tenant_id,id,email,display_name,status,sealed_refresh_token,created_at,updated_at)"
  + " VALUES ($1,$2,$3,'B',$4,$5,$6,$6)";
const stepSql = "INSERT INTO outreach_campaign_steps (tenant_id,campaign_id,step_number,delay_business_days,subject,body)"
  + " VALUES ($1,$2,$3,$4,$5,'x')";
const campSql = "INSERT INTO outreach_campaigns (tenant_id,id,name,window_start_min,window_end_min,content_digest,created_by,"
  + "created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8)";
const insCamp = (r: DbRole, id: string, name: string, st: string, o: { pause?: string; app?: string; d?: string; end?: number } = {}) =>
  r.exec(`INSERT INTO outreach_campaigns (tenant_id,id,name,status,${o.pause ? "paused_reason," : ""}window_start_min,window_end_min,`
    + `content_digest,${o.app ? "activation_approval_id,activated_at," : ""}created_by,created_at,updated_at)`
    + ` VALUES ($1,$2,$3,$4,${o.pause ? `'${o.pause}',` : ""}480,$5,$6,${o.app ? `'${o.app}',$8,` : ""}$7,$8,$8)`,
  [t.a.id, id, name, st, o.end ?? 630, o.d ?? "a".repeat(64), randomUUID(), T0]);
const mkApp = async (st: string, target: string, action = "outreach.campaign.activate", id = randomUUID()) => {
  const d = st === "pending" ? [null, null] : [randomUUID(), T0];
  await t.s.exec("INSERT INTO approvals (tenant_id,id,action_type,target_type,target_id,payload,summary,requested_by,requested_at,"
    + "expires_at,status,decided_by,decided_at,revoked_by,revoked_at) VALUES ($1,$2,$3,'outreach_campaign',$4,'{}','Activate',"
    + "$5,$6,'2026-11-16T16:00:00Z',$7,$8,$9,$10,$11)",
  [t.a.id, id, action, target, randomUUID(), T0, st, d[0], d[1], st === "revoked" ? randomUUID() : null, st === "revoked" ? T0 : null]);
  return id;
};
const insPros = (
  r: DbRole, tid: string, id: string, email: string, st: string, o: { opener?: string | null; step?: number; due?: string } = {},
) => r.exec(`INSERT INTO outreach_prospects (tenant_id,id,campaign_id,mailbox_id,email,first_name,company,`
  + `${o.opener !== undefined ? "opener," : ""}status,${o.step ? "next_step,next_due_on," : ""}created_at,updated_at)`
  + ` VALUES ($1,$2,$3,$4,$5,'Sam','Acme',${o.opener !== undefined ? "$8," : ""}$6,${o.step ? `${o.step},'${o.due}',` : ""}$7,$7)`,
o.opener !== undefined ? [tid, id, ids.camp, ids.mbx, email, st, T0, o.opener] : [tid, id, ids.camp, ids.mbx, email, st, T0]);
const upd = (r: DbRole, tb: string, set: string, id: string, extra: unknown[] = []) =>
  r.exec(`UPDATE ${tb} SET ${set} WHERE tenant_id=$1 AND id=$2`, [t.a.id, id, ...extra]);

beforeAll(async () => {
  const a = t.a.id;
  await mkApp("approved", ids.camp, "outreach.campaign.activate", ids.app);
  await t.s.exec(mbxSql, [a, ids.mbx, "sender@example.com", "active", SEALED, T0]);
  await insCamp(t.s, ids.camp, "First", "active", { app: ids.app });
  await t.s.exec("INSERT INTO outreach_campaign_steps (tenant_id,campaign_id,step_number,delay_business_days,subject,body)"
    + " VALUES ($1,$2,1,0,'Hello','Body'), ($1,$2,2,3,NULL,'Follow up')", [a, ids.camp]);
  await t.s.exec("INSERT INTO outreach_campaign_mailboxes (tenant_id,campaign_id,mailbox_id) VALUES ($1,$2,$3)", [a, ids.camp, ids.mbx]);
  await insPros(t.s, a, ids.pros, "sam@acme.example", "active", { step: 1, due: "2026-11-09" });
  await t.s.exec(sendSql, [a, ids.send, ids.camp, ids.pros, ids.mbx, 1, "sending", T0]);
  await t.s.exec("INSERT INTO outreach_inbound_events (tenant_id,id,mailbox_id,gmail_message_id,prospect_id,kind,received_at,"
    + "recorded_at) VALUES ($1,$2,$3,'m1',$4,'reply',$5,$5)", [a, ids.inb, ids.mbx, ids.pros, T0]);
});

describe("outreach storage rules (OS-4, OS-5, OS-7, OS-15, OS-24, B6)", () => {
  it("isolates all 7 tables, guards sensitive/immutable cols, limits drafts/openers", async () => {
    const a = t.a.id;
    for (const tb of TABLES) {
      const cols = tb === "outreach_mailboxes" ? "tenant_id, id, email, status" : "*";
      expect(await t.a.count(`SELECT ${cols} FROM ${tb}`), tb).toBeGreaterThan(0);
      expect([await t.b.count(`SELECT ${cols} FROM ${tb}`), await t.b.count(`SELECT ${cols} FROM ${tb} WHERE tenant_id=$1`, [a])])
        .toEqual([0, 0]);
    }
    for (const [tb, set] of [["outreach_mailboxes", "display_name='X'"],
      ["outreach_campaigns", "status='paused', paused_reason='owner'"], ["outreach_prospects", "status='stopped'"]] as const)
      expect(await t.b.count(`UPDATE ${tb} SET ${set} WHERE tenant_id=$1`, [a]), tb).toBe(0);
    await expectCode(t.b.exec(mbxSql, [a, randomUUID(), "b@example.com", "active", SEALED, T0]), "42501");
    await expectCode(t.b.exec(stepSql, [a, ids.camp, 3, 2, null]), "42501");
    await expectCode(insPros(t.s, t.b.id, randomUUID(), "x@acme.example", "pending"), "23503");
    await denySql(t.a, "42501", [
      ...["sealed_refresh_token", "history_id", "history_checked_at", "lease_token", "lease_expires_at", "*"]
        .map((c) => `SELECT ${c} FROM outreach_mailboxes`),
      ...["UPDATE outreach_campaign_steps SET body='Changed'", "DELETE FROM outreach_campaign_steps",
        "UPDATE outreach_campaign_mailboxes SET mailbox_id=mailbox_id", "DELETE FROM outreach_campaign_mailboxes",
        "UPDATE outreach_sends SET status='sent'", "DELETE FROM outreach_sends",
        "UPDATE outreach_inbound_events SET kind='reply'", "DELETE FROM outreach_inbound_events",
        "DELETE FROM outreach_prospects", "DELETE FROM outreach_campaigns", "DELETE FROM outreach_mailboxes"]
        .map((s) => [`${s} WHERE tenant_id=$1`, [a]] as const),
    ]);
    await expectCode(insSend(t.a, 2, "sent"), "42501");
    await denySql(t.s, "42501", ["UPDATE outreach_campaign_steps SET body='x'", "UPDATE outreach_inbound_events SET kind='reply'",
      "DELETE FROM outreach_sends"].map((s) => [`${s} WHERE tenant_id=$1`, [a]] as const));

    const id = randomUUID();
    await t.a.exec(campSql, [a, id, "Second", 480, 630, "b".repeat(64), randomUUID(), T0]);
    await t.a.exec(stepSql, [a, id, 1, 0, "Hi"]);
    expect((await t.a.one<{ s: string }>("SELECT status AS s FROM outreach_campaigns WHERE tenant_id=$1 AND id=$2", [a, id])).s)
      .toBe("draft");
    await expectCode(insCamp(t.a, randomUUID(), "Third", "active", { d: "b".repeat(64) }), "42501");
    await expectCode(upd(t.s, "outreach_campaigns", "status='active'", id), "23514");
    await upd(t.a, "outreach_prospects", "status='stopped', stopped_at=$3, updated_at=$3", ids.pros, [T0]);
    await upd(t.s, "outreach_prospects", "status='active', stopped_at=NULL", ids.pros);
    for (const [tb, set, p] of [["outreach_prospects", "email='other@example.com'", []],
      ["outreach_campaigns", "content_digest=$3", ["c".repeat(64)]], ["outreach_campaigns", "window_end_min=700", []],
      ["outreach_prospects", "opener='changed'", []]] as const)
      await expectCode(upd(t.a, tb, set, tb === "outreach_campaigns" ? ids.camp : ids.pros, [...p]), "42501");

    const op = (email: string, opener: string | null) => insPros(t.a, a, randomUUID(), email, "pending", { opener });
    await op("one@acme.example", "Read your post on boilers."); await op("two@acme.example", "x".repeat(300));
    await op("none@acme.example", null);
    for (const [i, bad] of ["a\nb", "a\rb", "", "   ", "x".repeat(301)].entries())
      await expectCode(op(`bad${i}@acme.example`, bad), "23514");
    expect((await t.a.rows<{ o: string | null }>("SELECT opener AS o FROM outreach_prospects WHERE tenant_id=$1"
      + " AND email LIKE '%@acme.example' AND email<>'sam@acme.example' ORDER BY email", [a])).map((r) => r.o?.length ?? null))
      .toEqual([null, 26, 300]);
    expect(await t.b.count("SELECT 1 FROM outreach_prospects WHERE opener IS NOT NULL")).toBe(0);
  });

  it("enforces campaign/prospect/mailbox guards, send/email uniqueness, and step/window rules", async () => {
    const a = t.a.id;
    for (const st of ["completed", "draft"]) await expectCode(upd(t.a, "outreach_campaigns", "status=$3", ids.camp, [st]), "42501");
    const pend = await mkApp("pending", randomUUID()), c = randomUUID();
    await insCamp(t.s, c, "Paused", "paused", { pause: "owner", app: pend, d: "d".repeat(64) });
    const go = (aid: string) => upd(t.a, "outreach_campaigns", "status='active', paused_reason=NULL, activation_approval_id=$3", c, [aid]);
    for (const aid of [pend, await mkApp("approved", randomUUID()), await mkApp("approved", c, "outreach.campaign.pause"),
      await mkApp("revoked", c)]) await expectCode(go(aid), "42501");
    await go(await mkApp("approved", c));
    expect((await t.s.one<{ s: string }>("SELECT status AS s FROM outreach_campaigns WHERE tenant_id=$1 AND id=$2", [a, c])).s)
      .toBe("active");
    await expectCode(upd(t.a, "outreach_campaigns", "activation_approval_id=$3", c, [pend]), "42501");
    await upd(t.a, "outreach_campaigns", "status='paused', paused_reason='owner'", c);
    await upd(t.s, "outreach_campaigns", "status='completed', paused_reason=NULL", c);

    const pr = randomUUID();
    await insPros(t.s, a, pr, "guard@acme.example", "pending");
    await upd(t.a, "outreach_prospects", "status='active', next_step=1, next_due_on='2026-11-09'", pr);
    await expectCode(upd(t.a, "outreach_prospects", "next_step=2, next_due_on='2026-11-12'", pr), "42501");
    await upd(t.s, "outreach_prospects", "status='replied', next_step=NULL, next_due_on=NULL", pr);
    for (const st of ["active", "pending", "stopped"])
      await expectCode(upd(t.a, "outreach_prospects", "status=$3, next_step=1, next_due_on='2026-11-09'", pr, [st]), "42501");
    await upd(t.s, "outreach_mailboxes", "paused_until='9999-12-31T00:00:00Z', pause_reason='history_gap'", ids.mbx);
    await upd(t.a, "outreach_mailboxes", "paused_until=NULL, pause_reason=NULL", ids.mbx);
    await expectCode(upd(t.a, "outreach_mailboxes", "history_resume_token='x'", ids.mbx), "42501");
    await expectCode(upd(t.a, "outreach_mailboxes", "status='reauthorize'", ids.mbx), "42501");
    await expectCode(t.a.exec(mbxSql, [a, randomUUID(), "x@example.com", "reauthorize", SEALED, T0]), "42501");
    await upd(t.s, "outreach_mailboxes", "status='reauthorize'", ids.mbx);
    for (const [st, tok] of [["active", SEALED], ["disconnected", null], ["active", SEALED]] as const)
      await upd(t.a, "outreach_mailboxes", "status=$3, sealed_refresh_token=$4", ids.mbx, [st, tok]);
    for (const tok of [null, "not-sealed"])
      await expectCode(upd(t.s, "outreach_mailboxes", "sealed_refresh_token=$3", ids.mbx, [tok]), "23514");

    await insSend(t.s, 2, "not_sent"); await insSend(t.s, 2, "not_sent"); await insSend(t.s, 2, "sending");
    for (const st of ["sending", "uncertain", "lost"]) await expectCode(insSend(t.s, 2, st), "23505", "outreach_sends_one_attempt");
    await expectCode(insSend(t.s, 1, "uncertain"), "23505");
    await expectCode(insPros(t.s, a, randomUUID(), "sam@acme.example", "pending"), "23505", "outreach_prospects_email_unique");
    for (const [n, subj, d] of [[3, "Own subject", 2], [3, null, 0], [3, null, 31], [6, null, 2]] as [number, string | null, number][])
      await expectCode(t.s.exec(stepSql, [a, ids.camp, n, d, subj]), "23514");
    await expectCode(t.s.exec(campSql, [a, randomUUID(), "Short", 480, 500, "a".repeat(64), randomUUID(), T0]), "23514");
    await t.s.exec(stepSql, [a, ids.camp, 3, 2, null]);
  });
});
