// Tester code storage and redemption (20261224150000_tester_codes.sql; plans.md PL-29). Synthetic data.
import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { denySql, expectCode, seedMember, seedTenant, useTwoTenantDb, withTx } from "./helpers.js";

const NOW = "2026-10-25T12:00:00.000Z", LATER = "2026-11-24T12:00:00.000Z", HOUR = 3_600_000;
const t = useTwoTenantDb();
const hashOf = (code: string) => createHash("sha256").update(code).digest("hex");
const at = (ms: number, from = NOW) => new Date(Date.parse(from) + ms).toISOString();
const COLS = "id,code_hash,bound_email,batch,expires_at,approved_by,created_by,created_at";
const newCode = async (email: string, o: { expires?: string } = {}) => {
  const id = randomUUID(), hash = hashOf(id);
  await t.s.exec(`INSERT INTO tester_codes (${COLS}) VALUES ($1,$2,$3,'friends-1',$4,'Dana','Dana',$5)`,
    [id, hash, email, o.expires ?? LATER, "2026-10-20T12:00:00.000Z"]);
  return { id, hash };
};
/** A company that signed itself up: Free, with one signed-in owner. */
const signUp = async (email = `${randomUUID()}@example.test`, free = true) => {
  const tid = await seedTenant(t.s), user = randomUUID();
  const member = await seedMember(t.s, tid, randomUUID(), "owner", NOW, user);
  await t.s.exec("UPDATE tenant_members SET email=$2 WHERE id=$1", [member, email]);
  await t.s.exec("INSERT INTO tenant_plans (tenant_id,free_tier,created_at,updated_at) VALUES ($1,$2,$3,$3)", [tid, free, NOW]);
  return { tid, user, email, member };
};
const SQL = "SELECT outcome, code_id, granted_until FROM redeem_tester_code($1,$2,$3,$4)";
type Redeemed = { outcome: string; code_id: string | null; granted_until: Date | null };
const redeem = async (c: { tid: string; user: string }, hash: string, now = NOW, ctx = c.tid) =>
  t.db.db.tenant(ctx, async (tx) => (await tx.query<Redeemed>(SQL, [c.tid, c.user, hash, now])).rows[0]!);
const codeRow = (id: string) => t.s.one("SELECT * FROM tester_codes WHERE id=$1", [id]);
const planRow = (tid: string) => t.s.one("SELECT * FROM tenant_plans WHERE tenant_id=$1", [tid]);
const refused = (outcome: string) => ({ outcome, code_id: null, granted_until: null });

describe("tester codes (PL-29)", () => {
  it("keeps the table from the runtime role, and lets the service role neither redeem nor delete", async () => {
    const { id } = await newCode("reader@example.test");
    await denySql(t.a, "42501", ["SELECT 1 FROM tester_codes", "SELECT code_hash FROM tester_codes",
      `INSERT INTO tester_codes (${COLS}) VALUES (gen_random_uuid(),repeat('a',64),'x@example.test','b',now()+interval '1 day','x','x',now())`,
      "UPDATE tester_codes SET bound_email='x@example.test'", "DELETE FROM tester_codes",
      "UPDATE tenant_plans SET tester_code_id=NULL", "UPDATE tenant_plans SET granted_plan='solo'"]);
    await denySql(t.s, "42501", [["UPDATE tester_codes SET redeemed_at=now() WHERE id=$1", [id]],
      ["UPDATE tester_codes SET redeemed_by_tenant=$2 WHERE id=$1", [id, t.a.id]],
      ["UPDATE tester_codes SET expires_at=now() WHERE id=$1", [id]], ["DELETE FROM tester_codes WHERE id=$1", [id]],
      [SQL, [t.a.id, randomUUID(), hashOf("x"), NOW]]]);
    const priv = "SELECT has_table_privilege('authenticated','tester_codes','SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES') AS table,"
      + " has_any_column_privilege('authenticated','tester_codes','SELECT, INSERT, UPDATE, REFERENCES') AS col";
    expect(await t.s.one(priv)).toEqual({ table: false, col: false });
  });

  it("grants Solo for exactly 14 times 24 hours, uses the code, erases the email, and does it once for a tenant", async () => {
    const c = await signUp(), code = await newCode(c.email), until = new Date(Date.parse(NOW) + 336 * HOUR);
    // The end crosses a clock change (US, 2026-11-01): the session's time zone must not move it.
    const got = await t.db.db.tenant(c.tid, async (tx) => {
      await tx.query("SET LOCAL TIME ZONE 'America/New_York'");
      return (await tx.query<Redeemed>(SQL, [c.tid, c.user, code.hash, NOW])).rows[0]!;
    });
    expect(got).toEqual({ outcome: "granted", code_id: code.id, granted_until: until });
    expect(await planRow(c.tid)).toMatchObject({ granted_plan: "solo", granted_until: until, granted_by: "friends-1",
      grant_note: `tester code ${code.id}`, granted_at: new Date(NOW), tester_code_id: code.id, plan: null, status: "none",
      trial_used: false, free_tier: true });
    expect(await codeRow(code.id)).toMatchObject({ bound_email: null, redeemed_by_tenant: c.tid, redeemed_at: new Date(NOW), revoked_at: null });
    expect(await redeem(c, code.hash)).toEqual(refused("already_redeemed"));
    // A second code for the same person: not during the grant, and not after it.
    const second = await newCode(c.email);
    for (const now of [NOW, at(400 * HOUR)]) expect(await redeem(c, second.hash, now)).toEqual(refused("already_redeemed"));
    expect(await codeRow(second.id)).toMatchObject({ bound_email: c.email, redeemed_at: null });
  });

  it("gives an unknown, expired, revoked, used and foreign code one answer, and leaves each as it was", async () => {
    const [mine, other] = [await signUp(), await signUp()];
    const user = await signUp(), used = await newCode(user.email);
    expect((await redeem(user, used.hash)).outcome).toBe("granted");
    const foreign = await newCode(other.email), revoked = await newCode(mine.email);
    await t.s.exec("UPDATE tester_codes SET revoked_at=$2, revoked_by='Dana', bound_email=NULL WHERE id=$1", [revoked.id, NOW]);
    const expired = await newCode(mine.email, { expires: NOW });
    const ids = [foreign.id, used.id, revoked.id, expired.id];
    const before = await Promise.all(ids.map(codeRow)), plan = await planRow(mine.tid);
    for (const hash of [hashOf("nobody"), "", foreign.hash, used.hash, revoked.hash, expired.hash])
      expect(await redeem(mine, hash)).toEqual(refused("invalid"));
    expect([await Promise.all(ids.map(codeRow)), await planRow(mine.tid)]).toEqual([before, plan]);
    expect((await redeem(mine, expired.hash, at(-1))).outcome).toBe("granted");
    expect((await redeem(other, foreign.hash)).outcome).toBe("granted");
  });

  it("refuses every tenant that is not Free or has a Checkout open, whatever the code, and leaves the code unused", async () => {
    const c = await signUp(), code = await newCode(c.email);
    const set = (sql: string, p: unknown[] = []) => t.s.exec(`UPDATE tenant_plans SET ${sql} WHERE tenant_id=$1`, [c.tid, ...p]);
    const CLEAR = "free_tier=true, plan=NULL, plan_interval=NULL, status='none', read_only_after=NULL, granted_plan=NULL,"
      + " granted_until=NULL, grant_note=NULL, granted_at=NULL, granted_by=NULL";
    const grant = (until: string | null) => [`granted_plan='pro', granted_until=$2, grant_note='n', granted_at='${NOW}', granted_by='Dana'`, [until]] as const;
    const plan = (status: string, end: string | null = null) => [`plan='solo', plan_interval='month', status='${status}', read_only_after=$2`, [end]] as const;
    for (const [sql, p] of [["free_tier=false", []], grant(null), grant(at(1)), plan("trialing"), plan("active"), plan("past_due"),
      plan("past_due", at(1)), plan("active", at(1))] as const) {
      await set(CLEAR); await set(sql, [...p]);
      for (const hash of [code.hash, hashOf("nobody")]) expect(await redeem(c, hash), sql).toEqual(refused("not_free"));
    }
    const comped = await seedTenant(t.s), user = randomUUID(); // no plan record at all
    await seedMember(t.s, comped, randomUUID(), "owner", NOW, user);
    expect(await redeem({ tid: comped, user }, code.hash)).toEqual(refused("not_free"));
    await set(CLEAR);
    const checkout = (createdAt: string) => t.s.exec("INSERT INTO plan_checkouts (tenant_id,id,plan,plan_interval,created_by,created_at,updated_at)"
      + " VALUES ($1,$2,'solo','month',$2,$3,$3)", [c.tid, randomUUID(), createdAt]);
    await checkout(at(1 - HOUR));
    for (const hash of [code.hash, hashOf("nobody")]) expect(await redeem(c, hash)).toEqual(refused("checkout_open"));
    expect(await codeRow(code.id)).toMatchObject({ bound_email: c.email, redeemed_at: null, redeemed_by_tenant: null });
    // Free again at the instant a Checkout, a grant or a failed plan's grace ends.
    for (const [sql, p] of [grant(at(1)), plan("past_due", at(1)), plan("canceled")] as const) {
      await set(CLEAR); await set(sql, [...p]);
      const got = await t.db.db.tenant(c.tid, async (tx) => {
        const row = (await tx.query<Redeemed>(SQL, [c.tid, c.user, code.hash, at(1)])).rows[0]!;
        throw Object.assign(new Error("undo"), { row });
      }).catch((e: unknown) => (e as { row?: Redeemed }).row ?? Promise.reject(e));
      expect(got.outcome, sql).toBe("granted");
    }
  });

  it("answers only a signed-in owner, for the tenant in context, from the API's own login", async () => {
    const c = await signUp(), code = await newCode(c.email);
    const staff = randomUUID(); await seedMember(t.s, c.tid, randomUUID(), "staff", NOW, staff);
    const invited = await seedMember(t.s, c.tid);
    for (const user of [staff, invited, randomUUID(), null]) await expectCode(redeem({ ...c, user: user as string }, code.hash), "42501");
    await expectCode(redeem(c, code.hash, NOW, t.a.id), "42501");
    await expectCode(t.db.db.withoutTenant((tx) => tx.query(SQL, [c.tid, c.user, code.hash, NOW])), "42501");
    for (const claim of ["request.jwt.claims", "request.jwt.claim.sub"]) await expectCode(t.db.db.tenant(c.tid, async (tx) => {
      await tx.query("SELECT set_config($1,$2,true)", [claim, `{"sub":"${c.user}"}`]);
      return tx.query(SQL, [c.tid, c.user, code.hash, NOW]);
    }), "42501");
    // An administrator's login that takes the runtime role is not the API either.
    await expectCode(withTx(t.db.pool, (tx) => tx.query(SQL, [c.tid, c.user, code.hash, NOW]), { rollback: true, tenantId: c.tid,
      setup: "SET LOCAL ROLE authenticated" }), "42501");
    for (const now of [null, "infinity"]) await expectCode(redeem(c, code.hash, now as string), "22023");
    expect(await codeRow(code.id)).toMatchObject({ redeemed_at: null, bound_email: c.email });
    // The email that counts is the one on the owner's own row, spelled exactly.
    await t.s.exec("UPDATE tenant_members SET email=$2 WHERE id=$1", [c.member, `x${c.email}`]);
    expect((await redeem(c, code.hash)).outcome).toBe("invalid");
  });

  it("lets one of two companies of the same person win when both use the code at once", async () => {
    const email = `${randomUUID()}@example.test`, [x, y] = [await signUp(email), await signUp(email)], code = await newCode(email);
    let locked!: () => void, release!: () => void;
    const ready = new Promise<void>((r) => { locked = r; }), go = new Promise<void>((r) => { release = r; });
    const first = t.db.db.tenant(x.tid, async (tx) => {
      const row = (await tx.query<Redeemed>(SQL, [x.tid, x.user, code.hash, NOW])).rows[0]!;
      locked(); await go; return row;
    });
    await ready;
    let settled = false;
    const second = redeem(y, code.hash).finally(() => { settled = true; });
    await new Promise((r) => setTimeout(r, 150));
    expect(settled).toBe(false);
    release();
    expect([(await first).outcome, (await second).outcome]).toEqual(["granted", "invalid"]);
    expect([(await planRow(x.tid)).granted_plan, (await planRow(y.tid)).granted_plan, (await codeRow(code.id)).redeemed_by_tenant])
      .toEqual(["solo", null, x.tid]);
  });

  it("holds one open code for an address, one grant for a code, and a used or revoked code for good", async () => {
    const c = await signUp(), code = await newCode(c.email);
    await expectCode(newCode(c.email), "23505", "tester_codes_one_open");
    await expectCode(newCode("Mixed@example.test"), "23514", "tester_codes_email");
    await redeem(c, code.hash);
    const other = await signUp(), left = await newCode(other.email);
    const asOwner = (sql: string, p: unknown[]) => withTx(t.db.pool, (tx) => tx.query(sql, p), { rollback: true });
    for (const [set, name] of [["redeemed_at=NULL, redeemed_by_tenant=NULL", "guard"], [`redeemed_by_tenant='${other.tid}'`, "guard"],
      ["bound_email='back@example.test'", "guard"], ["code_hash=repeat('b',64)", "guard"], ["expires_at=now()+interval '1 year'", "guard"],
      ["revoked_at=now(), revoked_by='Dana'", "one_end"]] as const)
      await expectCode(asOwner(`UPDATE tester_codes SET ${set} WHERE id=$1`, [code.id]), "23514", `tester_codes_${name}`, set);
    for (const [set, name] of [["bound_email='other@example.test'", "guard"], ["redeemed_at=now()", "email_erased"], ["revoked_at=now(), bound_email=NULL", "revoked"],
      [`redeemed_by_tenant='${other.tid}'`, "redeemed"], ["revoked_at=now(), revoked_by='Dana'", "email_erased"]] as const)
      await expectCode(asOwner(`UPDATE tester_codes SET ${set} WHERE id=$1`, [left.id]), "23514", `tester_codes_${name}`, set);
    // The indexes hold even against a writer that goes past the function.
    await expectCode(asOwner(`INSERT INTO tester_codes (${COLS}) SELECT gen_random_uuid(),code_hash,NULL,batch,expires_at,approved_by,created_by,created_at
      FROM tester_codes WHERE id=$1`, [code.id]), "23505", "tester_codes_hash_once");
    await expectCode(asOwner("UPDATE tester_codes SET redeemed_at=now(), redeemed_by_tenant=$2, bound_email=NULL WHERE id=$1", [left.id, c.tid]),
      "23505", "tester_codes_tenant_once");
    await expectCode(asOwner(`UPDATE tenant_plans p SET granted_plan=s.granted_plan, granted_until=s.granted_until, grant_note=s.grant_note,
      granted_at=s.granted_at, granted_by=s.granted_by, tester_code_id=s.tester_code_id FROM tenant_plans s WHERE p.tenant_id=$1 AND s.tenant_id=$2`,
    [other.tid, c.tid]), "23505", "tenant_plans_tester_code");
    await expectCode(asOwner("DELETE FROM tester_codes WHERE id=$1", [code.id]), "23514", "tester_codes_guard");
    await expectCode(asOwner("UPDATE tenant_plans SET tester_code_id=$2 WHERE tenant_id=$1", [other.tid, left.id]),
      "23514", "tenant_plans_tester_grant");
    await t.s.exec("UPDATE tester_codes SET revoked_at=now(), revoked_by='Dana', bound_email=NULL WHERE id=$1", [left.id]);
    await expectCode(t.s.exec("UPDATE tester_codes SET revoked_at=NULL, revoked_by=NULL WHERE id=$1", [left.id]), "23514", "tester_codes_guard");
  });
});
