// Inbound email storage rules (20261122110000_inbound_email.sql; inbound-email.md IE-2, IE-3, IE-31, IE-35).
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { denySql, expectCode, seedContact, useTwoTenantDb, withStagedDb, type DbRole } from "./helpers.js";

const T0 = "2026-11-22T16:00:00.000Z", T1 = "2026-11-22T16:05:00.000Z", MIG = "20261122110000_inbound_email.sql";
const t = useTwoTenantDb();
interface Address { id: string; handle: string; status: string }
const addrOf = (tid: string) =>
  t.s.one<Address>("SELECT id, handle, status FROM inbound_email_addresses WHERE tenant_id=$1 AND status='active'", [tid]);
const ins = (r: DbRole, tid: string, addrId: string, cols = "", vals = "", eid = randomUUID()) => {
  const id = randomUUID();
  return r.exec(`INSERT INTO inbound_emails (tenant_id,id,address_id,provider,provider_email_id,from_address,received_at,`
    + `sender_key,created_at${cols}) VALUES ($1,$2,$3,'resend',$4,'mira@example.com',$5,$6,$5${vals})`,
  [tid, id, addrId, eid, T0, randomUUID()]).then(() => id);
};
const rcv = (r: DbRole, tid: string, addrId: string, eid = randomUUID()) => ins(r, tid, addrId, ",reply_ref,subject", ",NULL,'Hello'", eid);
const SETTLE = "status='ready', kind='message', body_state='full', body_text='Hi', from_name='Mira',"
  + ` auth='pass', match='none', review='unmatched', settled_at='${T1}'`;
const settleWith = (x: string) =>
  [...SETTLE.split(",").map((p) => p.trim()).filter((p) => !p.startsWith(`${x.split("=")[0]!.trim()}=`)), x].join(", ");
const ERASE = "body_text=NULL, from_name=NULL, subject=NULL, attachments=NULL, in_reply_to=NULL,"
  + ` "references"=NULL, body_state='erased', erased_at='${T1}'`;

describe("inbound email (IE-2, IE-3, IE-31, IE-35)", () => {
  let address: Address;
  beforeAll(async () => { address = await addrOf(t.a.id); });
  const fresh = () => rcv(t.a, t.a.id, address.id);
  const asR = (set: string, id: string) => t.a.count(`UPDATE inbound_emails SET ${set} WHERE id=$1`, [id]);
  const asS = (set: string, id: string) => t.s.count(`UPDATE inbound_emails SET ${set} WHERE id=$1`, [id]);
  const asO = async (sql: string, id: string) => (await t.db.pool.query(sql, [id])).rowCount ?? 0;
  const g = (fn: (s: string, i: string) => Promise<number>, set: string, id: string) =>
    expectCode(fn(set, id), "23514", "inbound_emails_guard", set);

  it("seeds unique base32 handles, validates statuses, denies runtime writes, and routes active/retiring only", async () => {
    const b = await addrOf(t.b.id);
    for (const x of [address, b]) expect(x.handle).toMatch(/^[a-z2-7]{16}$/);
    expect(address.handle).not.toBe(b.handle);
    expect((await t.s.one<{ n: number }>(
      "SELECT count(*)::int AS n FROM inbound_email_addresses WHERE tenant_id=ANY($1)", [[t.a.id, t.b.id]])).n).toBe(2);
    const hs = (await t.s.rows<{ h: string }>("SELECT inbound_email_new_handle() AS h FROM generate_series(1, 400)")).map((r) => r.h);
    expect(new Set(hs).size).toBe(400);
    for (let i = 0; i < 16; i += 1) expect(new Set(hs.map((h) => h[i])).size, `pos ${i}`).toBeGreaterThan(16);
    for (const [st, code, c, h] of [["active", "23505", "inbound_email_addresses_one_active"],
      ["retiring", "23514", "inbound_email_addresses_retiring"], ["disabled", "23514", "inbound_email_addresses_disabled"],
      ["active", "23514", "inbound_email_addresses_handle", "'NOT-A-HANDLE'"]] as const)
      await expectCode(t.s.exec(`INSERT INTO inbound_email_addresses (tenant_id,id,handle,status,created_at)`
        + ` VALUES ($1,$2,${h ?? "inbound_email_new_handle()"},$3,$4)`, [t.a.id, randomUUID(), st, T0]), code, c);
    expect([await t.a.rows("SELECT handle FROM inbound_email_addresses"),
      await t.b.count("SELECT handle FROM inbound_email_addresses WHERE tenant_id=$1", [t.a.id])])
      .toEqual([[{ handle: address.handle }], 0]);
    await denySql(t.a, "42501", [
      "UPDATE inbound_email_addresses SET status='disabled', disabled_at=now()", "DELETE FROM inbound_email_addresses",
      ["INSERT INTO inbound_email_addresses (tenant_id,id,handle,status,created_at,retire_after)"
        + " VALUES ($1,$2,'aaaaaaaaaaaaaaaa','retiring',$3,$3)", [t.a.id, randomUUID(), T0]],
    ]);
    const mk = (st: string, col: string) => t.s.one<{ id: string; handle: string }>(
      `INSERT INTO inbound_email_addresses (tenant_id,id,handle,status,created_at,${col})`
      + " VALUES ($1,$2,inbound_email_new_handle(),$3,$4,$4) RETURNING id, handle", [t.b.id, randomUUID(), st, T0]);
    const [ret, dis] = [await mk("retiring", "retire_after"), await mk("disabled", "disabled_at")];
    const rt = (h: string) => t.db.db.withoutTenant(async (tx) => (await tx.query("SELECT * FROM inbound_email_route($1)", [h])).rows);
    expect([await rt(b.handle), await rt(ret.handle), await rt(dis.handle), await rt("aaaaaaaaaaaaaaaa")])
      .toEqual([[{ tenant_id: t.b.id, address_id: b.id }], [{ tenant_id: t.b.id, address_id: ret.id }], [], []]);
    expect(await t.a.rows("SELECT * FROM inbound_email_route($1)", [b.handle])).toEqual([{ tenant_id: t.b.id, address_id: b.id }]);
    await expectCode(t.db.db.withoutTenant(async (tx) => {
      await tx.query("SELECT set_config('request.jwt.claims','{\"sub\":\"x\"}',true)");
      return tx.query("SELECT * FROM inbound_email_route($1)", [b.handle]);
    }), "42501");
    await expectCode(t.s.exec("SELECT * FROM inbound_email_route($1)", [b.handle]), "42501");
    expect(await t.db.db.withoutTenant(async (tx) => (await tx.query("SELECT 1 FROM inbound_email_addresses")).rowCount)).toBe(0);
  });

  it("enforces runtime receive-only/no-lease, content guard, link/reject/erasure, IE-12 shapes, and link audit", async () => {
    const id = await fresh();
    expect(await t.a.one("SELECT status, kind, body_state, review, contact_id FROM inbound_emails WHERE id=$1", [id]))
      .toEqual({ status: "received", kind: "unclassified", body_state: "none", review: null, contact_id: null });
    await denySql(t.a, "42501", ["SELECT lease_token FROM inbound_emails", "SELECT * FROM inbound_emails",
      "UPDATE inbound_emails SET lease_token=gen_random_uuid(), lease_expires_at=now()", "DELETE FROM inbound_emails"]);
    await expectCode(ins(t.a, t.a.id, address.id, ",status", ",'ready'"), "42501");
    expect([await t.b.count("SELECT id FROM inbound_emails WHERE tenant_id=$1 OR id=$2", [t.a.id, id]),
      await t.b.count(`UPDATE inbound_emails SET ${SETTLE} WHERE id=$1`, [id]),
      await t.b.count("UPDATE inbound_emails SET review='rejected' WHERE tenant_id=$1", [t.a.id])]).toEqual([0, 0, 0]);
    await expectCode(rcv(t.b, t.a.id, address.id), "42501"); await expectCode(rcv(t.b, t.b.id, address.id), "23503");
    const eid = randomUUID(); await rcv(t.a, t.a.id, address.id, eid);
    await expectCode(rcv(t.a, t.a.id, address.id, eid), "23505", "inbound_emails_provider_unique");
    const oUpd = (s: string, i: string) => asO(`UPDATE inbound_emails SET ${s} WHERE id=$1`, i);
    for (const s of ["from_address='other@example.com'", "received_at=now()", "sender_key=gen_random_uuid()",
      "provider_email_id='other'", "reply_ref='aaaaaaaaaaaaaaaa'"]) await g(oUpd, s, id);
    for (const [who, fn] of [["runtime", asR], ["owner", oUpd]] as const) {
      const e = await fresh(); await g(fn, "subject='Changed'", e); expect(await fn(SETTLE, e), who).toBe(1);
      for (const s of ["body_text='Again'", "status='received', settled_at=NULL", "kind='spam'", "status='dropped', drop_reason='loop'"])
        await g(fn, s, e);
    }
    await denySql(t.s, "42501", [SETTLE, "status='ready', settled_at=now()", "review='rejected'", "kind='spam'"]
      .map((s) => [`UPDATE inbound_emails SET ${s} WHERE id=$1`, [id]] as const));
    await expectCode(rcv(t.s, t.a.id, address.id), "42501");
    expect(await asS("lease_token=gen_random_uuid(), lease_expires_at=now(), attempts=1", id)).toBe(1);
    expect(await asR(SETTLE, id)).toBe(1); await g(asS, "attempts=2", id);

    const linkSql = "UPDATE inbound_emails SET review='linked', contact_id=$2, linked_by=gen_random_uuid(), linked_at=now() WHERE id=$1";
    const cid = await seedContact(t.s, t.a.id, "Mira", "mira@example.com", T0);
    const link = `review='linked', contact_id='${cid}', linked_by=gen_random_uuid(), linked_at=now()`, e2 = await fresh();
    await g(asR, link, e2); expect(await asR(SETTLE, e2)).toBe(1);
    for (const s of [`review='linked', contact_id='${cid}'`, "review='rejected', linked_by=gen_random_uuid(), linked_at=now()"])
      await g(asR, s, e2);
    expect(await t.b.count(linkSql, [e2, cid])).toBe(0);
    expect(await asR(link, e2)).toBe(1); await g(asR, "review='rejected', contact_id=NULL", e2);
    const e3 = await fresh(); expect(await asR(SETTLE, e3)).toBe(1); expect(await asR("review='rejected'", e3)).toBe(1);
    await g(asR, "review='unmatched'", e3);
    const own = await rcv(t.b, t.b.id, (await addrOf(t.b.id)).id); await t.b.exec(`UPDATE inbound_emails SET ${SETTLE} WHERE id=$1`, [own]);
    await expectCode(t.b.exec(linkSql, [own, cid]), "23503");
    const rcvd = await fresh(); await g(asS, ERASE, rcvd);
    await expectCode(asR(ERASE, e2), "42501"); await expectCode(oUpd(ERASE, e2), "42501");
    await g(asS, `${ERASE}, attempts=1`, e2); expect(await asS(ERASE, e2)).toBe(1); await g(asS, `erased_at='${T0}'`, e2);
    await expectCode(asO("DELETE FROM inbound_emails WHERE id=$1", rcvd), "42501");
    await expectCode(t.db.pool.query("TRUNCATE inbound_emails CASCADE"), "42501");
    expect(await t.s.count("DELETE FROM inbound_emails WHERE id=$1", [rcvd])).toBe(1);

    for (const rv of ["linked", "rejected"]) await g(asR, settleWith(`review='${rv}'`), await fresh());
    const drop = await fresh();
    expect(await asR(`status='dropped', drop_reason='bounce', review='unmatched', settled_at='${T1}'`, drop)).toBe(1);
    await g(asR, "review='rejected'", drop);
    const s = async (x: string) => asR(settleWith(x), await fresh());
    for (const ok of ["\"references\"='{}'", "\"references\"=ARRAY['<a@x>','<b@x>']",
      "candidate_contact_ids=ARRAY(SELECT gen_random_uuid() FROM generate_series(1,10))"]) expect(await s(ok)).toBe(1);
    for (const [x, c] of [
      ["\"references\"=ARRAY(SELECT '<'||g||'@x>' FROM generate_series(1,21) g)", "inbound_emails_references"],
      ["from_name=''", "inbound_emails_from_name"], ["from_name=E'Mi\tra'", "inbound_emails_from_name"],
      ["\"references\"='{{\"<a@x>\"},{\"<b@x>\"}}'", "inbound_emails_references"],
      ["\"references\"=ARRAY['']", "inbound_emails_references"],
      ["subject=''", "inbound_emails_subject"], ["subject=E'Hel\u0085lo'", "inbound_emails_subject"],
      ["subject=E'Hel\u0007lo'", "inbound_emails_subject"],
      ["candidate_contact_ids=ARRAY(SELECT gen_random_uuid() FROM generate_series(1,11))", "inbound_emails_candidates"],
      ["duplicate_of=id", "inbound_emails_duplicate_self"],
    ] as const) await expectCode(s(x), "23514", c, x);
    const ownerRole = { id: "", run: (w: Parameters<DbRole["run"]>[0]) => w(t.db.pool as never),
      exec: (sql: string, p?: unknown[]) => t.db.pool.query(sql, p) } as DbRole;
    for (const [cols, vals] of [[",linked_by", ",gen_random_uuid()"], [",linked_by,linked_at", ",gen_random_uuid(),now()"],
      [",linked_at", ",now()"]] as const)
      await expectCode(ins(ownerRole, t.a.id, address.id, cols, vals), "23514", "inbound_emails_link_audit");
  });
});

it("backfills an address for every tenant a database already holds, as the non-superuser migrator", async () => {
  const handles = await withStagedDb((n) => n < MIG, async ({ s, dir, copy, migrateAs }) => {
    const tids = [randomUUID(), randomUUID()];
    await s.exec("INSERT INTO tenants (tenant_id,name) VALUES ($1,'One'),($2,'Two')", tids);
    await copy((n) => n >= MIG); await migrateAs(dir);
    return s.rows("SELECT a.tenant_id, a.handle, a.status, (SELECT relforcerowsecurity FROM pg_class"
      + " WHERE oid='public.inbound_email_addresses'::regclass) AS force FROM inbound_email_addresses a"
      + " WHERE a.tenant_id=ANY($1) ORDER BY a.tenant_id", [tids]);
  }, { nonSuperuserMigrator: true });
  expect(handles).toHaveLength(2);
  for (const r of handles) expect(r).toMatchObject({ handle: expect.stringMatching(/^[a-z2-7]{16}$/), status: "active", force: true });
}, 180_000);
