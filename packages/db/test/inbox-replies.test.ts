// M3c storage rules (docs/requirements/inbox-home.md I-4, I-9, H-2).
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { denySql, expectCode, seedContact, seedPipeline, useTwoTenantDb, type Runner } from "./helpers.js";

const T0 = "2026-10-20T09:00:00.000Z", T1 = "2026-10-20T10:00:00.000Z", T2 = "2026-10-20T11:00:00.000Z";
const t = useTwoTenantDb();
let tid: string, cid: string, otherCid: string;
const author = randomUUID(), approver = randomUUID();
type Status = "draft" | "approved" | "sent" | "failed" | "discarded";
const reply = async (st: Status) => {
  const id = randomUUID(), app = ["approved", "sent", "failed"].includes(st);
  await t.s.exec("INSERT INTO inbox_replies (tenant_id,id,contact_id,subject,body,status,drafted_by,created_at,"
    + "approved_by,approved_at,discarded_by,discarded_at,settled_at) VALUES ($1,$2,$3,'Your booking','Original words',$4,$5,$6,"
    + "$7,$8,$9,$10,$11)", [tid, id, cid, st, author, T0, app ? approver : null, app ? T1 : null,
    st === "discarded" ? approver : null, st === "discarded" ? T1 : null, st === "sent" || st === "failed" ? T2 : null]);
  return id;
};
const writers = (): [string, Runner][] => [["service", t.s.run], ["admin", (w) => t.admin(w)]];
const upd = (run: Runner, set: string, id: string, extra: unknown[] = []) =>
  run((tx) => tx.query(`UPDATE inbox_replies SET ${set} WHERE tenant_id=$1 AND id=$2`, [tid, id, ...extra]));
const g = (n: string, p: Promise<unknown>) => expectCode(p, "23514", "inbox_replies_guard", n);
const row = (id: string) => t.s.one("SELECT status, subject, body, contact_id, drafted_by, created_at, approved_by, approved_at,"
  + " discarded_at, settled_at FROM inbox_replies WHERE tenant_id=$1 AND id=$2", [tid, id]);
beforeAll(async () => {
  tid = t.a.id; cid = await seedContact(t.s, tid, "Halden & Rowe", "office@halden-rowe.example.com", T0);
  otherCid = await seedContact(t.s, tid, "Other Customer", "other@example.com", T0);
});

describe("inbox_replies_guard (I-4) and crm_deals_won_at (H-2)", () => {
  it("protects immutable cols, status machine, step/approval records, runtime grants, and checks", async () => {
    const q = (run: Runner, sql: string, id: string, p: unknown[]) => run((tx) => tx.query(sql, [tid, id, ...p]));
    const imm: [string, unknown][] = [["body=$3", "Different words"], ["subject=$3", "Different subject"],
      ["contact_id=$3", otherCid], ["drafted_by=$3", randomUUID()], ["created_at=$3", "2026-10-21T00:00:00.000Z"], ["id=$3", randomUUID()]];
    const typed = "tenant_id=$1 AND id=$2 AND $3::uuid IS NOT NULL AND $4::timestamptz IS NOT NULL", ts = "2026-10-22T00:00:00.000Z";
    const tSql = "tenant_id=$1 AND id=$2 AND $3::timestamptz IS NOT NULL";
    const step: Record<Status, string> = {
      approved: "status='approved', approved_by=$3, approved_at=$4", discarded: "status='discarded', discarded_by=$3, discarded_at=$4",
      sent: "status='sent', settled_at=$4", failed: "status='failed', settled_at=$4",
      draft: "status='draft', approved_by=NULL, approved_at=NULL, discarded_by=NULL, discarded_at=NULL, settled_at=NULL",
    };
    const badSteps: [Status, Status][] = [["draft", "sent"], ["draft", "failed"], ["approved", "draft"], ["approved", "discarded"],
      ["discarded", "approved"], ["discarded", "draft"], ["discarded", "sent"], ["sent", "approved"], ["sent", "failed"],
      ["sent", "draft"], ["failed", "sent"], ["failed", "approved"]];
    const badAud: [Status, string][] = [["approved", "approved_at=$3"], ["approved", "approved_by=gen_random_uuid()"],
      ["sent", "settled_at=$3"], ["failed", "settled_at=$3"], ["sent", "approved_at=$3"], ["discarded", "discarded_at=$3"],
      ["discarded", "discarded_by=gen_random_uuid()"], ["approved", "status='approved', approved_at=$3"]];
    for (const [w, run] of writers()) {
      for (const st of ["draft", "approved", "sent"] as const) {
        const id = await reply(st), bef = await row(id);
        for (const [set, val] of imm) await g(`${w} ${st} ${set}`, upd(run, set, id, [val]));
        expect(await row(id)).toEqual(bef);
      }
      for (const [f, to] of badSteps) {
        const id = await reply(f);
        await g(`${w} ${f}->${to}`, q(run, `UPDATE inbox_replies SET ${step[to]} WHERE ${typed}`, id, [approver, T2]));
        expect((await row(id)).status).toBe(f);
      }
      for (const [st, set] of badAud) {
        const id = await reply(st), bef = await row(id);
        await g(`${w} ${st} ${set}`, q(run, `UPDATE inbox_replies SET ${set} WHERE ${tSql}`, id, [ts]));
        expect(await row(id)).toEqual(bef);
      }
      for (const out of ["sent", "failed"] as const)
        for (const set of ["approved_by=gen_random_uuid()", "approved_at=$3", "approved_by=gen_random_uuid(), approved_at=$3"]) {
          const id = await reply("approved"), bef = await row(id);
          await g(`${w} ${out} ${set}`, q(run, `UPDATE inbox_replies SET status='${out}', settled_at=$3, ${set} WHERE ${tSql}`, id, [ts]));
          expect(await row(id)).toEqual(bef);
        }
    }
    for (const [f, to] of [["draft", "approved"], ["draft", "discarded"], ["approved", "sent"], ["approved", "failed"]] as const) {
      const id = await reply(f); await t.s.exec(`UPDATE inbox_replies SET ${step[to]} WHERE ${typed}`, [tid, id, approver, T2]);
      expect((await row(id)).status).toBe(to);
    }
    const id = await reply("approved"); await upd(t.s.run, "status=status", id);
    expect(await t.s.count("DELETE FROM inbox_replies WHERE tenant_id=$1 AND id=$2", [tid, id])).toBe(1);
    const settled = await reply("approved"); await upd(t.s.run, "status='sent', settled_at=$3", settled, [T2]);
    expect(await row(settled)).toMatchObject({ status: "sent", approved_by: approver, approved_at: new Date(T1) });

    const insR = (r: typeof t.a, cols: string, vals: unknown[], id = randomUUID()) =>
      r.exec(`INSERT INTO inbox_replies (tenant_id,id,contact_id,subject,body,drafted_by,created_at${cols})`
        + ` VALUES ($1,$2,$3,$4,'B',$5,$6${vals.map((_, i) => `,$${i + 7}`).join("")})`, [tid, id, cid, "S", author, T0, ...vals]);
    for (const [cols, vals] of [[",status,approved_by,approved_at", ["approved", approver, T1]],
      [",status,approved_by,approved_at,settled_at", ["sent", approver, T1, T2]],
      [",status,discarded_by,discarded_at", ["discarded", approver, T1]], [",status", ["draft"]]] as [string, unknown[]][])
      await expectCode(insR(t.a, cols, vals), "42501");
    const dId = randomUUID(); await insR(t.a, ",channel", ["email"], dId);
    expect(await row(dId)).toMatchObject({ status: "draft", approved_at: null, settled_at: null });
    const app = await reply("approved");
    await g("rt draft", upd(t.a.run, "status='draft', approved_by=NULL, approved_at=NULL", app));
    await g("rt approved_at", upd(t.a.run, "approved_at=$3", app, [T2]));
    await denySql(t.a, "42501", [
      ...["body='x'", "subject='x'", "settled_at=now()", "contact_id=contact_id", "created_at=created_at"]
        .map((s) => [`UPDATE inbox_replies SET ${s} WHERE tenant_id=$1 AND id=$2`, [tid, app]] as const),
      ["DELETE FROM inbox_replies WHERE tenant_id=$1 AND id=$2", [tid, app]],
    ]);
    expect([(await row(app)).status, await t.b.count("SELECT 1 FROM inbox_replies WHERE tenant_id=$1", [tid])]).toEqual(["approved", 0]);
    const ins = (st: Status, subj = "S", set: string | null = null) => t.s.exec(
      "INSERT INTO inbox_replies (tenant_id,id,contact_id,subject,body,status,drafted_by,created_at,settled_at)"
      + " VALUES ($1,$2,$3,$4,'B',$5,$6,$7,$8)", [tid, randomUUID(), cid, subj, st, author, T0, set]);
    for (const [args, c] of [[["approved"], "inbox_replies_approval_state"], [["discarded"], "inbox_replies_discard_state"],
      [["draft", "S", T1], "inbox_replies_settle_state"], [["draft", ""], "inbox_replies_subject_length"],
      [["draft", "s".repeat(201)], "inbox_replies_subject_length"]] as [Parameters<typeof ins>, string][])
      await expectCode(ins(...args), "23514", c);
  });

  it("stamps won_at on entering won, keeps across won stages, clears on leaving, and ignores forged won_at", async () => {
    const pid = await seedPipeline(t.s, tid, "Sales");
    const st = { open: randomUUID(), won: randomUUID(), paid: randomUUID(), lost: randomUUID() };
    await t.s.exec("INSERT INTO crm_stages (tenant_id,id,pipeline_id,name,position,outcome) VALUES ($1,$3,$2,'New',0,'open'),"
      + "($1,$4,$2,'Won',1,'won'),($1,$5,$2,'Paid',2,'won'),($1,$6,$2,'Lost',3,'lost')", [tid, pid, st.open, st.won, st.paid, st.lost]);
    const wonAt = async (id: string) => (await t.s.one<{ won_at: Date | null }>(
      "SELECT won_at FROM crm_deals WHERE tenant_id=$1 AND id=$2", [tid, id])).won_at?.toISOString() ?? null;
    const ins = async (r: typeof t.a, sg: keyof typeof st, at: string, sup?: string) => {
      const id = randomUUID();
      await r.exec(`INSERT INTO crm_deals (tenant_id,id,contact_id,pipeline_id,stage_id,title,revision,created_at,updated_at`
        + `${sup ? ",won_at" : ""}) VALUES ($1,$2,$3,$4,$5,'Commission',1,$6,$6${sup ? ",$7" : ""})`,
      sup ? [tid, id, cid, pid, st[sg], at, sup] : [tid, id, cid, pid, st[sg], at]); return id;
    };
    const mv = (r: typeof t.a, id: string, sg: keyof typeof st, at: string) =>
      r.exec("UPDATE crm_deals SET stage_id=$3, revision=revision+1, updated_at=$4 WHERE tenant_id=$1 AND id=$2", [tid, id, st[sg], at]);
    for (const r of [t.a, t.s]) {
      const id = await ins(r, "open", T0); expect(await wonAt(id)).toBeNull();
      for (const [sg, at, want] of [["won", T1, T1], ["paid", T2, T1], ["paid", "2026-10-20T12:00:00.000Z", T1],
        ["open", "2026-10-20T13:00:00.000Z", null], ["won", "2026-10-20T14:00:00.000Z", "2026-10-20T14:00:00.000Z"],
        ["lost", "2026-10-20T15:00:00.000Z", null]] as const) { await mv(r, id, sg, at); expect(await wonAt(id)).toBe(want); }
    }
    const id = await ins(t.s, "won", T1), fg = await ins(t.s, "open", T1, T0);
    expect([await wonAt(id), await wonAt(fg)]).toEqual([T1, null]);
    await t.a.exec("UPDATE crm_deals SET value_minor=500, currency='USD', lead_source='website' WHERE tenant_id=$1 AND id=$2", [tid, id]);
    expect(await wonAt(id)).toBe(T1);
    await expectCode(t.a.exec("UPDATE crm_deals SET won_at=$3 WHERE tenant_id=$1 AND id=$2", [tid, id, T2]), "42501");
    for (const x of [id, fg]) await t.s.exec("UPDATE crm_deals SET won_at=$3 WHERE tenant_id=$1 AND id=$2", [tid, x, T2]);
    expect([await wonAt(id), await wonAt(fg)]).toEqual([T1, null]);
    await expectCode(t.a.exec("UPDATE crm_deals SET currency=NULL WHERE tenant_id=$1 AND id=$2", [tid, id]),
      "23514", "crm_deals_value_currency");
  });
});
