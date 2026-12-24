// M5 Google Calendar connections (G-1, G-4, G-5, G-11) under the runtime role with two tenants.
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  CALENDAR_GOOGLE_CONNECT_ACTION, Conflict, NotFound, TenantDenied, ValidationFailed,
  calendarConnectionListSchema, calendarConnectionSchema, type ActionCommand,
} from "@zs/contracts";
import { createTestDatabase, createTwoTenantFixture, type TestDatabase, type TwoTenantFixture } from "@zs/db/testing";
import {
  approvedDispatch, browserBindingFor, createSession, derivedId, generateSealKeyPair, googleConnectIdempotencyKey,
  listCalendarConnections, memberDispatch, openRefreshToken, parseSealPrivateKey, parseSealPublicKey, pkceChallenge,
  pkceVerifier, pendingGrantId, sealRefreshToken, signPendingGrant, verifyConnectState,
  type EdgeDependencies, type GoogleClient, type PendingGrant,
} from "../../src/index.js";
import { seedMember, seedResource } from "../booking/harness.js";

const NOW = "2026-10-20T09:00:00.000Z", clock = { now: () => new Date(NOW) }, denied = { code: "42501" };
const keys = generateSealKeyPair(), pub = parseSealPublicKey(keys.publicKey), priv = parseSealPrivateKey(keys.privateKey);
const SECRET = ["test", "oauth-state", "s".repeat(32)].join("-"), BIND = browserBindingFor(randomBytes(32).toString("base64url"));
const SCOPE = "openid email https://www.googleapis.com/auth/calendar.events", no = async () => { throw new Error("not used"); };
const google: GoogleClient = {
  authorizeUrl: ({ state, codeChallenge }) =>
    `https://accounts.google.test/auth?${new URLSearchParams({ state, code_challenge: codeChallenge })}`,
  exchangeCode: no, refreshAccessToken: no, revoke: no, listEvents: no, insertEvent: no, watch: no, stopChannel: no,
};
type TI = { tenantId: string; ownerId: string; staffId: string; resourceId: string; otherResourceId: string };
let db: TestDatabase, fx: TwoTenantFixture;
const t: Record<"a" | "b", TI> = {} as never;
const deps = (cal = true): EdgeDependencies => ({ db: db.db, clock, generateId: randomUUID,
  ...(cal ? { calendar: { google, stateSecrets: { current: SECRET }, tokenPublicKey: pub } } : {}) });
const as = (tid: string, uid: string, cal = true) => createSession(deps(cal), { tenantId: tid, actorId: uid });
const addRes = async (tid: string) =>
  (await seedResource(fx.service, tid, { weekly: [], slotStepMinutes: 30, bookingHorizonMinutes: 20160 })).id;
const addMem = (tid: string, r: "owner" | "staff") => seedMember(fx.service, tid, r, NOW);
const seal = (tid: string, cid: string, tok: string) => sealRefreshToken(pub, { tenantId: tid, connectionId: cid }, tok);
const open = (tid: string, cid: string, v: string) => openRefreshToken(priv, { tenantId: tid, connectionId: cid }, v);
const cmd = (tid: string, rid: string, cid = randomUUID(), tok = `1//refresh-${randomUUID()}`): ActionCommand => {
  const key = googleConnectIdempotencyKey(cid);
  return { actionType: CALENDAR_GOOGLE_CONNECT_ACTION, target: { tenantId: tid, type: "calendar_connection", id: cid },
    approvalReference: { tenantId: tid, id: derivedId(tid, key, "approval") }, idempotencyKey: key,
    payload: { connectionId: cid, resourceId: rid, accountEmail: "owner@calendar.test", scope: SCOPE,
      refreshTokenSealed: seal(tid, cid, tok) } };
};
const connAs = (tid: string, uid: string, c: ActionCommand) => memberDispatch(deps(), { tenantId: tid, actorId: uid })(c);
const row = (tid: string, id: string) => fx.service(async (tx) => (await tx.query<{
  status: string; resource_id: string; created_by: string; next_sync_at: Date;
  refresh_token_sealed: string | null; account_email: string | null;
}>("SELECT status::text AS status, resource_id, created_by, next_sync_at, refresh_token_sealed, account_email " +
  "FROM calendar_connections WHERE tenant_id=$1 AND id=$2", [tid, id])).rows[0]);
const setSql = (tid: string, id: string, s: string) =>
  fx.service((tx) => tx.query(`UPDATE calendar_connections SET ${s} WHERE tenant_id=$1 AND id=$2`, [tid, id]));
const sqlA = (q: string, p: unknown[]) => fx.a.run((tx) => tx.query(q, p));
const sqlB = (q: string, p: unknown[] = []) => fx.b.run((tx) => tx.query(q, p));
const onlyCb = (e: unknown) => e instanceof ValidationFailed && /only from the OAuth callback/.test(e.message);
const listAll = async (tid: string) =>
  calendarConnectionListSchema.parse(await as(tid, t[tid === t.a.tenantId ? "a" : "b"].ownerId).listCalendarConnections()).items;

beforeAll(async () => {
  db = await createTestDatabase(); fx = await createTwoTenantFixture(db);
  for (const [k, tid] of [["a", fx.a.tenantId], ["b", fx.b.tenantId]] as const)
    t[k] = { tenantId: tid, ownerId: await addMem(tid, "owner"), staffId: await addMem(tid, "staff"),
      resourceId: await addRes(tid), otherResourceId: await addRes(tid) };
});
afterAll(async () => { await db?.close(); });

describe("calendar.google connections, staged grants and runtime role (G-1, G-2, G-4, G-5, G-8, G-11)", () => {
  it("connects, seals, replays, retires prior rows, refuses unauthorized/non-callback/approved callers", async () => {
    const { tenantId: tid, ownerId, staffId, resourceId } = t.a, c = cmd(tid, resourceId, randomUUID(), "1//the-refresh-token");
    const out = await connAs(tid, ownerId, c), r = (await row(tid, c.target.id))!;
    expect([calendarConnectionSchema.parse(out.result), JSON.stringify(out.result).includes("zsg1.")]).toEqual([{
      id: c.target.id, provider: "google", resourceId, calendarId: "primary",
      accountEmail: "owner@calendar.test", status: "active", lastSyncedAt: null, lastError: null, createdAt: NOW }, false]);
    expect(r).toMatchObject({ status: "active", resource_id: resourceId, created_by: ownerId, next_sync_at: new Date(NOW) });
    expect([open(tid, c.target.id, r.refresh_token_sealed!), await connAs(tid, ownerId, c)]).toEqual(["1//the-refresh-token", out]);

    const rid = await addRes(tid), [c1, c2, c3, c4] = [1, 2, 3, 4].map(() => cmd(tid, rid));
    await connAs(tid, ownerId, c1!); await connAs(tid, ownerId, c2!);
    expect([(await row(tid, c1!.target.id))!.status, (await row(tid, c2!.target.id))!.status]).toEqual(["disconnecting", "active"]);
    await connAs(tid, ownerId, c3!);
    expect((await Promise.all([c1!, c2!, c3!].map((x) => row(tid, x.target.id)))).map((x) => x!.status))
      .toEqual(["disconnecting", "disconnecting", "active"]);
    await setSql(tid, c3!.target.id, "status='reauthorize'"); await connAs(tid, ownerId, c4!);
    const other = cmd(tid, await addRes(tid)); await connAs(tid, ownerId, other); await connAs(tid, ownerId, cmd(tid, rid));
    expect([(await row(tid, c3!.target.id))!.status, (await row(tid, other.target.id))!.status]).toEqual(["disconnecting", "active"]);

    for (const [uid, bad] of [[ownerId, cmd(tid, t.b.resourceId)], [staffId, cmd(tid, resourceId)],
      [t.b.ownerId, cmd(tid, resourceId)]] as const) {
      await expect(connAs(tid, uid, bad)).rejects.toBeInstanceOf(TenantDenied);
      expect(await row(tid, bad.target.id)).toBeUndefined();
    }
    expect((await listAll(t.b.tenantId)).filter((x) => x.resourceId === t.b.resourceId)).toEqual([]);
    const cb = cmd(tid, resourceId), aid = randomUUID();
    for (const k of [randomUUID(), `approval:${randomUUID()}`, googleConnectIdempotencyKey(randomUUID()), `${cb.idempotencyKey}x`])
      await expect(connAs(tid, ownerId, { ...cb, idempotencyKey: k })).rejects.toSatisfy(onlyCb);
    await fx.service((tx) => tx.query("INSERT INTO approvals (tenant_id,id,action_type,target_type,target_id,payload,summary," +
      "requested_by,requested_at,expires_at,status,decided_by,decided_at) VALUES ($1,$2,$3,'calendar_connection',$4,$5,'Connect',$6,$7," +
      "$8,'approved',$6,$7)", [tid, aid, CALENDAR_GOOGLE_CONNECT_ACTION, cb.target.id, JSON.stringify(cb.payload),
      ownerId, NOW, new Date(Date.parse(NOW) + 3_600_000)]));
    // The connect action can never be approved, so the approved path refuses it before the handler runs.
    await expect(approvedDispatch(deps(), tid, ownerId)(aid)).rejects.toBeInstanceOf(TenantDenied);
    expect(await row(tid, cb.target.id)).toBeUndefined();
    await connAs(tid, ownerId, cb); expect((await row(tid, cb.target.id))!.status).toBe("active");
  });

  it("disconnects active/reauthorize, replays, isolates tenants, lists own rows and signs state + PKCE", async () => {
    const { tenantId: tid, ownerId, resourceId } = t.a, sess = as(tid, ownerId), rid = await addRes(tid);
    const c = cmd(tid, rid), id = c.target.id, key = randomUUID(); await connAs(tid, ownerId, c);
    const d1 = await sess.disconnectCalendar(id, key);
    expect([d1.result, await sess.disconnectCalendar(id, key), (await sess.disconnectCalendar(id, randomUUID())).result.status])
      .toEqual([expect.objectContaining({ id, status: "disconnecting" }), d1, "disconnecting"]);
    await setSql(tid, id, "status='disconnected', refresh_token_sealed=NULL");
    expect((await sess.disconnectCalendar(id, randomUUID())).result.status).toBe("disconnected");
    const c2 = cmd(tid, rid); await connAs(tid, ownerId, c2); await setSql(tid, c2.target.id, "status='reauthorize'");
    expect((await sess.disconnectCalendar(c2.target.id, randomUUID())).result.status).toBe("disconnecting");
    const theirs = cmd(t.b.tenantId, await addRes(t.b.tenantId)); await connAs(t.b.tenantId, t.b.ownerId, theirs);
    for (const badId of [randomUUID(), theirs.target.id])
      await expect(sess.disconnectCalendar(badId, randomUUID())).rejects.toBeInstanceOf(NotFound);
    expect((await row(t.b.tenantId, theirs.target.id))!.status).toBe("active");
    await expect(as(tid, t.a.staffId).disconnectCalendar(c2.target.id, randomUUID())).rejects.toBeInstanceOf(TenantDenied);

    const mine = await listAll(tid), theirList = await listAll(t.b.tenantId), mineIds = new Set(mine.map((x) => x.id));
    expect(mine.length > 0 && theirList.length > 0 && theirList.every((x) => !mineIds.has(x.id))).toBe(true);
    expect((await as(tid, t.a.staffId).listCalendarConnections()).items.map((x) => x.id).sort()).toEqual([...mineIds].sort());
    const live = cmd(t.b.tenantId, await addRes(t.b.tenantId)), retired: string[] = [1, 2, 3].map(() => randomUUID());
    await connAs(t.b.tenantId, t.b.ownerId, live);
    for (const [n, rid2] of retired.entries())
      await fx.service((tx) => tx.query("INSERT INTO calendar_connections (tenant_id,id,resource_id,status,created_by," +
        "next_sync_at,created_at,updated_at) VALUES ($1,$2,$3,'disconnected',$4,$5,$5,$5)",
      [t.b.tenantId, rid2, t.b.resourceId, t.b.ownerId, new Date(Date.parse(NOW) + (n + 1) * 60_000).toISOString()]));
    const ids = (await fx.service((tx) => listCalendarConnections(tx, t.b.tenantId, 1))).map((x) => x.id);
    expect([ids.includes(live.target.id), ids.filter((x) => retired.includes(x))]).toEqual([true, [retired[2]]]);

    const skey = randomUUID(), { authorizeUrl } = await sess.startGoogleConnect({ resourceId, browserBinding: BIND }, skey);
    const q = new URL(authorizeUrl).searchParams, cid = derivedId(tid, skey, "calendar_connection");
    expect(verifyConnectState({ current: SECRET }, q.get("state")!, clock.now())).toEqual({
      tenantId: tid, actorId: ownerId, resourceId, connectionId: cid, browserBinding: BIND, expiresAt: Date.parse(NOW) + 600_000 });
    expect([q.get("code_challenge"), await row(tid, cid)]).toEqual([pkceChallenge(pkceVerifier(SECRET, cid)), undefined]);
    await expect(sess.startGoogleConnect({ resourceId: t.b.resourceId, browserBinding: BIND }, randomUUID()))
      .rejects.toBeInstanceOf(TenantDenied);
    await expect(as(tid, ownerId, false).startGoogleConnect({ resourceId, browserBinding: BIND }, randomUUID()))
      .rejects.toBeInstanceOf(NotFound);
  });

  it("stages/previews/confirms grants once, isolates owners/tenants/roles/expiry and prevents overwrites", async () => {
    const staged = (tid: string, actorId: string, resourceId: string, ov: Partial<PendingGrant> = {}) => {
      const cid = ov.connectionId ?? randomUUID();
      return { connectionId: cid, resourceId, token: signPendingGrant(SECRET, { tenantId: tid, actorId, resourceId, connectionId: cid,
        accountEmail: "someone@calendar.test", scope: SCOPE, refreshTokenSealed: seal(tid, cid, "1//staged"),
        expiresAt: Date.parse(NOW) + 60_000, ...ov })! };
    };
    const shown = (tok: unknown) => ({ grantId: typeof tok === "string" ? pendingGrantId(tok) : "x".repeat(43) });
    const { tenantId: tid, ownerId } = t.a, sess = as(tid, ownerId), rid = await addRes(tid), g1 = staged(tid, ownerId, rid);
    expect(await sess.pendingGoogleConnect(g1.token)).toEqual({ grantId: pendingGrantId(g1.token), resourceId: rid,
      accountEmail: "someone@calendar.test", expiresAt: new Date(Date.parse(NOW) + 60_000).toISOString() });
    expect(await row(tid, g1.connectionId)).toBeUndefined();
    const conn = await sess.confirmGoogleConnect(g1.token, shown(g1.token));
    expect(conn).toMatchObject({ id: g1.connectionId, resourceId: rid, accountEmail: "someone@calendar.test", status: "active" });
    expect([open(tid, g1.connectionId, (await row(tid, g1.connectionId))!.refresh_token_sealed!),
      await sess.confirmGoogleConnect(g1.token, shown(g1.token))]).toEqual(["1//staged", conn]);

    const rev = staged(tid, ownerId, await addRes(tid));
    const rep = staged(tid, ownerId, await addRes(tid), { accountEmail: "someone-else@calendar.test" });
    await expect(sess.confirmGoogleConnect(rep.token, shown(rev.token)))
      .rejects.toMatchObject({ code: "Conflict", details: { reason: "grant_changed" } });
    expect([await row(tid, rep.connectionId), await row(tid, rev.connectionId)]).toEqual([undefined, undefined]);
    for (const body of [undefined, {}, { grantId: "short" }, { grantId: pendingGrantId(rep.token), extra: 1 }])
      await expect(sess.confirmGoogleConnect(rep.token, body)).rejects.toMatchObject({ code: "ValidationFailed" });
    expect((await sess.confirmGoogleConnect(rep.token, shown(rep.token))).accountEmail).toBe("someone-else@calendar.test");

    const otherOwner = await addMem(tid, "owner"), isoG = staged(tid, ownerId, rid);
    for (const s of [as(tid, otherOwner), as(t.b.tenantId, t.b.ownerId), as(tid, ownerId, false)]) {
      await expect(s.pendingGoogleConnect(isoG.token)).rejects.toBeInstanceOf(NotFound);
      await expect(s.confirmGoogleConnect(isoG.token, shown(isoG.token))).rejects.toBeInstanceOf(NotFound);
    }
    for (const s of [as(tid, t.a.staffId), as(tid, randomUUID())])
      await expect(s.confirmGoogleConnect(isoG.token, shown(isoG.token))).rejects.toBeInstanceOf(TenantDenied);
    const exp = staged(tid, ownerId, rid, { expiresAt: Date.parse(NOW) });
    const forged = staged(tid, ownerId, rid).token.replace(/.$/, (ch) => (ch === "A" ? "B" : "A"));
    for (const bad of [exp.token, forged, undefined, "zgg1.x.y", 42]) {
      await expect(sess.pendingGoogleConnect(bad)).rejects.toBeInstanceOf(NotFound);
      await expect(sess.confirmGoogleConnect(bad, shown(bad))).rejects.toBeInstanceOf(NotFound);
    }
    expect([await row(tid, isoG.connectionId), await row(tid, exp.connectionId)]).toEqual([undefined, undefined]);
    await sess.disconnectCalendar(g1.connectionId, randomUUID());
    await expect(sess.confirmGoogleConnect(g1.token, shown(g1.token))).rejects.toBeInstanceOf(Conflict);
    expect((await row(tid, g1.connectionId))!.status).toBe("disconnecting");
    const twin = staged(tid, ownerId, rep.resourceId,
      { connectionId: rep.connectionId, refreshTokenSealed: seal(tid, rep.connectionId, "1//other") });
    expect((await sess.confirmGoogleConnect(twin.token, shown(twin.token))).id).toBe(rep.connectionId);
    expect(open(tid, rep.connectionId, (await row(tid, rep.connectionId))!.refresh_token_sealed!)).toBe("1//staged");
  });

  it("denies cross-tenant reads/writes and restricts statuses/columns/deletes/notifications under runtime role", async () => {
    const mk = async () => {
      const c = cmd(t.a.tenantId, await addRes(t.a.tenantId));
      await connAs(t.a.tenantId, t.a.ownerId, c); return c.target.id;
    };
    const ins = "INSERT INTO calendar_connections (tenant_id,id,resource_id,status,refresh_token_sealed,created_by," +
      "next_sync_at,created_at,updated_at) VALUES ($1,$2,$3,$4::calendar_connection_status,$5,$6,$7,$7,$7)";
    const id = await mk(), f = cmd(t.a.tenantId, t.a.resourceId);
    const fSeal = (f.payload as { refreshTokenSealed: string }).refreshTokenSealed;
    expect([(await sqlB("SELECT id FROM calendar_connections WHERE id=$1", [id])).rows,
      (await sqlB("UPDATE calendar_connections SET status='disconnecting' WHERE id=$1", [id])).rowCount,
      (await sqlB("SELECT 1 FROM calendar_pushes")).rows]).toEqual([[], 0, []]);
    await expect(sqlB(ins, [t.a.tenantId, f.target.id, t.a.resourceId, "active", fSeal, t.b.ownerId, NOW])).rejects.toMatchObject(denied);
    expect([(await row(t.a.tenantId, id))!.status, await row(t.a.tenantId, f.target.id)]).toEqual(["active", undefined]);

    const { tenantId: tid, ownerId, otherResourceId } = t.a, upd = (s: string) =>
      sqlA("UPDATE calendar_connections SET status=$3::calendar_connection_status WHERE tenant_id=$1 AND id=$2", [tid, id, s]);
    for (const s of ["reauthorize", "disconnected"]) await expect(upd(s), s).rejects.toMatchObject(denied);
    expect((await upd("disconnecting")).rowCount).toBe(1); await expect(upd("active")).rejects.toMatchObject(denied);
    const fresh = await addRes(tid);
    for (const s of ["reauthorize", "disconnecting"])
      await expect(sqlA(ins, [tid, randomUUID(), fresh, s, fSeal, ownerId, NOW]), s).rejects.toMatchObject(denied);

    const id2 = await mk(), before = await row(tid, id2), cl = await db.runtimePool.connect();
    try {
      await cl.query("BEGIN"); await cl.query("SELECT set_config('app.tenant_id',$1,true)", [tid]);
      expect((await cl.query<{ current_user: string }>("SELECT current_user")).rows[0]!.current_user).toBe("zs_runtime");
      const q = "UPDATE calendar_connections SET status=$3 WHERE tenant_id=$1 AND id=$2";
      expect((await cl.query(q, [tid, id2, "disconnecting"])).rowCount).toBe(1);
      await expect(cl.query(q, [tid, id2, "active"])).rejects.toMatchObject(denied);
    } finally { await cl.query("ROLLBACK").catch(() => undefined); cl.release(); }
    expect((await row(tid, id2))!.status).toBe("active");
    for (const [col, val] of [["refresh_token_sealed", fSeal], ["sync_token", "sync-1"], ["next_sync_at", NOW], ["lease_until", NOW],
      ["last_full_sync_at", NOW], ["last_synced_at", NOW], ["last_error", "x"], ["channel_resource_id", "res"],
      ["scope", ""], ["account_email", "x@y.test"], ["resource_id", otherResourceId], ["created_by", randomUUID()]] as const)
      await expect(sqlA(`UPDATE calendar_connections SET ${col}=$3 WHERE tenant_id=$1 AND id=$2`, [tid, id2, val]), col)
        .rejects.toMatchObject(denied);
    await expect(sqlA("DELETE FROM calendar_connections WHERE tenant_id=$1 AND id=$2", [tid, id2])).rejects.toMatchObject(denied);
    expect(await row(tid, id2)).toEqual(before);

    const ch = randomUUID(), pn = "INSERT INTO calendar_push_notifications (channel_id,message_number,resource_state,received_at";
    const pSql = (q: string, p: unknown[] = []) => db.db.platform!((tx) => tx.query(q, p));
    await pSql(`${pn}) VALUES ($1,1,'sync',$2)`, [ch, NOW]);
    for (const [q, p] of [["SELECT * FROM calendar_push_notifications", []],
      [`${pn},processed_at) VALUES ($1,2,'exists',$2,$2)`, [ch, NOW]], ["DELETE FROM calendar_push_notifications", []]] as const)
      await expect(pSql(q, [...p])).rejects.toMatchObject(denied);
    await expect(sqlA(`${pn}) VALUES ($1,3,'exists',$2)`, [ch, NOW])).rejects.toMatchObject(denied);
    expect((await fx.service((tx) => tx.query("SELECT message_number FROM calendar_push_notifications WHERE channel_id=$1", [ch]))).rows)
      .toEqual([{ message_number: "1" }]);
  });
});
