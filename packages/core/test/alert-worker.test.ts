// approvals.md A-19: one alert per approval and phone, through a fake push service, under zs_runtime.
import { createECDH, generateKeyPairSync } from "node:crypto";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { alertMessageSchema } from "@zs/contracts";
import { asService } from "@zs/db";
import { createAlertWorker, createPushSender, createSession, publicPushKey, type AlertReport } from "../src/index.js";
import { encryptPush } from "../src/alerts/web-push.js";
import { HOUR, openTwoTenant, uid } from "./edge-helpers.js";
import { createFakePushService, openPush, type FakePushService } from "./fake-push-service.js";

const START = Date.parse("2026-12-24T08:00:00.000Z"), GAP = 5 * 60_000;
const privateKey = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "jwk" }).d!;
const pair = createECDH("prime256v1"); pair.setPrivateKey(privateKey, "base64url");
const keys = { publicKey: pair.getPublicKey("base64url"), privateKey, contact: "mailto:ops@example.com" };
let env: Awaited<ReturnType<typeof openTwoTenant>>, m: Awaited<ReturnType<typeof env.members>>, service: FakePushService, reports: AlertReport[];
const s = (userId = m.owner.userId, tenantId = env.a) => createSession({ ...env.deps(), alerts: { publicKey: keys.publicKey } }, { tenantId, actorId: userId });
const worker = (over: Partial<Parameters<typeof createAlertWorker>[0]> = {}) => createAlertWorker({ service: env.service, db: env.database.db, clock: env.clk.clock,
  send: createPushSender({ keys, fetch: service.fetch, clock: env.clk.clock, timeoutMs: 1000 }), timeoutMs: 1000, budgetMs: 10_000,
  report: (e) => { reports.push(e); }, ...over });
const run = () => worker().run();
/** An agent's request, a second after the last one. */
const ask = async (o: { tenant?: string; by?: string; expires?: number; at?: number } = {}) => {
  const id = uid(), at = o.at ?? env.clk.add(1000);
  await env.exec(`INSERT INTO approvals (tenant_id,id,action_type,target_type,target_id,payload,summary,requested_by,requested_at,expires_at)
    VALUES ($1,$2,'inbox.reply.send','inbox_reply',$3,'{"destination":"mara.quill@example.com"}','Reply to Mara Quill, 14 Bell Street',$4,$5,$6)`,
  [o.tenant ?? env.a, id, uid(), o.by ?? uid(), new Date(at), new Date(o.expires ?? at + 72 * HOUR)]);
  return id;
};
const on = async (endpoint?: string, who = s()) => { const p = service.phone(endpoint); return { ...p, id: (await who.addAlertDevice(p, uid())).result.id }; };
const got = () => service.received.splice(0).map((r) => r.message);
const states = async () => (await env.rows<{ state: string; attempts: number }>("SELECT state,attempts FROM approval_alerts ORDER BY claimed_at,state"))
  .map((r) => `${r.state} ${r.attempts}`);

beforeAll(async () => { env = await openTwoTenant(START); m = await env.members(); });
afterAll(() => env?.close());
beforeEach(async () => {
  env.clk.now = START; reports = []; service = createFakePushService(keys.publicKey, env.clk.clock);
  await env.runA("DELETE FROM alert_devices"); await env.runB("DELETE FROM alert_devices"); await env.exec("DELETE FROM approvals");
});

it("encrypts exactly as the example of RFC 8291 does", () => {
  const sent = encryptPush({ p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4", auth: "BTBZMqHH6r4Tts7J_aSIgg" },
    "When I grow up, I want to be a watermelon", { privateKey: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw", salt: "DGv6ra1nlYgDCS1FRnbzlw" });
  expect(sent.toString("base64url")).toBe("DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_"
    + "yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN");
  const ecdh = createECDH("prime256v1"); ecdh.setPrivateKey(Buffer.from("q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94", "base64url"));
  expect(openPush({ ecdh, auth: Buffer.from("BTBZMqHH6r4Tts7J_aSIgg", "base64url") }, sent)).toBe("When I grow up, I want to be a watermelon");
  expect([publicPushKey(keys.privateKey), publicPushKey("A".repeat(43)), publicPushKey("no")]).toEqual([keys.publicKey, null, null]);
});

it("sends one alert for one approval, once, with its ID and no other word", async () => {
  const phone = await on(), id = await ask();
  expect(await run()).toEqual({ tenants: 1, sent: 1, gone: 0, refused: 0, unknown: 0, errors: 0, budgetSpent: false });
  const [only] = service.received;
  expect([only!.phone, alertMessageSchema.parse(only!.message), only!.ttl, only!.headers.get("urgency")]).toEqual([phone.endpoint, { count: 1, approvalId: id }, 86_400, "high"]);
  expect(got()).toEqual([{ count: 1, approvalId: id }]);
  for (const later of [0, GAP, 24 * HOUR]) { env.clk.add(later); expect(await run()).toMatchObject({ tenants: 0, sent: 0 }); }
  expect([got(), await states(), reports]).toEqual([[], ["sent 1"], []]);
});

it("puts what arrived together in one message, and what follows within five minutes in the next", async () => {
  await on();
  for (const hours of [1, 3, 2]) await ask({ expires: START + hours * HOUR });
  await run();
  expect(service.received.map((r) => r.ttl)).toEqual([3 * 3600 - 3]); // until the last of them expires
  expect(got()).toEqual([{ count: 3, approvalId: null }]);
  const sentAt = env.clk.now; await ask(); await ask();
  env.clk.now = sentAt + GAP - 1; expect(await run()).toMatchObject({ tenants: 0 });
  env.clk.now = sentAt + GAP; await run();
  expect(got()).toEqual([{ count: 2, approvalId: null }]);
});

it("alerts every phone of every owner, and no one else", async () => {
  const second = await env.addMember(env.a, "owner"), leaver = await env.addMember(env.a, "owner");
  const phones = [await on(), await on("https://web.push.apple.com/two"), await on(undefined, s(second.userId))];
  const demoted = await on(undefined, s(leaver.userId)), other = await on(undefined, s(m.ownerB.userId, env.b));
  // Straight into the table, so that the device stays: the worker looks at the role itself.
  await env.exec("UPDATE tenant_members SET role='staff' WHERE id=$1", [leaver.memberId]);
  const id = await ask();
  expect(await run()).toMatchObject({ tenants: 1, sent: 3 });
  expect(service.received.map((r) => r.phone).sort()).toEqual(phones.map((p) => p.endpoint).sort());
  expect(service.received.map((r) => r.phone)).not.toContain(demoted.endpoint);
  service.received.length = 0;
  const inB = await ask({ tenant: env.b });
  await run();
  expect(service.received.map((r) => [r.phone, r.message])).toEqual([[other.endpoint, { count: 1, approvalId: inB }]]);
  expect(inB).not.toBe(id);
  await s().removeMember(leaver.memberId, uid()); await s().removeMember(second.memberId, uid());
});

it("leaves out what is decided, expired, older than the alerts or the owner's own request", async () => {
  await ask({ at: START - 1 });
  await on();
  const decided = await ask(); await s().rejectApproval(decided, {}, uid());
  await ask({ expires: env.clk.now + 2000 }); await ask({ by: m.owner.userId });
  env.clk.add(1000);
  const last = await ask({ expires: env.clk.now + 60_000 });
  await run();
  expect([service.received.map((r) => r.ttl), got()]).toEqual([[59], [{ count: 1, approvalId: last }]]);
  // Another owner did not ask, so that phone hears of the first owner's request.
  const second = await env.addMember(env.a, "owner"); await on(undefined, s(second.userId));
  const own = await ask({ by: m.owner.userId }); env.clk.add(GAP);
  await run();
  expect(got()).toEqual([{ count: 1, approvalId: own }]);
  await s().removeMember(second.memberId, uid());
});

it("tries again only what the push service refused, three times in all", async () => {
  await on(); await ask();
  for (const [status, attempts] of [[429, 1], [503, 2], [403, 3]] as const) {
    service.next.push(status);
    expect(await run()).toMatchObject({ refused: 1, sent: 0 });
    expect(await states()).toEqual([`refused ${attempts}`]);
    expect(await run()).toMatchObject({ tenants: 0 }); // not before the gap
    env.clk.add(GAP);
  }
  expect([await run(), got(), reports.length]).toEqual([expect.objectContaining({ tenants: 0 }), [], 3]);
  const next = await ask(); service.next.push(429); await run(); env.clk.add(GAP);
  const joined = await ask(); await run();
  expect([got(), next === joined]).toEqual([[{ count: 2, approvalId: null }], false]);
  expect(JSON.stringify(reports)).not.toMatch(/fcm|https/);
});

it.each(["timeout", 500, 502, 504] as const)("never repeats an alert whose outcome is not known (%s)", async (answer) => {
  await on(); await ask(); service.next.push(answer);
  expect(await run()).toMatchObject({ unknown: 1, sent: 0 });
  env.clk.add(24 * HOUR);
  expect([await run(), got(), await states()]).toEqual([expect.objectContaining({ tenants: 0 }), [], ["sending 1"]]);
});

it("never repeats an alert when the worker dies between the claim and the answer", async () => {
  await on(); await ask();
  expect(await worker({ send: async () => { throw new Error("process gone"); } }).run()).toMatchObject({ errors: 1, sent: 0 });
  env.clk.add(GAP);
  expect([await run(), got()]).toEqual([expect.objectContaining({ tenants: 0 }), []]);
  // The claim is committed before the call: the push service can already see it.
  const seen: string[][] = []; await ask();
  await worker({ send: async () => { seen.push(await states()); return { outcome: "sent", status: 201 }; } }).run();
  expect(seen).toEqual([["sending 1", "sending 1"]]);
});

it("forgets a phone that its push service dropped, and starts fresh when it returns", async () => {
  const gone = await on(), stays = await on(); service.forget(gone.endpoint);
  await ask();
  expect(await run()).toMatchObject({ sent: 1, gone: 1 });
  expect((await s().getAlerts()).devices.map((d) => d.id)).toEqual([stays.id]);
  service.received.length = 0; env.clk.add(GAP);
  await on(gone.endpoint);
  expect(await run()).toMatchObject({ tenants: 0 });
});

it("keeps a phone that was turned off and on again while its alert was refused as gone", async () => {
  const phone = await on(), subscription = { endpoint: phone.endpoint, keys: phone.keys }; await ask();
  const again = worker({ send: async () => {
    await s().removeAlertDevice(phone.id, uid()); await s().addAlertDevice(subscription, uid());
    return { outcome: "gone", status: 410 };
  } });
  expect(await again.run()).toMatchObject({ gone: 1, errors: 0 });
  expect((await s().getAlerts()).devices.map((d) => d.id)).toEqual([phone.id]);
});

it("lets two workers at once send one alert between them", async () => {
  await on(); await on();
  for (let round = 0; round < 5; round += 1) {
    await ask(); await ask();
    const all = await Promise.all([run(), run(), run()]);
    expect([all.reduce((n, r) => n + r.sent, 0), all.reduce((n, r) => n + r.errors, 0), got()]).toEqual([2, 0, Array(2).fill({ count: 2, approvalId: null })]);
    env.clk.add(GAP);
  }
});

it("leaves a phone to the worker that holds it", async () => {
  await on(); await ask();
  const { db } = env.database, inner: unknown[] = [];
  const holding = { ...db, tenant: (async (t, work, o) => db.tenant(t, async (tx) => {
    const claimed = await work(tx);
    if (inner.length === 0) { await ask(); inner.push(await run()); }
    return claimed;
  }, o)) as typeof db.tenant };
  expect(await worker({ db: holding }).run()).toMatchObject({ sent: 1 });
  expect([inner, got().length]).toEqual([[expect.objectContaining({ tenants: 1, sent: 0, errors: 0 })], 1]);
});

it("sends nothing about an approval that is being decided, and does not wait for it", async () => {
  await on(); const deciding = await ask(), other = await ask();
  await asService(env.database.servicePool, async (tx) => {
    await tx.query("UPDATE approvals SET status='rejected', decided_by=$2, decided_at=$3 WHERE id=$1", [deciding, m.owner.userId, new Date(env.clk.now)]);
    expect(await run()).toMatchObject({ sent: 1, errors: 0 });
  });
  env.clk.add(GAP);
  expect([await run(), got()]).toEqual([expect.objectContaining({ tenants: 0 }), [{ count: 1, approvalId: other }]]);
});

it("calls only a known push service, follows no redirect, and says what an answer means", async () => {
  const calls: RequestInit[] = [], phone = service.phone();
  const answer = (status: number | Error) => createPushSender({ keys, clock: env.clk.clock, timeoutMs: 20, fetch: async (_url, init) => {
    calls.push(init); if (status instanceof Error) throw status; return new Response(null, { status });
  } })(phone, "{}", 60);
  const outcomes: unknown[] = [];
  for (const status of [201, 404, 410, 307, 401, 429, 503, 500, new Error("reset")]) outcomes.push((await answer(status)).outcome);
  expect(outcomes).toEqual(["sent", "gone", "gone", "refused", "refused", "refused", "refused", "unknown", "unknown"]);
  expect(calls.every((c) => c.redirect === "manual")).toBe(true);
  const silent = createPushSender({ keys, clock: env.clk.clock, timeoutMs: 20,
    fetch: (_url, init) => new Promise((_, no) => { init.signal!.addEventListener("abort", () => no(new Error("aborted"))); }) });
  expect(await silent(phone, "{}", 60)).toEqual({ outcome: "unknown", status: null });
  // Neither reaches the network: a host that is not a push service, and a key that is not a point of the curve.
  calls.length = 0;
  const send = createPushSender({ keys, clock: env.clk.clock, timeoutMs: 20, fetch: async (_url, init) => { calls.push(init); return new Response(null, { status: 201 }); } });
  for (const to of [{ ...phone, endpoint: "https://internal.example.com/x" }, { ...phone, keys: { ...phone.keys, p256dh: `BA${"A".repeat(85)}` } }])
    expect(await send(to, "{}", 60)).toEqual({ outcome: "refused", status: null });
  expect(calls).toEqual([]);
});

it("claims nothing it has no time to send, begins with the longest waiting company, and goes on after one fails", async () => {
  // The IDs alone would put them the other way round.
  const [first, second] = [env.a, env.b].sort().reverse() as [string, string], owner = { [env.a]: m.owner.userId, [env.b]: m.ownerB.userId };
  const longest = await on(undefined, s(owner[first], first)); env.clk.add(1000); await on(undefined, s(owner[second], second));
  await ask(); await ask({ tenant: env.b });
  const slow = createPushSender({ keys, clock: env.clk.clock, timeoutMs: 1000, fetch: async (u, i) => { env.clk.add(9500); return service.fetch(u, i); } });
  expect(await worker({ send: slow }).run()).toMatchObject({ tenants: 1, sent: 1, budgetSpent: true });
  expect(service.received.map((r) => r.phone)).toEqual([longest.endpoint]);
  expect(await run()).toMatchObject({ tenants: 1, sent: 1, budgetSpent: false });
  env.clk.add(GAP); await ask(); await ask({ tenant: env.b });
  const { db } = env.database, broken = { ...db, tenant: vi.fn(db.tenant).mockRejectedValueOnce(new Error("no connection")) } as typeof db;
  expect(await worker({ db: broken }).run()).toMatchObject({ tenants: 2, sent: 1, errors: 1 });
  expect(reports).toEqual([{ tenantId: expect.any(String), error: expect.any(Error) }]);
});
