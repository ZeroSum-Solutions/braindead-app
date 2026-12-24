// approvals.md A-18: the phones that asked for alerts, under zs_runtime.
import { createHash, createECDH, randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { ALERT_DEVICES_MAX, alertSubscriptionSchema, type AlertSubscription } from "@zs/contracts";
import { alertHandlers, createSession } from "../src/index.js";
import { directDispatch, memberAuthorize } from "../src/edge/session.js";
import { HOUR, expectErr, holdLock, mkCmd, openTwoTenant, uid, waitForLock } from "./edge-helpers.js";

const START = Date.parse("2026-12-24T08:00:00.000Z");
const point = () => { const e = createECDH("prime256v1"); return e.generateKeys().toString("base64url"); };
const publicKey = point(), sha = (v: string) => createHash("sha256").update(v).digest("hex");
const phone = (endpoint = `https://fcm.googleapis.com/fcm/send/${uid()}`): AlertSubscription =>
  ({ endpoint, keys: { p256dh: point(), auth: randomBytes(16).toString("base64url") } });
let env: Awaited<ReturnType<typeof openTwoTenant>>, m: Awaited<ReturnType<typeof env.members>>;
const s = (userId = m.owner.userId, tenantId = env.a) =>
  createSession({ ...env.deps(), alerts: { publicKey } }, { tenantId, actorId: userId });
const stored = async (sql: string) => (await env.runA(sql)).rows as Record<string, unknown>[];

beforeAll(async () => { env = await openTwoTenant(START); m = await env.members(); });
afterAll(() => env?.close());
beforeEach(async () => {
  env.clk.now = START;
  await env.runA("DELETE FROM alert_devices"); await env.runB("DELETE FROM alert_devices");
});

it("turns alerts on, on again and off for one phone, and shows only a fingerprint", async () => {
  const p = phone(), key = uid(), on = await s().addAlertDevice(p, key), { id } = on.result;
  expect(on.result).toEqual({ id, fingerprint: sha(p.endpoint), enabledAt: "2026-12-24T08:00:00.000Z" });
  expect(await s().getAlerts()).toEqual({ publicKey, devices: [on.result] });
  expect(await s().addAlertDevice(p, key)).toEqual(on);
  await expectErr(s().addAlertDevice(phone(p.endpoint), key), "IdempotencyConflict");
  // The browser made new keys for the same address: they replace the old ones, and what waited since the start stays due.
  env.clk.now = START + HOUR;
  const fresh = phone(p.endpoint);
  expect((await s().addAlertDevice(fresh, uid())).result).toEqual(on.result);
  expect(await stored("SELECT p256dh,auth,member_id FROM alert_devices")).toEqual([{ ...fresh.keys, member_id: m.owner.memberId }]);
  expect((await s().removeAlertDevice(id, uid())).result).toEqual({ id, removed: true });
  expect((await s().removeAlertDevice(id, uid())).result).toEqual({ id, removed: false });
  expect((await s().getAlerts()).devices).toEqual([]);
  expect((await s().addAlertDevice(fresh, uid())).result.enabledAt).toBe("2026-12-24T09:00:00.000Z");
});

it("never stores the address or its keys in the action, its result or the outbox", async () => {
  const p = phone(), { actionId, result } = await s().addAlertDevice(p, uid());
  const rows = JSON.stringify([await env.rows("SELECT * FROM actions WHERE id=$1", [actionId]), await env.rows("SELECT * FROM outbox WHERE action_id=$1", [actionId])]);
  expect(rows).toContain(result.id);
  for (const secret of [p.endpoint, p.endpoint.split("/").at(-1)!, p.keys.p256dh, p.keys.auth]) expect(rows).not.toContain(secret);
  // The role that looks across tenants cannot read them either.
  for (const column of ["endpoint", "p256dh", "auth"])
    await expect(env.rows(`SELECT ${column} FROM alert_devices`)).rejects.toThrow(/permission denied/);
});

it("moves a shared phone to the owner who turned alerts on last", async () => {
  const other = await env.addMember(env.a, "owner"), p = phone(), { id } = (await s().addAlertDevice(p, uid())).result;
  env.clk.now = START + HOUR;
  expect((await s(other.userId).addAlertDevice(p, uid())).result).toMatchObject({ id, enabledAt: "2026-12-24T09:00:00.000Z" });
  expect([(await s().getAlerts()).devices, (await s(other.userId).getAlerts()).devices.length]).toEqual([[], 1]);
  expect((await s().removeAlertDevice(id, uid())).result.removed).toBe(false);
  expect((await s(other.userId).getAlerts()).devices).toHaveLength(1);
  // An owner who becomes staff loses the phone's row, for good; so does a member who is removed.
  const rows = () => stored("SELECT id FROM alert_devices");
  await s().changeMemberRole(other.memberId, { role: "staff" }, uid());
  expect(await rows()).toEqual([]);
  await s().changeMemberRole(other.memberId, { role: "owner" }, uid());
  expect(await rows()).toEqual([]);
  await s(other.userId).addAlertDevice(p, uid());
  await s().removeMember(other.memberId, uid());
  expect(await rows()).toEqual([]);
});

it(`keeps the newest ${ALERT_DEVICES_MAX} phones of a member`, async () => {
  const ids: string[] = [];
  for (let i = 0; i <= ALERT_DEVICES_MAX; i += 1) { env.clk.now = START + i * 1000; ids.push((await s().addAlertDevice(phone(), uid())).result.id); }
  expect((await s().getAlerts()).devices.map((d) => d.id)).toEqual(ids.slice(1).reverse());
  // Also when several are added at the same moment.
  for (let round = 0; round < 3; round += 1) {
    env.clk.add(1000);
    await Promise.all(Array.from({ length: 4 }, () => s().addAlertDevice(phone(), uid())));
    expect(await stored("SELECT id FROM alert_devices")).toHaveLength(ALERT_DEVICES_MAX);
  }
});

it("serializes two owners swapping their oldest phones at the limit without losing another phone", async () => {
  const other = await env.addMember(env.a, "owner"), a = s(), b = s(other.userId);
  const left = phone(), right = phone();
  for (let i = 0; i < ALERT_DEVICES_MAX; i += 1) {
    await a.addAlertDevice(i === 0 ? left : phone(), uid());
    await b.addAlertDevice(i === 0 ? right : phone(), uid());
    env.clk.add(1000);
  }
  const ids = async (owner: typeof a) => (await owner.getAlerts()).devices.map((d) => d.id);
  const beforeA = await ids(a), beforeB = await ids(b);
  // Hold both rows so the first takeover stalls after locking. The second must wait on
  // the advisory lock, otherwise both can reach the upsert and trim each other's row.
  const { pool } = env.database;
  const gate = await holdLock(env.fixture.a.run,
    "SELECT id FROM alert_devices WHERE endpoint IN ($1,$2) FOR UPDATE", [left.endpoint, right.endpoint]);
  const swap = Promise.all([a.addAlertDevice(right, uid()), b.addAlertDevice(left, uid())]);
  try {
    await expect.poll(async () => (await pool.query(`SELECT wait_event FROM pg_stat_activity
      WHERE datname=current_database() AND wait_event_type='Lock' ORDER BY wait_event`)).rows.map((r) => r.wait_event))
      .toEqual(["advisory", "transactionid"]);
  } finally {
    gate.release();
    await Promise.all([gate.done, swap]);
  }
  expect(await ids(a)).toEqual([beforeB.at(-1), ...beforeA.slice(0, -1)]);
  expect(await ids(b)).toEqual([beforeA.at(-1), ...beforeB.slice(0, -1)]);
  await s().removeMember(other.memberId, uid());
});

it("never takes away a phone that another owner takes over at the same moment", async () => {
  const other = await env.addMember(env.a, "owner"), shared = phone();
  for (let i = 0; i < ALERT_DEVICES_MAX; i += 1) { env.clk.now = START + i * 1000; await s().addAlertDevice(i === 0 ? shared : phone(), uid()); }
  env.clk.add(1000);
  // The other owner's change of the shared phone waits, uncommitted, while the first owner adds an 11th.
  const takeover = await holdLock(env.fixture.a.run, "UPDATE alert_devices SET member_id=$1 WHERE endpoint=$2",
    [other.memberId, shared.endpoint]);
  const eleventh = s().addAlertDevice(phone(), uid());
  try {
    await waitForLock(env.database.pool, takeover.pid);
  } finally {
    takeover.release();
    await Promise.all([takeover.done, eleventh]);
  }
  expect((await s(other.userId).getAlerts()).devices).toHaveLength(1);
  expect((await s().getAlerts()).devices).toHaveLength(ALERT_DEVICES_MAX);
  await s().removeMember(other.memberId, uid());
});

it("is for owners of the company, and only when the server has a key", async () => {
  const p = phone(), { id } = (await s().addAlertDevice(p, uid())).result;
  for (const denied of [s(m.staff.userId), s(m.ownerB.userId)]) {
    await expectErr(denied.addAlertDevice(phone(), uid()), "TenantDenied");
    await expectErr(denied.removeAlertDevice(id, uid()), "TenantDenied");
    await expectErr(denied.getAlerts(), "TenantDenied");
  }
  // The same phone in another company is another row, and neither company sees the other's.
  const b = s(m.ownerB.userId, env.b), inB = (await b.addAlertDevice(p, uid())).result;
  expect(inB.id).not.toBe(id);
  expect((await b.removeAlertDevice(id, uid())).result.removed).toBe(false);
  expect([(await env.runB("SELECT id FROM alert_devices")).rows, await stored("SELECT id FROM alert_devices")]).toEqual([[{ id: inB.id }], [{ id }]]);
  const off = env.session(m.owner.userId);
  await expectErr(off.addAlertDevice(phone(), uid()), "NotFound");
  expect(await off.getAlerts()).toMatchObject({ publicKey: null, devices: [{ id }] });
  expect((await off.removeAlertDevice(id, uid())).result.removed).toBe(true);
});

it("cannot be proposed as an approval, or run with another subscription than the command names", async () => {
  const p = phone(), { id } = (await s().addAlertDevice(p, uid())).result;
  for (const actionType of Object.keys(alertHandlers))
    await expectErr(s().requestApproval({ action: { actionType, target: { type: "alert_device", id }, payload: { deviceId: id } }, summary: "x" }, uid()), "ValidationFailed");
  const run = (config: Record<string, unknown>, deviceId = id) => directDispatch(env.deps(), env.a, m.owner.userId, memberAuthorize(env.a, m.owner.userId), config)(
    mkCmd(env.a, "alert.device.add", "alert_device", deviceId, { deviceId, subscriptionSha256: sha(JSON.stringify([p.endpoint, p.keys.p256dh, p.keys.auth])) }));
  for (const [config, device] of [[{}], [{ alertSubscription: phone() }], [{ alertSubscription: p }, uid()]] as const)
    await expectErr(run(config, device), "ValidationFailed");
  await expect(run({ alertSubscription: p })).resolves.toBeDefined();
});

it("accepts the known services' addresses only, exactly as written", async () => {
  const ok = ["https://fcm.googleapis.com/fcm/send/abc:APA91b-x_y", "https://updates.push.services.mozilla.com/wpush/v2/gAAAA",
    "https://web.push.apple.com/QGuQyavXutnMH", "https://wns2-par02p.notify.windows.com/w/?token=BQYAAA%3d%3d"];
  for (const e of ok) expect(alertSubscriptionSchema.safeParse(phone(e)).success, e).toBe(true);
  const bad = ["http://fcm.googleapis.com/x", "https://fcm.googleapis.com.evil.test/x", "https://evil.test/fcm.googleapis.com", "https://push.apple.com.evil.test/x",
    "https://evilpush.apple.com.test/x", "https://notapush.apple.com/x", "https://xnotify.windows.com/x", "https://fcm.googleapis.com:8443/x", "https://u:p@fcm.googleapis.com/x",
    "https://fcm.googleapis.com@evil.test/x", "https://fcm.googleapis.com/x#", "https://fcm.googleapis.com/x#y", "https://FCM.googleapis.com/x", " https://fcm.googleapis.com/x", "https://127.0.0.1/x",
    "https://169.254.169.254/latest", "https://fcm.googleapis.com\\@evil.test/x", "https://fcm.googleapis.com./x", `https://fcm.googleapis.com/${"x".repeat(1000)}`, "", "fcm"];
  for (const e of bad) await expectErr(s().addAlertDevice(phone(e), uid()), "ValidationFailed");
  const good = phone(), off = Buffer.from(good.keys.p256dh, "base64url"); off[40] = off[40]! ^ 1; // no longer on the curve
  for (const keys of [{ ...good.keys, auth: "short" }, { ...good.keys, p256dh: "x".repeat(87) }, { ...good.keys, p256dh: off.toString("base64url") },
    { ...good.keys, p256dh: `BQ${good.keys.p256dh.slice(2)}` }, { auth: good.keys.auth }])
    await expectErr(s().addAlertDevice({ ...good, keys }, uid()), "ValidationFailed");
  await expectErr(s().addAlertDevice({ ...good, expirationTime: null }, uid()), "ValidationFailed");
  expect(await stored("SELECT id FROM alert_devices")).toEqual([]);
});
