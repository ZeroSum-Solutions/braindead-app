// Connections worker (C-3..C-18, A-2..A-5, B-1..B-11, E-1) against Postgres and FakeComposio.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { asService } from "@zs/db";
import { createTestDatabase, createTwoTenantFixture, type TestDatabase, type TwoTenantFixture } from "@zs/db/testing";
import { composioUserId, createComposioClient, createConnectionsWorker, type ConnectionsWorkerReport } from "../../src/index.js";
import { FakeComposio, fakeOrder } from "./fake-composio.js";
import { AUTH_CONFIG, CALLBACK_URL, ENV, NATIVE_TIER_STUB, T0, addMember, attemptOf, clearConnTables,
  exhaustOrgBudget, makeClock, makeWorker, newTenant, seedConnection, startAttempt, statusOf, type TestClock } from "./harness.js";

const HOUR = 3_600_000; const DAY = 24 * HOUR;
const LINK_RE = /POST \/connected_accounts\/link/; const COMPLETE_RE = /POST \/connected_accounts\/complete_auth/;
const EXEC_RE = /POST \/tools\/execute/; const PROXY_RE = /POST \/tools\/execute\/proxy$/;
const DEL_RE = /DELETE \/connected_accounts/; const GET_ACC_RE = /^GET \/connected_accounts\//;
const AUTH_ENV = { status: 200, json: { successful: false, error: "the store refused the token", data: { status_code: 401 } } };
const env = (status: number) => ({ error: { message: "x", status, request_id: "req_1" } });
const ref = (reason: string) => ({ outcome: "refused", reason });
const rc = (code: string) => ({ outcome: "refused", code });
const ec = (code: string) => ({ outcome: "error", code });

let db: TestDatabase; let fx: TwoTenantFixture; let fake: FakeComposio; let clock: TestClock;
let reports: ConnectionsWorkerReport[]; let worker: ReturnType<typeof makeWorker>;
let a: { tenantId: string; userId: string; memberId: string }; let b: { tenantId: string; userId: string; memberId: string };

const q = (sql: string, p?: unknown[]) => db.pool.query(sql, p);
const svc = (sql: string, p?: unknown[]) => fx.service((tx) => tx.query(sql, p));
const restoreBudget = () => q("DELETE FROM rate_limit_buckets");
const startA = (t = a) => startAttempt(worker, { tenantId: t.tenantId, createdBy: t.memberId });
const consentA = async (t = a) => { const s = await startA(t); return { ...s, uri: fake.consent(s.accountId) }; };
const comp = (attemptId: string, sessionUri: string | null, tenantId = a.tenantId) => worker.complete({ tenantId, attemptId, sessionUri });
const canc = (attemptId: string, tenantId = a.tenantId) => worker.cancel({ tenantId, attemptId });
const runO = (connectionId: string, args: Record<string, unknown> = {}, tenantId = a.tenantId) =>
  worker.run({ tenantId, connectionId, tool: "shopify_list_orders", arguments: args });
const disc = (connectionId: string, tenantId = a.tenantId) => worker.disconnect({ tenantId, connectionId });
const st = (id: string, tenantId = a.tenantId) => statusOf(fx, tenantId, id);
const att = (id: string, tenantId = a.tenantId) => fx.service(async (tx) => (await tx.query<{
  status: string; last_error_code: string | null; revoke_outcome: string | null;
  claimed_until: Date | null; session_presented_at: Date | null; external_account_id: string | null;
}>("SELECT status, last_error_code, revoke_outcome, claimed_until, session_presented_at, external_account_id " +
   "FROM connection_attempts WHERE tenant_id=$1 AND id=$2", [tenantId, id])).rows[0]!);
const conn = (id: string, tenantId = a.tenantId) => fx.service(async (tx) => (await tx.query<{
  revoke_outcome: string | null; claimed_until: Date | null; updated_at: Date;
}>("SELECT revoke_outcome, claimed_until, updated_at FROM connections WHERE tenant_id=$1 AND id=$2", [tenantId, id])).rows[0]!);
const seedAcc = (tenantId: string, id = `ca_${randomUUID().slice(0, 8)}`) => {
  fake.seed({ id, userId: composioUserId(ENV, tenantId), authConfigId: AUTH_CONFIG }); return id;
};
const live = async (t = a, status: "active" | "disconnecting" | "reauthorize" = "active") => { const accountId = seedAcc(t.tenantId);
  return { accountId, id: await seedConnection(fx, { tenantId: t.tenantId, memberId: t.memberId, accountId, status }) };
};
const linkIn = (over: Partial<Parameters<typeof worker.link>[0]> = {}) => ({
  tenantId: a.tenantId, toolkit: "shopify", attemptId: randomUUID(), connectionId: randomUUID(),
  shopDomain: "testshop.myshopify.com", createdBy: a.memberId, browserHash: "b".repeat(43), ...over, });
const custom = (o: { service?: Parameters<typeof createConnectionsWorker>[0]["service"]; timeoutMs?: number; passMs?: number;
  native?: Parameters<typeof createConnectionsWorker>[0]["native"] } = {}) => createConnectionsWorker({
  service: o.service ?? ((w) => asService(db.servicePool, w)),
  composio: createComposioClient({ apiKey: "test-key", baseUrl: "https://composio.test/api/v3.1",
    fetch: fake.fetch, timeoutMs: o.timeoutMs ?? 1500 }),
  clock, config: { env: ENV, callbackUrl: CALLBACK_URL, authConfigIds: { shopify: AUTH_CONFIG },
    ...(o.passMs ? { passMs: o.passMs } : {}) }, report: (e) => reports.push(e), ...(o.native ? { native: o.native } : {}), });
const proxyN = () => fake.callsTo(/\/execute\/proxy$/).length;

beforeAll(async () => { db = await createTestDatabase(); fx = await createTwoTenantFixture(db);
  a = { tenantId: fx.a.tenantId, ...(await addMember(fx, fx.a.tenantId, "owner")) };
  b = { tenantId: fx.b.tenantId, ...(await addMember(fx, fx.b.tenantId, "owner")) };
}, 120_000);
afterAll(async () => { await db?.close(); });
beforeEach(async () => { await clearConnTables(db); fake = new FakeComposio(); clock = makeClock(); reports = [];
  worker = makeWorker(db, fake, clock, {}, reports);
});

describe("link (C-3, C-4, C-5, C-17, C-18, B-7)", () => {
  it("refuses Shopify link with native tier on (beforeProvider), links when off, reports link_refused", async () => {
    expect([await custom({ native: NATIVE_TIER_STUB }).link(linkIn()), fake.calls.length,
      (await q("SELECT 1 FROM connection_attempts")).rowCount]).toEqual([{ ...rc("not_found"), beforeProvider: true }, 0, 0,]);
    expect([await worker.link(linkIn({ toolkit: "nope", shopDomain: "x.myshopify.com" })),
      await makeWorker(db, fake, clock, { authConfigIds: {} }).link(linkIn())]).toEqual([
      { ...rc("not_found"), beforeProvider: true }, { ...rc("not_found"), beforeProvider: true },]);
    await exhaustOrgBudget(db);
    expect([await worker.link(linkIn()),
      await custom({ service: async () => { throw Object.assign(new Error("down"), { code: "57P01" }); } }).link(linkIn()),
      fake.calls.length]).toMatchObject([{ ...rc("provider_rate_limited"), beforeProvider: true },
      { ...rc("provider_unavailable"), beforeProvider: true }, 0,]);
    await restoreBudget(); fake.override(LINK_RE, { status: 422, json: env(422), times: 1 });
    await worker.link(linkIn());
    expect([reports.filter((r) => r.kind === "link_refused"), fake.callsTo(/GET \/connected_accounts/).length,
      fake.callsTo(/DELETE/).length, (await q("SELECT 1 FROM connection_attempts")).rowCount]).toEqual([
      [{ kind: "link_refused", env: ENV, status: 422, errorClass: "provider_refused", requestId: "req_1" }], 0, 0, 0,]);
    const { attemptId, accountId, linked } = await startA(); const call = fake.callsTo(/connected_accounts\/link/).at(-1)!;
    expect([linked.outcome, call.apiKey, call.body, fake.accounts.get(accountId)?.userId,
      (await attemptOf(fx, a.tenantId, attemptId))?.status]).toEqual(["linked", "test-key",
      { auth_config_id: AUTH_CONFIG, user_id: `zsb:${ENV}:${a.tenantId}`, callback_url: CALLBACK_URL },
      composioUserId(ENV, a.tenantId), "started"]);
  });

  it.each([400, 401, 403, 404, 408, 409, 410, 422, 425, 429, 500, 502, 503, 504])(
    "Composio %i answer is never marked beforeProvider", async (status) => { for (const json of [env(status), {}, "text"]) {
        fake.override(LINK_RE, { status, json, times: 1 });
        const out = await worker.link(linkIn());
        expect([out.outcome, "beforeProvider" in out]).toEqual(["refused", false]); await restoreBudget();
      }
      expect(fake.callsTo(LINK_RE)).toHaveLength(3);
    });

  it("handles timeout, 429 cooldown, and orphan cleanup (B-7)", async () => {
    fake.override(LINK_RE, { hang: true, times: 1 });
    expect(await worker.link(linkIn())).toEqual(rc("provider_unavailable"));
    fake.override(LINK_RE, { status: 429, json: {}, times: 1 });
    expect(await worker.link(linkIn())).toEqual({ ...rc("provider_rate_limited"), retryAfterSeconds: 60 });
    const calls = fake.calls.length; const second = await worker.link(linkIn());
    expect([second.outcome === "refused" && second.retryAfterSeconds! > 0, fake.calls.length, reports.some((r) => r.kind === "cooldown")])
      .toEqual([true, calls, true]);
    await restoreBudget();
    expect([await worker.link(linkIn({ tenantId: randomUUID() })), [...fake.accounts.values()].filter((x) => !x.deleted).length])
      .toEqual([rc("provider_unavailable"), 0]);
    fake.seed({ id: "ca_orphan", userId: composioUserId(ENV, a.tenantId), status: "INITIATED" });
    fake.override(LINK_RE, { status: 201, json: { connected_account_id: "ca_orphan" }, times: 1 });
    expect([await worker.link(linkIn()), fake.accounts.get("ca_orphan")!.deleted]) .toEqual([rc("provider_unavailable"), true]);
    const first = await startA();
    fake.override(LINK_RE, { status: 201, times: 1, json: { link_token: "lt_x", redirect_url: "https://connect.composio.test/link/x",
      expires_at: "2026-11-06T12:00:00.000Z", connected_account_id: first.accountId } });
    expect([await worker.link(linkIn({ attemptId: first.attemptId })), fake.accounts.get(first.accountId)]).toMatchObject([
      rc("provider_unavailable"), { deleted: false, revoked: false },]);
    fake.override(DEL_RE, { status: 500, times: 1 });
    expect([await worker.link(linkIn({ tenantId: randomUUID() })), reports.find((r) => r.kind === "link_orphan")])
      .toMatchObject([rc("provider_unavailable"), { composioAccountId: [...fake.accounts.keys()].at(-1) }]);
  });

  it("B-7: failed compensating delete records cancelling attempt and pass finishes it", async () => {
    const connectionId = randomUUID(); const blocker = randomUUID();
    fake.gate = async (c) => { if (c.path === "/connected_accounts/link") await svc(
        "INSERT INTO connection_attempts (tenant_id,id,connection_id,toolkit,composio_account_id,auth_config_id,account_domain," +
        "created_by,browser_hash,status,expires_at,created_at,updated_at) " +
        "VALUES ($1,$2,$3,'shopify','ca_blocker',$4,'testshop.myshopify.com',$5,$6,'started',$7,$8,$8)",
        [a.tenantId, blocker, connectionId, AUTH_CONFIG, a.memberId, "b".repeat(43), new Date(T0 + 600_000), new Date(T0)]);
      if (c.method === "DELETE") await q("DELETE FROM connection_attempts WHERE id=$1", [blocker]);
    };
    fake.override(DEL_RE, { status: 500, times: 1 }); const attemptId = randomUUID();
    expect(await worker.link(linkIn({ attemptId, connectionId }))).toEqual(rc("provider_unavailable"));
    fake.gate = null; const accId = [...fake.accounts.keys()][0]!;
    expect([await att(attemptId), fake.accounts.get(accId)!.deleted, proxyN()]).toMatchObject([{ status: "cancelling" }, false, 0]);
    expect([(await worker.pass()).swept, fake.accounts.get(accId)!.deleted, proxyN(), (await att(attemptId)).status])
      .toEqual([1, true, 1, "cancelled"]);
  });
});

describe("complete (C-4, C-5, C-8, C-14, A-3, A-4, B-3, B-11)", () => {
  it("A-4: requires session presentation before status pickup; clears marker on definitive refusal", async () => {
    const s1 = await consentA(); fake.accounts.get(s1.accountId)!.status = "ACTIVE"; const c0 = fake.calls.length;
    expect([await comp(s1.attemptId, null), fake.calls.length, await att(s1.attemptId)])
      .toMatchObject([ref("not_connected"), c0, { status: "started", session_presented_at: null }]);
    for (const viaStatus of [true, false]) { const s = await consentA(); fake.loseNextCompleteAuth = true;
      expect(await comp(s.attemptId, s.uri)).toEqual(ref("provider_unavailable"));
      expect((await att(s.attemptId)).session_presented_at).not.toBeNull();
      expect(await comp(s.attemptId, viaStatus ? null : s.uri)).toMatchObject({ outcome: "verified", composioAccountId: s.accountId });
    }
    const s3 = await consentA(); fake.accounts.get(s3.accountId)!.status = "ACTIVE"; const g0 = fake.callsTo(GET_ACC_RE).length;
    expect([await comp(s3.attemptId, "session-made-up"), await att(s3.attemptId), await comp(s3.attemptId, null),
      fake.callsTo(GET_ACC_RE).length]).toMatchObject([ref("not_connected"), { status: "started", session_presented_at: null },
      ref("not_connected"), g0,]);
    for (const ans of [{ status: 400, json: { error: { message: "user mismatch" } } },
      { status: 200, json: { connected_account_id: "ca_someone_else", toolkit_slug: "shopify" } },
      { status: 200, json: { connected_account_id: "SAME", toolkit_slug: "gmail" } }]) {
      const s = await consentA(); fake.accounts.get(s.accountId)!.status = "ACTIVE";
      const json = (ans.json as { connected_account_id?: string }).connected_account_id === "SAME"
        ? { ...ans.json, connected_account_id: s.accountId } : ans.json;
      fake.override(COMPLETE_RE, { ...ans, json, times: 1 });
      expect([await comp(s.attemptId, s.uri), (await att(s.attemptId)).session_presented_at, await comp(s.attemptId, null)])
        .toEqual([ref("not_connected"), null, ref("not_connected")]);
    } });

  it("verifies identity, reloads without second redeem, releases pending lease, and maps all statuses", async () => {
    const s = await consentA();
    expect([await comp(s.attemptId, s.uri), fake.callsTo(/complete_auth/)[0]!.body,
      (fake.callsTo(/tools\/execute\/SHOPIFY_QUERY_SHOP/)[0]!.body as { arguments: unknown }).arguments,
      await att(s.attemptId), await comp(s.attemptId, s.uri), fake.callsTo(/complete_auth/).length]).toMatchObject([
      { outcome: "verified", composioAccountId: s.accountId, externalAccountId: "8812345",
        accountDomain: "testshop.myshopify.com", accountLabel: "Test Shop" },
      { session_uri: s.uri, user_id: composioUserId(ENV, a.tenantId) }, { fields: "id name myshopifyDomain" },
      { status: "verified", external_account_id: "8812345" }, { outcome: "verified" }, 1,]);
    const p = await consentA();
    fake.override(COMPLETE_RE, { json: { connected_account_id: p.accountId, toolkit_slug: "shopify" }, times: 1 });
    expect([await comp(p.attemptId, p.uri), (await att(p.attemptId)).claimed_until, await comp(p.attemptId, null)])
      .toEqual([{ outcome: "pending" }, null, { outcome: "pending" }]);
    const outcomes: Record<string, string> = {};
    for (const status of ["INITIATED", "INITIALIZING", "ACTIVE", "INACTIVE", "FAILED", "EXPIRED", "SOMETHING_NEW"]) {
      const m = await consentA(); fake.loseNextCompleteAuth = true; await comp(m.attemptId, m.uri);
      fake.accounts.get(m.accountId)!.status = status; const out = await comp(m.attemptId, null);
      outcomes[status] = out.outcome === "refused" ? `refused:${out.reason}` : out.outcome;
    }
    expect(outcomes).toEqual({ INITIATED: "pending", INITIALIZING: "pending", ACTIVE: "verified",
      INACTIVE: "refused:not_connected", FAILED: "refused:not_connected", EXPIRED: "refused:not_connected",
      SOMETHING_NEW: "refused:not_connected" });
  });

  it("blocks cross-tenant/replayed/swapped/mismatched sessions and A-4 fixation race", async () => {
    const one = await consentA(); const other = await startA(b);
    expect([await comp(other.attemptId, one.uri, b.tenantId), fake.accounts.get(one.accountId)?.status,
      (await attemptOf(fx, b.tenantId, other.attemptId))?.status]).toEqual([ref("not_connected"), "INITIATED", "started",]);
    const rep = await consentA(); fake.sessions.get(rep.uri)!.used = true;
    expect([await comp(rep.attemptId, rep.uri), fake.accounts.get(rep.accountId)?.status]) .toEqual([ref("not_connected"), "INITIATED"]);
    const two = await startA();
    expect([await comp(two.attemptId, one.uri), await att(two.attemptId), fake.accounts.get(one.accountId)!.status])
      .toMatchObject([ref("attempt_changed"), { status: "started", session_presented_at: null }, "ACTIVE"]);
    const unk = fake.seed({ id: "ca_not_in_any_attempt", userId: composioUserId(ENV, a.tenantId), status: "INITIATED" });
    expect(await comp(two.attemptId, fake.consent(unk.id))).toEqual(ref("not_connected"));
    let second: unknown;
    fake.gate = async (c) => { if (/complete_auth/.test(c.path)) { fake.gate = null; second = await comp(one.attemptId, "made-up-2"); } };
    expect([await comp(one.attemptId, "made-up-1"), second, await att(one.attemptId), await comp(one.attemptId, null)])
      .toMatchObject([ref("not_connected"), ref("rate_limited"),
        { status: "started", session_presented_at: null }, ref("not_connected")]);
    for (const change of [{ userId: composioUserId(ENV, b.tenantId) }, { toolkit: "gmail" }, { authConfigId: "ac_other" }]) {
      const m = await consentA(); Object.assign(fake.accounts.get(m.accountId)!, change);
      expect(await comp(m.attemptId, m.uri)).toEqual(ref("not_connected"));
    }
    const diff = await consentA(); fake.shops.set(diff.accountId, { id: "1", name: "Other Shop", domain: "othershop.myshopify.com" });
    expect([await comp(diff.attemptId, diff.uri), (await attemptOf(fx, a.tenantId, diff.attemptId))?.status])
      .toEqual([ref("not_connected"), "started"]);
  });

  it("handles B-11 key_refused, B-3 cooldown, expired/cancelled/confirmed attempts, budget, and A-3 races", async () => {
    for (const status of [401, 403, 410]) { const s = await consentA(); fake.accounts.get(s.accountId)!.status = "ACTIVE";
      fake.override(COMPLETE_RE, { status, json: {}, times: 1 });
      expect([await comp(s.attemptId, s.uri), await att(s.attemptId), await comp(s.attemptId, null)]).toMatchObject([
        ref("provider_unavailable"), { status: "started", session_presented_at: null }, ref("not_connected"),]);
    }
    expect(reports.filter((r) => r.kind === "key_refused")).toHaveLength(3);
    const rl = await consentA();
    fake.override(/POST \/tools\/execute\/SHOPIFY_QUERY_SHOP/, { status: 200,
      json: { successful: false, error: "slow down", data: { status_code: 429 } }, times: 1 });
    expect(await comp(rl.attemptId, rl.uri)).toEqual(ref("rate_limited"));
    const c0 = fake.calls.length;
    expect([reports.some((r) => r.kind === "cooldown"), await comp(rl.attemptId, rl.uri), fake.calls.length])
      .toEqual([true, ref("rate_limited"), c0]);
    await restoreBudget();
    const exp = await startA();
    expect(await comp(exp.attemptId, null, b.tenantId)).toEqual(ref("invalid_attempt"));
    clock.ms = T0 + 11 * 60_000; expect(await comp(exp.attemptId, null)).toEqual(ref("expired"));
    clock.ms = T0; await canc(exp.attemptId);
    expect(await comp(exp.attemptId, "session-x")).toEqual(ref("invalid_attempt"));
    const conf = await startA();
    await svc("UPDATE connection_attempts SET status='confirmed', external_account_id='8812345' WHERE id=$1", [conf.attemptId]);
    expect(await comp(conf.attemptId, null)).toEqual(ref("conflict"));
    const bud = await consentA(); await exhaustOrgBudget(db); const c1 = fake.calls.length;
    expect([await comp(bud.attemptId, bud.uri), fake.calls.length]).toEqual([ref("rate_limited"), c1]);
    await restoreBudget();
    const r1 = await consentA(); let cancelled: unknown;
    fake.override(/POST \/tools\/execute\/SHOPIFY_QUERY_SHOP/, { status: 200, times: 1, json: { successful: true, error: null,
      data: { shop: { id: "gid://shopify/Shop/8812345", name: "Test Shop", myshopifyDomain: "testshop.myshopify.com" } } } });
    fake.gate = async (c) => { if (c.path === "/tools/execute/SHOPIFY_QUERY_SHOP" && cancelled === undefined) {
        cancelled = null; cancelled = await canc(r1.attemptId);
      } };
    expect([await comp(r1.attemptId, r1.uri), cancelled, await att(r1.attemptId), fake.accounts.get(r1.accountId)!.deleted])
      .toMatchObject([ref("invalid_attempt"), { outcome: "cancelled", revokeFailed: false },
        { status: "cancelled", external_account_id: null }, true]);
    fake.gate = null; const r2 = await consentA();
    expect([await comp(r2.attemptId, r2.uri), await canc(r2.attemptId), (await att(r2.attemptId)).status])
      .toMatchObject([{ outcome: "verified" }, { outcome: "cancelled", revokeFailed: false }, "cancelled"]);
  });
});

describe("cancel (C-5, C-9, A-2, B-10)", () => {
  it("handles idempotency, overlap, mismatch, missing user, spent budget, owned attempt, and delete retry", async () => {
    const c1 = await startA();
    expect([await canc(c1.attemptId, b.tenantId), await canc(c1.attemptId), await canc(c1.attemptId),
      fake.accounts.get(c1.accountId), await att(c1.attemptId)]).toMatchObject([
      { outcome: "not_found" }, { outcome: "cancelled", revokeFailed: false }, { outcome: "cancelled", revokeFailed: false },
      { revoked: true, deleted: true }, { status: "cancelled", revoke_outcome: "revoked", claimed_until: null },]);
    const c2 = await startA(); const p0 = proxyN(); fake.override(PROXY_RE, { status: 500, times: 1 });
    let overlap: Awaited<ReturnType<typeof worker.cancel>> | null | undefined;
    fake.gate = async (c) => {
      if (c.path.endsWith("/tools/execute/proxy") && overlap === undefined) { overlap = null; overlap = await canc(c2.attemptId); } };
    expect(await canc(c2.attemptId)).toEqual({ outcome: "cancelled", revokeFailed: true }); fake.gate = null;
    expect([overlap?.outcome === "refused" && overlap.code === "in_progress" && overlap.retryAfterSeconds! > 0,
      proxyN() - p0, fake.accounts.get(c2.accountId)!.deleted, await canc(c2.attemptId)])
      .toEqual([true, 1, true, { outcome: "cancelled", revokeFailed: true }]);
    const c3 = await startA(); fake.accounts.get(c3.accountId)!.userId = composioUserId(ENV, b.tenantId);
    expect([await canc(c3.attemptId), await canc(c3.attemptId), reports.some((r) => r.kind === "account_mismatch"),
      fake.accounts.get(c3.accountId), await att(c3.attemptId)]).toMatchObject([
      rc("account_mismatch"), { outcome: "cancelled", revokeFailed: true }, true,
      { deleted: false, revoked: false }, { status: "cancelled", last_error_code: "account_mismatch" },]);
    const c4 = await startA(); (fake.accounts.get(c4.accountId) as unknown as { userId: string | null }).userId = null;
    expect([await canc(c4.attemptId), fake.accounts.get(c4.accountId), await att(c4.attemptId)]).toMatchObject([
      { outcome: "cancelled", revokeFailed: true }, { deleted: false, revoked: false }, { status: "cancelling", claimed_until: null },]);
    const c5 = await consentA(); await exhaustOrgBudget(db); const out5 = await canc(c5.attemptId);
    expect([out5.outcome === "refused" && out5.code === "provider_rate_limited" && out5.retryAfterSeconds! > 0,
      await att(c5.attemptId), await comp(c5.attemptId, c5.uri)]).toMatchObject([
      true, { status: "cancelling", claimed_until: null }, ref("invalid_attempt"),]);
    await restoreBudget();
    expect([await canc(c5.attemptId), fake.accounts.get(c5.accountId)!.deleted])
      .toEqual([{ outcome: "cancelled", revokeFailed: false }, true]);
    const c6 = await startA();
    await seedConnection(fx, { tenantId: a.tenantId, memberId: a.memberId, id: c6.connectionId, accountId: c6.accountId });
    expect([await canc(c6.attemptId), fake.accounts.get(c6.accountId)!.deleted, (await attemptOf(fx, a.tenantId, c6.attemptId))?.status])
      .toEqual([{ outcome: "not_found" }, false, "swept"]);
    await q("DELETE FROM connection_attempts WHERE id=$1", [c4.attemptId]);
    await q("DELETE FROM connections WHERE id=$1", [c6.connectionId]);
    const c7 = await startA(); const p7 = proxyN(); fake.override(DEL_RE, { status: 500, times: 1 });
    await expect(canc(c7.attemptId)).rejects.toThrow();
    expect([await att(c7.attemptId), (await worker.pass()).swept, fake.accounts.get(c7.accountId)!.deleted, proxyN() - p7,
      (await attemptOf(fx, a.tenantId, c7.attemptId))?.status]).toMatchObject([
      { status: "cancelling", last_error_code: "delete_failed", claimed_until: null }, 1, true, 1, "cancelled",]);
  });
});

describe("run (C-6, C-8, C-10, C-12, A-5, B-2, B-3, B-9)", () => {
  it("enforces envelope, projection, redaction, bad inputs, 403/401/key_refused, races, cooldowns, size cap/trim", async () => {
    const { id, accountId } = await live(); const out = await runO(id, { limit: 2 });
    const exec = fake.callsTo(/tools\/execute\/SHOPIFY_GET_ORDERS_WITH_FILTERS/)[0]!;
    expect([Object.keys(exec.body as object).sort(), exec.body,
      /should-not-leak|SKU-1|secret-vendor|\+15555550100|note_attributes|default_address/.test(JSON.stringify(out)), out])
      .toMatchObject([["arguments", "connected_account_id", "user_id", "version"],
        { connected_account_id: accountId, user_id: composioUserId(ENV, a.tenantId), version: "20261104_00" }, false,
        { outcome: "ok", truncated: false, data: { orders: [{ id: "1001" }, { id: "1002" }] } }]);
    await worker.run({ tenantId: a.tenantId, connectionId: id, tool: "shopify_get_order", arguments: { orderId: "1001" } });
    expect([JSON.stringify(reports).includes("shopify_get_order"), /1001|Ada/.test(JSON.stringify(reports))]).toEqual([true, false]);
    const before = fake.calls.length;
    for (const args of [{ connected_account_id: "ca_x" }, { user_id: "u" }, { version: "latest" }, { custom_auth_params: {} },
      { arguments: {} }, { extra: 1 }, { limit: 999 }]) { expect(await runO(id, args)).toEqual(ec("invalid_arguments"));
    }
    expect([await worker.run({ tenantId: a.tenantId, connectionId: id, tool: "shopify_delete_everything", arguments: {} }),
      await worker.run({ tenantId: a.tenantId, connectionId: id, tool: "shopify_get_order", arguments: { orderId: "12; DROP" } }),
      await runO(id, {}, b.tenantId), await runO((await live(b, "reauthorize")).id, {}, b.tenantId), fake.calls.length]).toEqual([
      ec("not_found"), ec("invalid_arguments"), ec("not_found"), ec("connection_needs_reconnect"), before,]);
    await svc("UPDATE connections SET status='disconnecting' WHERE id=$1", [id]);
    expect(await runO(id)).toEqual(ec("not_found"));
    await q("DELETE FROM connections");

    const { id: pId, accountId: pAcc } = await live();
    fake.override(EXEC_RE, { status: 200, json: { successful: false, error: "boom: secret-detail-123", data: {} }, times: 1 });
    expect([await runO(pId), JSON.stringify(reports).includes("secret-detail-123")]) .toEqual([ec("provider_unavailable"), false]);
    fake.override(EXEC_RE, { status: 200, json: { successful: false, error: "401 Unauthorized: forbidden", data: null }, times: 1 });
    expect([await runO(pId), (await st(pId)).status]).toEqual([ec("provider_unavailable"), "active"]);
    fake.override(EXEC_RE, { status: 200, times: 1,
      json: { successful: false, error: "protected customer data", data: { status_code: 403 } } });
    expect([await runO(pId), await st(pId), JSON.stringify(reports).includes("protected customer data"),
      reports.some((r) => (r as { kind?: string }).kind === "reauthorize")]).toMatchObject([ec("provider_permission_denied"),
      { status: "active", reauthorize_reason: null, last_error_code: "provider_permission_denied" }, false, false,]);
    await q("UPDATE connections SET last_checked_at=$1 WHERE id=$2", [new Date(T0 - 2 * DAY), pId]); await worker.pass();
    await q("UPDATE connections SET last_checked_at=$1 WHERE id=$2", [new Date(T0 - 2 * DAY), pId]);
    fake.override(new RegExp(`GET /connected_accounts/${pAcc}`), { status: 500, times: 1 }); await worker.pass();
    fake.override(EXEC_RE, { status: 200, json: { successful: true, data: { unrelated: "x" } }, times: 1 });
    expect([await runO(pId), (await st(pId)).last_error_code, await runO(pId), (await st(pId)).last_error_code])
      .toMatchObject([ec("provider_unavailable"), "provider_permission_denied", { outcome: "ok" }, null]);
    fake.override(EXEC_RE, { status: 200, json: { successful: false, error: "x", data: { status_code: 403 } }, times: 1 });
    await runO(pId); fake.override(EXEC_RE, AUTH_ENV);
    expect([await runO(pId), await st(pId)]).toMatchObject([ec("connection_needs_reconnect"),
      { status: "reauthorize", reauthorize_reason: "auth_error", last_error_code: null }]);
    const c0 = fake.calls.length;
    expect([await runO(pId), fake.calls.length]).toEqual([ec("connection_needs_reconnect"), c0]);
    for (const status of [401, 403]) {
      fake.clearOverrides(); const k = await live(b); fake.override(EXEC_RE, { status, json: {}, times: 1 });
      expect([await runO(k.id, {}, b.tenantId), await st(k.id, b.tenantId)])
        .toMatchObject([ec("provider_unavailable"), { status: "active", reauthorize_reason: null }]);
      await q("DELETE FROM connections WHERE id=$1", [k.id]);
    }
    expect(reports.filter((r) => r.kind === "key_refused")).toHaveLength(2);
    await q("DELETE FROM connections");

    const r1 = await live();
    fake.gate = async (c) => { if (c.path.startsWith("/tools/execute/")) await svc(
        "UPDATE connections SET status='reauthorize', reauthorize_reason='provider_status' WHERE id=$1", [r1.id]);
    };
    fake.override(EXEC_RE, AUTH_ENV);
    expect([await runO(r1.id), await st(r1.id)]).toMatchObject([ec("connection_needs_reconnect"),
      { status: "reauthorize", reauthorize_reason: "auth_error" }]);
    fake.clearOverrides(); const r2 = await live(b);
    fake.gate = async (c) => {
      if (c.path.startsWith("/tools/execute/")) await svc("UPDATE connections SET status='disconnecting' WHERE id=$1", [r2.id]);
    };
    expect(await runO(r2.id, {}, b.tenantId)).toEqual(ec("not_found"));
    fake.gate = null; await q("DELETE FROM connections");
    const ord0 = fake.callsTo(/tools\/execute\/SHOPIFY_GET_ORDERS/).length;
    for (const change of [{ status: "INACTIVE" }, { userId: composioUserId(ENV, b.tenantId) }, { authConfigId: "ac_other" }]) {
      const m = await live(); Object.assign(fake.accounts.get(m.accountId)!, change);
      expect([await runO(m.id), await st(m.id)]).toMatchObject([ec("connection_needs_reconnect"),
        { status: "reauthorize", reauthorize_reason: "provider_status" }]);
      await q("DELETE FROM connections WHERE id=$1", [m.id]);
    }
    expect(fake.callsTo(/tools\/execute\/SHOPIFY_GET_ORDERS/).length - ord0).toBe(0);
    const { id: tid } = await live();
    for (const ov of [{ status: 200, json: { successful: false, error: "slow down", data: { status_code: 429 } }, times: 1 },
      { status: 429, json: {}, times: 1 }]) { fake.override(EXEC_RE, ov);
      expect(await runO(tid)).toEqual({ ...ec("provider_rate_limited"), retryAfterSeconds: 60 });
      const cb0 = fake.calls.length;
      expect([await runO(tid), fake.calls.length]).toMatchObject([ec("provider_rate_limited"), cb0]);
      await restoreBudget();
    }
    await exhaustOrgBudget(db); const cb1 = fake.calls.length;
    expect([reports.some((r) => r.kind === "cooldown"), await runO(tid), fake.calls.length])
      .toMatchObject([true, ec("provider_rate_limited"), cb1]);
    await restoreBudget(); fake.override(EXEC_RE, { bytes: 2 * 1024 * 1024, times: 1 });
    expect(await runO(tid)).toEqual(ec("provider_unavailable"));
    fake.orders = Array.from({ length: 50 }, (_, i) => fakeOrder(2000 + i, {
      line_items: Array.from({ length: 40 }, (_, n) => ({ title: "x".repeat(200), quantity: n, price: "1.00" })) }));
    const trim = await runO(tid);
    expect(trim.outcome === "ok" && trim.truncated && Buffer.byteLength(JSON.stringify(trim.data)) <= 64 * 1024).toBe(true);
  });
});

describe("disconnect (C-12, C-13, C-17, A-2, B-1, B-5)", () => {
  it("uninstalls via fixed proxy in order, skips when shared, handles bad answers/404/429/B-1/A-2/leases/pool-of-1", async () => {
    const { id, accountId } = await live(a, "disconnecting");
    expect([await disc(id), fake.callsTo(PROXY_RE)[0]!.body,
      fake.calls.map((c) => `${c.method} ${c.path}`).filter((e) => !e.includes("/tools/execute/SHOPIFY")),
      await st(id), await conn(id), await disc(id)]).toMatchObject([{ outcome: "disconnected" },
      { connected_account_id: accountId, user_id: composioUserId(ENV, a.tenantId), method: "POST", endpoint: "/graphql.json",
        body: { query: "mutation { appUninstall { app { id } userErrors { field message } } }" } },
      [`GET /connected_accounts/${accountId}`, "POST /tools/execute/proxy", `DELETE /connected_accounts/${accountId}`],
      { status: "disconnected", account_label: null, last_error_code: null }, { revoke_outcome: "revoked", claimed_until: null },
      { outcome: "disconnected" },]);
    const bLive = await live(b); const sh = await live(a, "disconnecting"); const p0 = proxyN();
    const att1 = await startA();
    expect([await disc(sh.id), fake.accounts.get(sh.accountId)!.deleted, (await conn(sh.id)).revoke_outcome,
      await canc(att1.attemptId), fake.accounts.get(att1.accountId)!.deleted, proxyN() - p0])
      .toEqual([{ outcome: "disconnected" }, true, null, { outcome: "cancelled", revokeFailed: false }, true, 0]);
    await q("DELETE FROM connections WHERE id=$1", [bLive.id]);

    for (const [status, json] of [[200, { status: 401, data: { errors: "[API] Invalid API key" } }],
      [200, { status: 200, data: { errors: [{ message: "Access denied" }] } }],
      [200, { status: 200, data: { data: { appUninstall: { app: null, userErrors: [{ field: null, message: "nope" }] } } } }],
      [200, { status: 200 }], [200, { nonsense: true }], [500, {}]] as [number, unknown][]) {
      fake.clearOverrides(); const x = await live(a, "disconnecting"); fake.override(PROXY_RE, { status, json, times: 1 });
      expect([await disc(x.id), fake.accounts.get(x.accountId)!.deleted, (await conn(x.id)).revoke_outcome,
        (await st(x.id)).last_error_code]).toEqual([{ outcome: "disconnected" }, true, "failed", "revoke_failed"]);
    }
    const gone = await live(a, "disconnecting"); fake.override(PROXY_RE, { status: 404, times: 1 });
    expect([await disc(gone.id), (await conn(gone.id)).revoke_outcome]).toEqual([{ outcome: "disconnected" }, "revoked"]);
    for (const ov of [{ status: 429, times: 1 }, { status: 200, json: { status: 429, data: {} }, times: 1 }]) {
      fake.clearOverrides(); await restoreBudget(); const x = await live(a, "disconnecting"); fake.override(PROXY_RE, ov);
      expect([await disc(x.id), (await conn(x.id)).revoke_outcome, reports.some((r) => r.kind === "cooldown")])
        .toEqual([{ outcome: "pending" }, null, true]);
      await restoreBudget();
      expect([await disc(x.id), (await conn(x.id)).revoke_outcome]).toEqual([{ outcome: "disconnected" }, "revoked"]);
    }
    for (const mode of ["failed", "revoked"] as const) { const pm = proxyN(); const x = await live(a, "disconnecting");
      if (mode === "failed") fake.override(PROXY_RE, { status: 500, times: 1 });
      fake.override(DEL_RE, { status: 500, times: 1 }); expect(await disc(x.id)).toEqual({ outcome: "pending" });
      if (mode === "revoked") {
        await exhaustOrgBudget(db); expect(await disc(x.id)).toEqual({ outcome: "pending" }); await restoreBudget();
      }
      expect([await conn(x.id), await disc(x.id), proxyN() - pm, fake.accounts.get(x.accountId)!.deleted])
        .toMatchObject([{ revoke_outcome: mode, claimed_until: null }, { outcome: "disconnected" }, 1, true]);
    }
    for (const change of [{ userId: composioUserId(ENV, b.tenantId) }, { authConfigId: "ac_other" }, { toolkit: "gmail" }]) {
      const x = await live(a, "disconnecting"); Object.assign(fake.accounts.get(x.accountId)!, change);
      expect([await disc(x.id), fake.accounts.get(x.accountId), (await st(x.id)).last_error_code])
        .toMatchObject([{ outcome: "disconnected" }, { revoked: false, deleted: false }, "account_mismatch"]);
    }
    expect(reports.filter((r) => r.kind === "account_mismatch")).toHaveLength(3);
    const unc = await live(a, "disconnecting"); const unconf = makeWorker(db, fake, clock, { authConfigIds: {} }, reports);
    const c0 = fake.calls.length;
    expect([await unconf.disconnect({ tenantId: a.tenantId, connectionId: unc.id }), (await unconf.pass()).disconnected,
      fake.calls.length, await st(unc.id), reports.some((r) => r.kind === "disconnect_retry" && r.code === "not_configured"),
      await disc(unc.id)]).toMatchObject([{ outcome: "pending" }, 0, c0,
      { status: "disconnecting", last_error_code: "not_configured" }, true, { outcome: "disconnected" }]);
    const lease = await live(a, "disconnecting"); expect(await disc(lease.id, b.tenantId)).toEqual({ outcome: "not_found" });
    await svc("UPDATE connections SET claimed_until=$2 WHERE id=$1", [lease.id, new Date(T0 + 30_000)]);
    const c1 = fake.calls.length; expect([await disc(lease.id), fake.calls.length]).toEqual([{ outcome: "pending" }, c1]);
    clock.ms = T0 + 31_000; fake.override(DEL_RE, { status: 500, times: 1 });
    expect([await disc(lease.id), (await st(lease.id)).last_error_code, (await worker.pass()).disconnected,
      fake.accounts.get(lease.accountId)!.deleted, await disc((await live(b)).id, b.tenantId)])
      .toEqual([{ outcome: "pending" }, "delete_failed", 1, true, { outcome: "not_found" }]);
    const d1 = await live(a, "disconnecting");
    const Pool = db.servicePool.constructor as new (cfg: object) => typeof db.servicePool;
    const single = new Pool({ ...(db.servicePool as unknown as { options: object }).options, max: 1 });
    try { const one = custom({ service: (w) => asService(single, w) });
      fake.gate = async () => { await asService(single, (tx) => tx.query("SELECT 1")); };
      expect(await one.disconnect({ tenantId: a.tenantId, connectionId: d1.id })).toEqual({ outcome: "disconnected" });
      const t = await newTenant(fx);
      await seedConnection(fx, { tenantId: t.tenantId, memberId: t.memberId, accountId: seedAcc(t.tenantId),
        lastChecked: new Date(T0 - 2 * DAY) });
      expect(await one.pass()).toMatchObject({ checked: 1, stopped: null });
    } finally { fake.gate = null; await single.end(); } });
});

describe("the pass (C-8, C-9, C-12, B-2, B-4, B-8, E-1)", () => {
  it("sweeps expired attempts after 1h, skips owned, handles 404/mismatch/unverified/delete-fail", async () => {
    const s1 = await startA(); const bystander = seedAcc(a.tenantId, "ca_bystander");
    const gone = await startA(); fake.accounts.get(gone.accountId)!.deleted = true;
    const foreign = await startA(); fake.accounts.get(foreign.accountId)!.userId = composioUserId(ENV, b.tenantId);
    const unv = await startA(); (fake.accounts.get(unv.accountId) as unknown as { userId: string | null }).userId = null;
    clock.ms = T0 + 10 * 60_000 + HOUR - 1000; expect((await worker.pass()).swept).toBe(0);
    clock.ms = T0 + 10 * 60_000 + HOUR + 1000; expect((await worker.pass()).swept).toBe(3);
    const owned = await startA();
    await seedConnection(fx, { tenantId: a.tenantId, memberId: a.memberId, id: owned.connectionId,
      accountId: owned.accountId, lastChecked: new Date(T0 + 2 * HOUR) });
    await svc("UPDATE connection_attempts SET expires_at=$2 WHERE id=$1", [owned.attemptId, new Date(T0)]);
    expect((await worker.pass()).swept).toBe(0);
    expect([fake.accounts.get(s1.accountId), fake.accounts.get(bystander)!.deleted, fake.accounts.get(owned.accountId)!.deleted,
      (await attemptOf(fx, a.tenantId, owned.attemptId))?.status, (await attemptOf(fx, a.tenantId, gone.attemptId))?.status,
      fake.accounts.get(foreign.accountId), await att(s1.attemptId), await att(foreign.attemptId), await att(unv.attemptId),
      reports.some((r) => r.kind === "sweep_failed" && r.code === "account_unverified")]).toMatchObject([
      { revoked: true, deleted: true }, false, false, "swept", "swept", { deleted: false, revoked: false },
      { status: "swept", claimed_until: null }, { status: "swept", last_error_code: "account_mismatch" },
      { status: "started", claimed_until: null }, true,]);
    expect(reports).toContainEqual({ kind: "account_mismatch", tenantId: a.tenantId, attemptId: foreign.attemptId });
    clock.ms += DAY;
    expect([(await worker.pass()).swept, (await att(unv.attemptId)).last_error_code, fake.accounts.get(unv.accountId)!.deleted])
      .toEqual([1, "account_unverified", false]);
    const retry = await startA(); clock.ms += 2 * HOUR; fake.override(DEL_RE, { status: 500, times: 1 });
    expect([(await worker.pass()).swept, (await att(retry.attemptId)).last_error_code, (await worker.pass()).swept])
      .toEqual([0, "delete_failed", 1]);
  });

  it("checks health statuses, unconfigured toolkits, transient codes, sibling guard, E-1 races, and pass limits", async () => {
    const stale = new Date(T0 - 2 * DAY); const c = await newTenant(fx); const accA = seedAcc(a.tenantId);
    const act = await seedConnection(fx, { tenantId: a.tenantId, memberId: a.memberId, accountId: accA,
      lastChecked: stale, errorCode: "provider_unavailable" });
    const prov = await seedConnection(fx, { tenantId: b.tenantId, memberId: b.memberId, accountId: seedAcc(b.tenantId),
      status: "reauthorize", reason: "provider_status", lastChecked: stale });
    const auth = await seedConnection(fx, { tenantId: c.tenantId, memberId: c.memberId, accountId: seedAcc(c.tenantId),
      status: "reauthorize", reason: "auth_error", lastChecked: stale, errorCode: "provider_unavailable" });
    const gmail = await seedConnection(fx, { tenantId: a.tenantId, memberId: a.memberId, accountId: seedAcc(a.tenantId),
      toolkit: "gmail", lastChecked: new Date(T0 - 3 * DAY) });
    fake.accounts.get(accA)!.status = "INACTIVE"; clock.ms = T0 + 1000;
    expect([await worker.pass(), fake.callsTo(GET_ACC_RE).length, await st(act), await st(prov, b.tenantId),
      await st(auth, c.tenantId), await st(gmail)]).toMatchObject([{ checked: 4, stopped: null }, 3,
      { status: "reauthorize", reauthorize_reason: "provider_status" }, { status: "active", reauthorize_reason: null },
      { status: "reauthorize", reauthorize_reason: "auth_error", last_error_code: "provider_unavailable",
        last_checked_at: new Date(T0 + 1000) }, { status: "active", last_error_code: "not_configured" }]);
    const d = await newTenant(fx);
    const tid = await seedConnection(fx, { tenantId: d.tenantId, memberId: d.memberId, accountId: seedAcc(d.tenantId),
      lastChecked: stale, errorCode: "provider_unavailable" });
    await svc("UPDATE connections SET last_checked_at=$2 WHERE id<>$1", [tid, new Date(T0 + 1000)]);
    clock.ms = T0 + 2000; await worker.pass();
    expect([await st(tid, d.tenantId), (await conn(tid, d.tenantId)).updated_at])
      .toMatchObject([{ status: "active", last_error_code: null }, new Date(T0 + 2000)]);
    await svc("UPDATE connections SET last_checked_at=$2 WHERE id=$1", [tid, stale]);
    fake.override(GET_ACC_RE, { status: 503, times: 1 }); clock.ms = T0 + 3000; await worker.pass();
    expect([await st(tid, d.tenantId), (await conn(tid, d.tenantId)).updated_at])
      .toMatchObject([{ status: "active", last_error_code: "provider_unavailable" }, new Date(T0 + 3000)]);
    const e = await newTenant(fx);
    await seedConnection(fx, { tenantId: e.tenantId, memberId: e.memberId, accountId: seedAcc(e.tenantId),
      toolkit: "gmail", lastChecked: new Date(T0 - 4 * DAY) });
    await svc("UPDATE connections SET last_checked_at=$2 WHERE id=$1", [tid, new Date(T0 - 3 * DAY)]);
    expect(await makeWorker(db, fake, clock, { passMaxCalls: 1 }, reports).pass()).toMatchObject({ checked: 2, stopped: null });
    const f = await newTenant(fx);
    expect(await seedConnection(fx, { tenantId: f.tenantId, memberId: f.memberId, accountId: seedAcc(f.tenantId),
      status: "disconnecting", lastChecked: stale }).catch(() => null)).not.toBeNull();
    const sib = await seedConnection(fx, { tenantId: f.tenantId, memberId: f.memberId, accountId: seedAcc(f.tenantId),
      status: "reauthorize", reason: "provider_status", lastChecked: stale }).catch(() => null);
    if (sib !== null) { await worker.pass(); expect((await st(sib, f.tenantId)).status).toBe("reauthorize"); }

    // E-1 all four races.
    await q("DELETE FROM connections"); reports.length = 0; fake.clearOverrides(); clock.ms = T0;
    const c1 = await live(); await svc("UPDATE connections SET last_checked_at=$2 WHERE id=$1", [c1.id, stale]);
    let ran: unknown; fake.override(EXEC_RE, AUTH_ENV);
    fake.gate = async (x) => { if (x.method === "GET" && ran === undefined) { ran = null; ran = await runO(c1.id); } };
    expect([(await worker.pass()).checked, ran, await st(c1.id)]).toMatchObject([1,
      ec("connection_needs_reconnect"), { status: "reauthorize", reauthorize_reason: "auth_error" }]);
    await q("DELETE FROM connections"); reports.length = 0;
    const c2 = await live(); await svc("UPDATE connections SET last_checked_at=$2 WHERE id=$1", [c2.id, stale]);
    let res!: () => void; const held = new Promise<void>((r) => { res = r; }); let passed: Promise<unknown> | undefined;
    fake.gate = async (x) => { if (x.path.startsWith("/tools/execute/") && !passed) {
      fake.accounts.get(c2.accountId)!.status = "INACTIVE"; passed = worker.pass().then(res); await held; } };
    expect([await runO(c2.id), reports.filter((r) => r.kind === "reauthorize").map((r) => r.kind === "reauthorize" && r.reason)])
      .toEqual([ec("connection_needs_reconnect"), ["provider_status", "auth_error"]]);
    fake.gate = null; fake.accounts.get(c2.accountId)!.status = "ACTIVE";
    await svc("UPDATE connections SET last_checked_at=$2 WHERE id=$1", [c2.id, stale]); await worker.pass();
    expect(await st(c2.id)).toMatchObject({ status: "reauthorize", reauthorize_reason: "auth_error" });
    await q("DELETE FROM connections"); fake.clearOverrides();
    const c3 = await live(); await svc("UPDATE connections SET last_checked_at=$2 WHERE id=$1", [c3.id, stale]);
    fake.accounts.get(c3.accountId)!.status = "INACTIVE"; let moved = false;
    fake.gate = async (x) => { if (x.method === "GET" && !moved) { moved = true;
      await svc("UPDATE connections SET status='disconnecting', updated_at=$2 WHERE id=$1", [c3.id, new Date(T0)]); } };
    expect([await worker.pass(), await st(c3.id)]).toMatchObject([{ checked: 1, disconnected: 0 },
      { status: "disconnecting", reauthorize_reason: null }]);
    fake.gate = null; expect([(await worker.pass()).disconnected, (await st(c3.id)).status]).toEqual([1, "disconnected"]);
    const c4 = await live(b, "disconnecting"); fake.accounts.get(c4.accountId)!.status = "INACTIVE";
    await svc("UPDATE connections SET last_checked_at=$2 WHERE id=$1", [c4.id, stale]);
    let p4: unknown; const p0 = proxyN(); const d0 = fake.callsTo(/^DELETE /).length;
    fake.gate = async (x) => { if (x.method === "GET" && p4 === undefined) { p4 = null; p4 = await worker.pass(); } };
    expect([await disc(c4.id, b.tenantId), p4, proxyN() - p0, fake.callsTo(/^DELETE /).length - d0,
      await st(c4.id, b.tenantId)]).toMatchObject([{ outcome: "disconnected" }, { checked: 0, disconnected: 0 }, 1, 1,
      { status: "disconnected", reauthorize_reason: null, last_error_code: null }]);
  });

  it("enforces pass call/time/budget limits, nonce cleanup, deadline (C-9), passMs<=25s (B-4), concurrency, stale stats", async () => {
    const stale = new Date(T0 - 2 * DAY);
    const seed = async (offsetMs = 0) => { const t = await newTenant(fx);
      await seedConnection(fx, { tenantId: t.tenantId, memberId: t.memberId, accountId: seedAcc(t.tenantId),
        lastChecked: new Date(stale.getTime() + offsetMs) }); };
    for (let i = 0; i < 4; i++) await seed();
    const jti = "old-jti-0123456789abcdef"; await worker.takeNonce(jti, new Date(T0 - 1000));
    expect([await makeWorker(db, fake, clock, { passMaxCalls: 2 }, reports).pass(),
      (await svc("SELECT count(*)::int AS n FROM connector_request_nonces WHERE jti=$1", [jti])).rows[0]!.n,
      (await q("SELECT count(*)::int AS n FROM connections WHERE claimed_until IS NOT NULL")).rows[0].n])
      .toMatchObject([{ stopped: "calls", composioCalls: 2 }, 0, 0]);
    await q("UPDATE connections SET last_checked_at=$1", [stale]);
    const slow = new FakeComposio(); for (const x of fake.accounts.values()) slow.accounts.set(x.id, x);
    slow.gate = async () => { clock.ms += 30_000; };
    expect((await makeWorker(db, slow, clock, { passMs: 20_000 }, reports).pass()).stopped).toBe("time");
    clock.ms = T0; await exhaustOrgBudget(db);
    expect((await makeWorker(db, fake, clock, {}, reports).pass()).stopped).toBe("budget");
    await restoreBudget(); expect(() => makeWorker(db, fake, clock, { passMs: 40_000 })).toThrow();
    expect(worker.config.passMs).toBeLessThanOrEqual(25_000);
    await q("UPDATE connections SET last_checked_at=$1", [stale]); fake.calls.length = 0;
    const [p1, p2] = await Promise.all([worker.pass(), makeWorker(db, fake, clock, {}, reports).pass()]);
    expect([p1.checked + p2.checked, fake.callsTo(GET_ACC_RE).length]).toEqual([4, 4]);
    await q("DELETE FROM connections"); fake.calls.length = 0; await q("ALTER TABLE connections SET (autovacuum_enabled = false)");
    try { await seed(0); await q("ANALYZE connections"); for (let i = 1; i < 4; i++) await seed(i * 60_000);
      expect([(await worker.pass()).checked, fake.callsTo(GET_ACC_RE).length,
        (await q("SELECT count(*)::int AS n FROM connections WHERE claimed_until IS NOT NULL")).rows[0].n]).toEqual([4, 4, 0]);
    } finally { await q("ALTER TABLE connections RESET (autovacuum_enabled)"); }
    await q("DELETE FROM connections"); await seed(); fake.override(GET_ACC_RE, { hang: true }); const began = Date.now();
    const out = await custom({ timeoutMs: 60_000, passMs: 300 }).pass();
    expect([Date.now() - began < 5000, out, (await q("SELECT last_error_code FROM connections")).rows[0].last_error_code]).toMatchObject([
      true, { checked: 1, composioCalls: 1 }, "provider_unavailable",]);
  });
});

describe("nonces (C-3)", () => {
  it("records a request id once", async () => {
    const jti = randomUUID();
    expect([await worker.takeNonce(jti, new Date(T0 + 120_000)), await worker.takeNonce(jti, new Date(T0 + 120_000))])
      .toEqual([true, false]);
  });
});
