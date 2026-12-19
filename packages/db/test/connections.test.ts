// Connections storage rules (docs/requirements/connections.md C-7, C-12, C-16, A1).
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { denySql, expectCode, insertConnSql, plantedLoginName, seedMember, useTwoTenantDb, withTx, type DbRole } from "./helpers.js";

const NOW = "2026-11-06T12:00:00.000Z";
const t = useTwoTenantDb();
const mA = randomUUID(), mB = randomUUID();
beforeAll(async () => { await seedMember(t.s, t.a.id, mA, "owner", NOW); await seedMember(t.s, t.b.id, mB, "owner", NOW); });
const acct = () => `ca_${randomUUID()}`;
const ATT_SQL = "INSERT INTO connection_attempts (tenant_id,id,connection_id,toolkit,composio_account_id,auth_config_id,"
  + "account_domain,external_account_id,created_by,browser_hash,status,expires_at,created_at,updated_at)"
  + " VALUES ($1,$2,$3,$4,$5,'ac_1',$6,$7,$8,$9,$10,$11,$11,$11)";
type AttOver = { [K in "status" | "toolkit" | "account" | "domain" | "external"]?: string | undefined } & { createdBy?: string | null };
const seedAtt = async (r: DbRole, m: string, o: AttOver & { connectionId?: string } = {}) => {
  const connectionId = o.connectionId ?? randomUUID(), account = o.account ?? acct();
  await t.s.exec(ATT_SQL, [r.id, randomUUID(), connectionId, o.toolkit ?? "shopify", account,
    o.domain ?? "shop.myshopify.com", o.external ?? "1", o.createdBy === undefined ? m : o.createdBy,
    "a".repeat(43), o.status ?? "verified", NOW]);
  return { connectionId, account };
};
const insC = (r: DbRole, id: string, m: string, o: { status?: string; toolkit?: string } = {}) =>
  r.exec(insertConnSql(false), [r.id, id, "composio", o.toolkit ?? "shopify", "1", "shop.myshopify.com", o.status ?? "active", m, NOW]);
const rtIns = async (r: DbRole, m: string, o: { status?: string; toolkit?: string } = {}) => {
  const { connectionId } = await seedAtt(r, m, { toolkit: o.toolkit }); await insC(r, connectionId, m, o); return connectionId;
};
const svcIns = (tid: string, m: string, a: string, kit = "shopify") =>
  t.s.exec(insertConnSql(true), [tid, randomUUID(), "composio", kit, a, "1", "shop.myshopify.com", "active", m, NOW]);
const upd = (r: DbRole, id: string, set: string, p: unknown[] = []) => r.exec(`UPDATE connections SET ${set} WHERE id=$1`, [id, ...p]);
const off = (id: string) => upd(t.s, id, "status='disconnected', account_label=NULL");
const attSt = async (tid: string, id: string) =>
  (await t.s.one<{ s: string }>("SELECT status AS s FROM connection_attempts WHERE tenant_id=$1 AND connection_id=$2", [tid, id])).s;

describe("connections (C-1, C-5, C-7, C-8, C-12, C-13, C-16, A1)", () => {
  it("enforces runtime insert/read/delete, worker-only tables, status moves, column locks, and uniqueness", async () => {
    const id = await rtIns(t.a, mA);
    expect([await t.a.rows("SELECT id FROM connections"), await t.b.count("SELECT id FROM connections")]).toEqual([[{ id }], 0]);
    await denySql(t.a, "42501", [
      ["DELETE FROM connections WHERE id=$1", [id]], "SELECT * FROM connection_attempts", "DELETE FROM connection_attempts",
      "SELECT * FROM connector_request_nonces", "DELETE FROM connector_request_nonces",
      [ATT_SQL, [t.a.id, randomUUID(), randomUUID(), "shopify", acct(), "s.myshopify.com", "1", mA, "a".repeat(43), "verified", NOW]],
    ]);
    await off(id);
    for (const status of ["reauthorize", "disconnecting", "disconnected"]) await expectCode(rtIns(t.a, mA, { status }), "42501");
    const { connectionId } = await seedAtt(t.a, mA);
    await expectCode(insC(t.a, connectionId, mB), "23514", "connections_verified_attempt");
    await expectCode(svcIns(t.a.id, mB, acct()), "23503");
    await expectCode(t.b.exec(insertConnSql(false),
      [t.a.id, connectionId, "composio", "shopify", "1", "s.myshopify.com", "active", mA, NOW]), "42501");

    const s1 = await rtIns(t.a, mA);
    for (const st of ["reauthorize", "disconnected"]) await expectCode(upd(t.a, s1, "status=$2", [st]), "42501");
    await upd(t.a, s1, "status='disconnecting', updated_at=$2", [NOW]);
    expect(await t.s.rows("SELECT status FROM connections WHERE id=$1", [s1])).toEqual([{ status: "disconnecting" }]);
    for (const st of ["active", "reauthorize", "disconnected"]) await expectCode(upd(t.a, s1, "status=$2", [st]), "42501");
    await off(s1);

    const l = await rtIns(t.a, mA);
    await denySql(t.a, "42501", ["account_label", "toolkit", "composio_account_id", "external_account_id", "reauthorize_reason",
      "last_checked_at", "last_error_code", "connected_by"].map((c) => [`UPDATE connections SET ${c}=${c} WHERE id=$1`, [l]] as const));
    await denySql(t.s, "42501", ["toolkit", "composio_account_id", "external_account_id", "account_domain"]
      .map((c) => [`UPDATE connections SET ${c}=${c} || 'x' WHERE id=$1`, [l]] as const));
    await expectCode(rtIns(t.a, mA), "23505", "connections_one_live_per_toolkit");
    const sh = acct(); await svcIns(t.b.id, mB, sh);
    await expectCode(svcIns(t.a.id, mA, sh, "other"), "23505", "connections_composio_account");
    await upd(t.a, l, "status='disconnecting'"); await expectCode(rtIns(t.a, mA), "23505"); await off(l);
    const { a } = await t.s.one<{ a: string }>("SELECT composio_account_id AS a FROM connections WHERE id=$1", [l]);
    await expectCode(svcIns(t.a.id, mA, a, "other"), "23505", "connections_composio_account"); await rtIns(t.a, mA);

    const kit = await rtIns(t.b, mB, { toolkit: "kit" });
    await expectCode(upd(t.s, kit, "toolkit='x'"), "42501"); await expectCode(upd(t.s, kit, "status='reauthorize'"), "23514");
    await upd(t.s, kit, "status='reauthorize', reauthorize_reason='auth_error'"); await off(kit);
    await expectCode(upd(t.s, kit, "status='active', account_label='Back'"), "42501");
  });

  it("binds raw zs_runtime, enforces cross-role transitions, fills/serializes attempts, and checks members/scopes", async () => {
    const rawC = await seedAtt(t.a, mA, { toolkit: "rawkit" });
    const rawTx = (fn: (c: import("pg").PoolClient) => Promise<unknown>) => withTx(t.db.runtimePool, fn, { tenantId: t.a.id });
    await expectCode(rawTx((c) => c.query(insertConnSql(false),
      [t.a.id, rawC.connectionId, "composio", "rawkit", "1", "shop.myshopify.com", "disconnecting", mA, NOW])), "42501");
    const raw = await rtIns(t.a, mA, { toolkit: "rawback" });
    await rawTx((c) => c.query("UPDATE connections SET status='disconnecting' WHERE id=$1", [raw]));
    await expectCode(rawTx((c) => c.query("UPDATE connections SET status='active' WHERE id=$1", [raw])), "42501");
    expect(await t.s.rows("SELECT status FROM connections WHERE id=$1", [raw])).toEqual([{ status: "disconnecting" }]);
    await off(raw);

    const leave = await rtIns(t.b, mB, { toolkit: "leave" }); await upd(t.b, leave, "status='disconnecting'");
    for (const s of ["status='active'", "status='reauthorize', reauthorize_reason='provider_status'"])
      await expectCode(upd(t.s, leave, s), "42501");
    const auth = await rtIns(t.b, mB, { toolkit: "authkit" }), st = await rtIns(t.b, mB, { toolkit: "statuskit" });
    await upd(t.s, auth, "status='reauthorize', reauthorize_reason='auth_error'");
    await expectCode(upd(t.s, auth, "status='active', reauthorize_reason=NULL"), "42501");
    await upd(t.s, st, "status='reauthorize', reauthorize_reason='provider_status'");
    await upd(t.s, st, "status='active', reauthorize_reason=NULL"); await upd(t.b, auth, "status='disconnecting'");
    const rev = await rtIns(t.b, mB, { toolkit: "revkit" });
    await expectCode(upd(t.s, rev, "revoke_outcome='failed'"), "23514");
    await upd(t.b, rev, "status='disconnecting'"); await upd(t.s, rev, "revoke_outcome='failed'");
    for (const id of [leave, auth, st, rev]) await off(id);

    const fill = await seedAtt(t.a, mA, { toolkit: "fill" }); await insC(t.a, fill.connectionId, mA, { toolkit: "fill" });
    expect([await t.s.rows("SELECT composio_account_id FROM connections WHERE id=$1", [fill.connectionId]),
      await attSt(t.a.id, fill.connectionId)]).toEqual([[{ composio_account_id: fill.account }], "confirmed"]);
    await off(fill.connectionId);
    const named = await seedAtt(t.a, mA, { toolkit: "named" });
    await expectCode(t.a.exec(insertConnSql(true),
      [t.a.id, named.connectionId, "composio", "named", acct(), "1", "shop.myshopify.com", "active", mA, NOW]), "42501");
    const foreign = await seedAtt(t.b, mB, { toolkit: "cross" });
    await expectCode(insC(t.a, foreign.connectionId, mA, { toolkit: "cross" }), "23514", "connections_verified_attempt");
    expect(await attSt(t.b.id, foreign.connectionId)).toBe("verified");
    const race = await seedAtt(t.a, mA, { toolkit: "twice" }), c1 = await t.db.runtimePool.connect();
    try {
      await c1.query("BEGIN"); await c1.query("SELECT set_config('app.tenant_id',$1,true)", [t.a.id]);
      await c1.query(insertConnSql(false), [t.a.id, race.connectionId, "composio", "twice", "1", "shop.myshopify.com", "active", mA, NOW]);
      let done = false;
      const p2 = insC(t.a, race.connectionId, mA, { toolkit: "twice" }).finally(() => { done = true; });
      p2.catch(() => undefined); await new Promise((r) => setTimeout(r, 150));
      expect(done).toBe(false); await c1.query("COMMIT"); await expectCode(p2, "23514", "connections_verified_attempt");
    } finally { c1.release(); }
    await off(race.connectionId);

    await expectCode(seedAtt(t.a, mB, { toolkit: "fk" }), "23503");
    const leaving = await seedMember(t.s, t.a.id, randomUUID(), "staff", NOW);
    const { connectionId: fkId } = await seedAtt(t.a, leaving, { toolkit: "fk", status: "started" });
    await t.s.exec("DELETE FROM tenant_members WHERE tenant_id=$1 AND id=$2", [t.a.id, leaving]);
    expect(await t.s.rows("SELECT created_by FROM connection_attempts WHERE connection_id=$1", [fkId])).toEqual([{ created_by: null }]);
    const { connectionId: dup } = await seedAtt(t.a, mA, { toolkit: "one", status: "started" });
    await expectCode(seedAtt(t.a, mA, { connectionId: dup, toolkit: "one", status: "started" }), "23505");
    const scopes = ["contacts:propose", "deals:propose", "bookings:propose", "contacts:read", "deals:read",
      "bookings:read", "inbox:read", "results:read", "business:read", "connections:read"];
    const tok = (l: string[], exp: string | null) => t.s.exec("INSERT INTO automation_tokens (tenant_id,id,name,scopes,"
      + "created_by,created_at,expires_at) VALUES ($1,$2,'t',$3::automation_token_scope[],$4,$5,$6)",
    [t.a.id, randomUUID(), l, mA, NOW, exp]);
    await expectCode(tok(["connections:read"], null), "23514", "automation_tokens_read_expiry");
    await tok(["connections:read"], "2026-12-06T12:00:00.000Z"); await tok(scopes, "2026-12-06T12:00:00.000Z");
    await expectCode(tok([...scopes, "contacts:read", "deals:read"], "2026-12-06T12:00:00.000Z"), "23514", "automation_tokens_scopes_size");
  });

  it.each([
    ["no attempt", null], ["a started attempt", { status: "started" }], ["a cancelling attempt", { status: "cancelling" }],
    ["a cancelled attempt", { status: "cancelled" }], ["a confirmed attempt", { status: "confirmed" }],
    ["another toolkit", { toolkit: "elsewhere" }], ["another store", { domain: "other.myshopify.com" }],
    ["another store ID", { external: "2" }], ["another member", { createdBy: null }],
  ] as const)("refuses a runtime insert with %s (23514)", async (_n, o) => {
    const cid = o === null ? randomUUID() : (await seedAtt(t.a, mA, { toolkit: "strict", ...o })).connectionId;
    await expectCode(insC(t.a, cid, mA, { toolkit: "strict" }), "23514", "connections_verified_attempt");
    if (o !== null) expect(await attSt(t.a.id, cid)).toBe("status" in o ? o.status : "verified");
  });

  it("enforces worker call budget auth, 500/min preview window, and production cooldown (C-12)", async () => {
    const take = async (env: string, at: string, op = "take") =>
      Number((await t.s.one<{ ms: string }>("SELECT public.connections_org_budget($1::timestamptz,$2,$3) AS ms", [at, env, op])).ms);
    const at = (ms: number) => new Date(Date.parse(NOW) + ms).toISOString();
    const as = (login: "planted" | "authenticator", roles: string[], claims = false) => withTx(t.db.pool, async (c) => {
      const name = login === "planted" ? plantedLoginName() : "authenticator";
      await c.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='${name}')`
        + ` THEN CREATE ROLE ${name} LOGIN; END IF; END $$`);
      if (roles.length) await c.query(`GRANT ${roles.join(", ")} TO ${name}`);
      await c.query(`SET LOCAL SESSION AUTHORIZATION ${name}`);
      if (claims) await c.query("SELECT set_config('request.jwt.claims', '{\"role\":\"authenticated\"}', true)");
      expect((await c.query<{ s: string }>("SELECT session_user::text AS s")).rows[0]!.s).toBe(name);
      return c.query("SELECT public.connections_org_budget($1::timestamptz,'preview','take')::text AS wait", [NOW]);
    }, { rollback: true });
    await expectCode(t.a.exec("SELECT public.connections_org_budget($1::timestamptz,'preview','take')", [NOW]), "42501");
    await expectCode(take("staging", NOW), "22023"); await expectCode(take("preview", NOW, "reset"), "22023");
    expect((await as("planted", ["service_role", "authenticated"])).rows).toEqual([{ wait: "0" }]);
    for (const [l, r, cl] of [["authenticator", ["service_role", "authenticated"], false], ["planted", ["authenticated"], false],
      ["planted", [], false], ["planted", ["service_role"], true]] as const) await expectCode(as(l, [...r], cl), "42501");
    for (let n = 0; n < 500; n += 1) expect(await take("preview", NOW)).toBe(0);
    expect([await take("preview", at(10_000)), await take("preview", at(60_000))]).toEqual([50_000, 0]);
    expect([await take("production", at(5_000_000)), await take("production", at(5_000_000), "cool"),
      await take("production", at(5_020_000)), await take("production", at(5_061_000))]).toEqual([0, 60_000, 40_000, 0]);
  }, 60_000);
});
