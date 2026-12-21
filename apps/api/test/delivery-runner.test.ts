// M3d delivery runner (R-9, T-9, PL-26): env parsing, /cron/delivery, run loop, and Postgres integration.
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createSession, creditWallet, type DeliveryReport, type DeliveryWorker, type StepResult } from "@zs/core";
import { asService, type Transaction } from "@zs/db";
import { assertDeliveryCronFits, parseDeliveryEnv, PLACEHOLDER_CRON_SECRET } from "../src/delivery/config.js";
import { cronRoutes } from "../src/delivery/cron.js";
import { createDeliveryRunner, createDeliveryWorkerFromEnv, type DeliveryRunner, type RunSummary } from "../src/delivery/runner.js";
import { startDeliveryRunner } from "../src/delivery/start.js";
import { PLACEHOLDER_UNSUBSCRIBE_TOKEN_SECRET } from "../src/config.js";
import { UNSUBSCRIBE_SECRET } from "./helpers.js";
import { addMemberRow, CA_CERT, CRON_SECRET, DB_PASSWORD, envErr, expectEnvErrors, omit, RESEND_KEY, useDb } from "./helpers-t09.js";

const [TW_ACC, TW_SID, TW_SEC] = [`AC${"c3".repeat(16)}`, `SK${"d4".repeat(16)}`, ["twilio", "s".repeat(24)].join("-")];
const TW_ENV = { SMS_PROVIDER: "twilio", TWILIO_ACCOUNT_SID: TW_ACC, TWILIO_API_KEY_SID: TW_SID,
  TWILIO_API_KEY_SECRET: TW_SEC, TWILIO_WEBHOOK_BASE_URL: "https://api.example.test" };
const [UNSUB_BASE, LOCAL_DB] = ["https://api.example.test/public/v1/unsubscribe", "postgres://postgres@127.0.0.1:55432/postgres"];
const REMOTE_DB = `postgres://postgres:${DB_PASSWORD}@db.abcd.supabase.co:5432/postgres`;
const ON: Record<string, string> = { DELIVERY_WORKER: "on", DELIVERY_DATABASE_URL: LOCAL_DB, DELIVERY_PRICE_EMAIL: "2",
  DELIVERY_PRICE_SMS_SEGMENT: "3", UNSUBSCRIBE_TOKEN_SECRET: UNSUBSCRIBE_SECRET, DELIVERY_UNSUBSCRIBE_BASE_URL: UNSUB_BASE,
  RESEND_API_KEY: RESEND_KEY, RESEND_FROM: "Halden Rowe <hello@haldenrowe.example>" };
const [errOf, pe] = [(e: Record<string, string | undefined>) => envErr(parseDeliveryEnv, e), parseDeliveryEnv];
const sum = (o: Partial<RunSummary> = {}): RunSummary => ({ passes: 1, ingested: 0, claimed: 0, sent: 0, retried: 0,
  blocked: 0, dead: 0, errors: 0, budgetSpent: false, ...o });
const stub = (run: () => Promise<RunSummary>) => {
  const fn = vi.fn(run); return { runner: { run: fn } satisfies DeliveryRunner, run: fn };
};
const cron = (cfg: Parameters<typeof cronRoutes>[0], auth?: string) =>
  cronRoutes(cfg).request("/cron/delivery", auth === undefined ? {} : { headers: { Authorization: auth } });
type EnvCase = [Record<string, string | undefined>, RegExp];
describe("parseDeliveryEnv and GET /cron/delivery", () => {
  it("stays off when unset/off, parses defaults when on, and validates Twilio/TLS/bounds/secrets", () => {
    const offCfg = { runner: null, cronSecret: null };
    expect([pe({}), pe({ DELIVERY_WORKER: "off", DELIVERY_DATABASE_URL: "bad", DELIVERY_CLAIM_LIMIT: "999" }),
      pe({ CRON_SECRET })]).toEqual([offCfg, offCfg, { runner: null, cronSecret: CRON_SECRET }]);
    expect(pe({ ...ON, CRON_SECRET })).toEqual({ cronSecret: CRON_SECRET, runner: {
      serviceDatabaseUrl: LOCAL_DB, databaseCaCert: undefined, workerId: "delivery", pricing: { currency: "usd", email: 2, smsSegment: 3 },
      unsubscribe: { secret: UNSUBSCRIBE_SECRET, baseUrl: UNSUB_BASE }, resend: { apiKey: RESEND_KEY, from: ON.RESEND_FROM },
      twilio: null, budgetMs: 20_000, claimLimit: 2, providerTimeoutMs: 5_000, intervalMs: 15_000 } });
    for (const v of ["ON", "true", "1", "yes", ""]) expect(() => pe({ ...ON, DELIVERY_WORKER: v })).toThrow(/DELIVERY_WORKER must be on/);
    expect([pe({ ...ON, ...TW_ENV, SMS_PROVIDER: "none" }).runner?.twilio, pe({ ...ON, TWILIO_ACCOUNT_SID: TW_ACC }).runner?.twilio,
      pe({ ...ON, ...TW_ENV }).runner?.twilio]).toEqual([null, null, {
      accountSid: TW_ACC, apiKeySid: TW_SID, apiKeySecret: TW_SEC, webhookBaseUrl: "https://api.example.test" }]);
    const bad: EnvCase[] = [
      ...["DELIVERY_DATABASE_URL", "DELIVERY_PRICE_EMAIL", "DELIVERY_PRICE_SMS_SEGMENT", "UNSUBSCRIBE_TOKEN_SECRET",
        "DELIVERY_UNSUBSCRIBE_BASE_URL", "RESEND_API_KEY", "RESEND_FROM"]
        .map((k): EnvCase => [omit(ON, k), new RegExp(`Invalid environment: .*${k}`)]),
      [{ ...ON, SMS_PROVIDER: "sms" }, /SMS_PROVIDER/],
      [{ ...ON, SMS_PROVIDER: "twilio", TWILIO_WEBHOOK_BASE_URL: "https://api.example.test" }, /TWILIO_ACCOUNT_SID/],
      [{ ...ON, ...TW_ENV, TWILIO_API_KEY_SECRET: undefined }, /TWILIO_API_KEY_SID and TWILIO_API_KEY_SECRET/],
      [{ ...ON, ...TW_ENV, TWILIO_WEBHOOK_BASE_URL: "http://api.example.test" }, /TWILIO_WEBHOOK_BASE_URL/],
      ...["0", "-1", "1.5", "abc", "1000001"].map((v): EnvCase => [{ ...ON, DELIVERY_PRICE_EMAIL: v }, /DELIVERY_PRICE_EMAIL/]),
      ...["http://api.example.test/u", "ftp://api.example.test/u", "/u"]
        .map((v): EnvCase => [{ ...ON, DELIVERY_UNSUBSCRIBE_BASE_URL: v }, /DELIVERY_UNSUBSCRIBE_BASE_URL/]),
      [{ ...ON, UNSUBSCRIBE_TOKEN_SECRET: "short" }, /UNSUBSCRIBE_TOKEN_SECRET must be at least 32/],
      [{ ...ON, UNSUBSCRIBE_TOKEN_SECRET: PLACEHOLDER_UNSUBSCRIBE_TOKEN_SECRET }, /placeholder/],
      [{ CRON_SECRET: "short" }, /CRON_SECRET must be at least 32/], [{ ...ON, CRON_SECRET: "short" }, /CRON_SECRET must be at least 32/],
      [{ CRON_SECRET: PLACEHOLDER_CRON_SECRET }, /placeholder/], [{ ...ON, CRON_SECRET: PLACEHOLDER_CRON_SECRET }, /placeholder/],
      [{ ...ON, DELIVERY_DATABASE_URL: REMOTE_DB }, /DATABASE_CA_CERT is required/],
      [{ ...ON, DELIVERY_DATABASE_URL: REMOTE_DB, DATABASE_CA_CERT: "bad" }, /DATABASE_CA_CERT/],
      [{ ...ON, DELIVERY_DATABASE_URL: `${REMOTE_DB}?sslmode=no-verify`, DATABASE_CA_CERT: CA_CERT }, /must not carry a query string/],
      [{ ...ON, DELIVERY_DATABASE_URL: `${LOCAL_DB}?sslmode=disable`, DATABASE_CA_CERT: CA_CERT }, /must not carry a query string/],
      [{ ...ON, DELIVERY_DATABASE_URL: `${LOCAL_DB}?host=db.abcd.supabase.co` }, /DATABASE_CA_CERT is required/],
      [{ ...ON, DELIVERY_CLAIM_LIMIT: "4" }, /DELIVERY_CLAIM_LIMIT × \(DELIVERY_PROVIDER_TIMEOUT_MS \+ 500 ms\) \+ 1000 ms/],
      [{ ...ON, DELIVERY_RUN_BUDGET_MS: "11999" }, /must fit in DELIVERY_RUN_BUDGET_MS/],
      [{ ...ON, DELIVERY_CLAIM_LIMIT: "1", DELIVERY_PROVIDER_TIMEOUT_MS: "19000" }, /must fit in DELIVERY_RUN_BUDGET_MS/],
      ...([["DELIVERY_CLAIM_LIMIT", "0"], ["DELIVERY_CLAIM_LIMIT", "51"], ["DELIVERY_PROVIDER_TIMEOUT_MS", "999"],
        ["DELIVERY_RUN_BUDGET_MS", "600001"]] as const).map(([k, v]): EnvCase => [{ ...ON, [k]: v }, new RegExp(k)]),
    ];
    expectEnvErrors(pe, bad);
    expect([errOf({ ...ON, ...TW_ENV, TWILIO_WEBHOOK_BASE_URL: "http://api.example.test" }).includes(TW_SEC),
      pe({ ...ON, DELIVERY_DATABASE_URL: REMOTE_DB, DATABASE_CA_CERT: CA_CERT }).runner?.databaseCaCert]).toEqual([false, CA_CERT]);
    for (const u of ["postgres://postgres@localhost:55432/postgres", "postgres://postgres@[::1]:55432/postgres",
      "postgres://postgres@LOCALHOST/postgres", `${LOCAL_DB}?sslmode=disable`])
      expect(pe({ ...ON, DELIVERY_DATABASE_URL: u }).runner?.databaseCaCert).toBeUndefined();
    expect([pe({ ...ON, DELIVERY_RUN_BUDGET_MS: "12000" }).runner, pe({ ...ON, DELIVERY_CLAIM_LIMIT: "3" }).runner,
      pe({ ...ON, DELIVERY_CLAIM_LIMIT: "10", DELIVERY_PROVIDER_TIMEOUT_MS: "1000" }).runner])
      .toMatchObject([{ claimLimit: 2, budgetMs: 12_000 }, { claimLimit: 3, budgetMs: 20_000 },
        { claimLimit: 10, providerTimeoutMs: 1_000 }]);
    const long = pe({ ...ON, DELIVERY_RUN_BUDGET_MS: "60000", DELIVERY_PROVIDER_TIMEOUT_MS: "40000", DELIVERY_CLAIM_LIMIT: "1" });
    expect(() => assertDeliveryCronFits(long.runner)).toThrow(/at most 20000/);
    expect(() => assertDeliveryCronFits(pe({ ...ON, DELIVERY_RUN_BUDGET_MS: "20001" }).runner)).toThrow(/at most 20000/);
    expect(() => assertDeliveryCronFits(pe(ON).runner)).not.toThrow();
    expect(() => assertDeliveryCronFits(pe({}).runner)).not.toThrow();
    const [sc, su, bk] = [["cron", "s".repeat(10)].join("-"), ["unsub", "t".repeat(10)].join("-"),
      ["re", "bad key", "k".repeat(10)].join("_")];
    for (const [env, secret] of [
      [{ ...ON, CRON_SECRET: sc }, sc], [{ CRON_SECRET: sc }, sc], [{ ...ON, UNSUBSCRIBE_TOKEN_SECRET: su }, su],
      [{ ...ON, RESEND_API_KEY: bk }, bk], [{ ...ON, RESEND_API_KEY: "re_k" }, "re_k"], [{ ...ON, DELIVERY_DATABASE_URL: REMOTE_DB },
        DB_PASSWORD], [{ ...ON, DELIVERY_DATABASE_URL: `${REMOTE_DB}?sslmode=no-verify`, DATABASE_CA_CERT: CA_CERT }, DB_PASSWORD],
      [{ ...ON, DELIVERY_DATABASE_URL: REMOTE_DB, DATABASE_CA_CERT: CA_CERT, DELIVERY_CLAIM_LIMIT: "50" }, DB_PASSWORD],
      [{ ...ON, DELIVERY_DATABASE_URL: REMOTE_DB, DATABASE_CA_CERT: "MIIB-not-a-pem-" + "x".repeat(10) }, "MIIB-not-a-pem-"],
    ] as const) {
      const msg = errOf(env); expect(msg).toMatch(/^Invalid environment/);
      for (const s of [secret, UNSUBSCRIBE_SECRET, RESEND_KEY, CRON_SECRET]) expect(msg).not.toContain(s);
    }
  });
  it.each([undefined, "", CRON_SECRET, `Bearer ${CRON_SECRET.slice(0, -1)}x`, `Bearer ${CRON_SECRET}x`,
    `Basic ${CRON_SECRET}`, `bearer ${CRON_SECRET}`])("GET /cron/delivery answers 401 to %j", async (auth) => {
    const [{ runner, run }, onError] = [stub(async () => sum()), vi.fn()];
    const res = await cron({ cronSecret: CRON_SECRET, runner, onError }, auth);
    expect([res.status, (await res.json()).error.code, run.mock.calls.length, onError.mock.calls.length])
      .toEqual([401, "Unauthorized", 0, 0]);
  });
  it("handles unset (404), off (200), throw (503), run (200), other path (404), and runner loop", async () => {
    const s1 = stub(async () => sum());
    const [off, failure, onError] = [await cron({ cronSecret: CRON_SECRET, runner: null }, `Bearer ${CRON_SECRET}`),
      new Error("database went away"), vi.fn()];
    const bad = await cron({ cronSecret: CRON_SECRET, runner: stub(async () => { throw failure; }).runner, onError },
      `Bearer ${CRON_SECRET}`);
    const res = sum({ passes: 2, ingested: 3, claimed: 3, sent: 2, blocked: 1 });
    const ok = await cron({ cronSecret: CRON_SECRET, runner: stub(async () => res).runner }, `Bearer ${CRON_SECRET}`);
    const badBody = await bad.json();
    expect([(await cron({ cronSecret: null, runner: s1.runner }, `Bearer ${CRON_SECRET}`)).status, s1.run.mock.calls.length,
      off.status, off.headers.get("cache-control"), await off.json(), bad.status, badBody.error.code,
      JSON.stringify(badBody).includes("database went away"), ok.status, ok.headers.get("cache-control"), await ok.json(),
      (await cronRoutes({ cronSecret: CRON_SECRET, runner: s1.runner })
        .request("/cron/other", { headers: { Authorization: `Bearer ${CRON_SECRET}` } })).status, s1.run.mock.calls.length])
      .toEqual([404, 0, 200, "no-store", { ran: false, reason: "DELIVERY_WORKER is off" }, 503, "Unavailable", false,
        200, "no-store", { ran: true, ...res }, 404, 0]);
    expect(onError).toHaveBeenCalledWith(failure);
    const sent = (n: number): StepResult[] => Array.from({ length: n }, (_, i) => ({ outcome: "sent", providerMessageId: `m${i}` }));
    type P = { claimed: number; results?: StepResult[]; ingested?: number; takesMs?: number };
    const runP = async (passes: P[], budgetMs: number, claimLimit: number, timeout = 1_000) => {
      let [now, calls] = [Date.parse("2026-10-20T09:00:00.000Z"), 0];
      const worker = { config: { providerTimeoutMs: timeout }, async runOnce() {
        const p = passes[calls++]; if (!p) throw new Error("unexpected"); now += p.takesMs ?? 0;
        return { ingested: p.ingested ?? 0, duplicates: 0, invalid: 0, claimed: p.claimed, results: p.results ?? [] };
      } } as unknown as DeliveryWorker;
      return { res: await createDeliveryRunner({ worker, clock: { now: () => new Date(now) }, budgetMs, claimLimit }).run(), calls };
    };
    const cases: Array<[P[], number, number, number, object, number]> = [
      [[{ claimed: 1, ingested: 2, results: sent(1) }], 20_000, 3, 1_000, sum({ passes: 1, ingested: 2, claimed: 1, sent: 1 }), 1],
      [[{ claimed: 0 }], 20_000, 2, 1_000, sum({ passes: 1 }), 1],
      [[{ claimed: 2, ingested: 5, results: sent(2) }, { claimed: 2, results: sent(2) }, { claimed: 1, results: sent(1) }],
        20_000, 2, 1_000, sum({ passes: 3, ingested: 5, claimed: 5, sent: 5 }), 3],
      [[{ claimed: 2, results: sent(2), takesMs: 1_500 }, { claimed: 2, results: sent(2), takesMs: 4_600 },
        { claimed: 2, results: sent(2) }], 10_000, 2, 1_000, sum({ passes: 2, claimed: 4, sent: 4, budgetSpent: true }), 2],
      [[{ claimed: 2, results: sent(2), takesMs: 2_000 }, { claimed: 2, results: sent(2), takesMs: 4_000 },
        { claimed: 1, results: sent(1), takesMs: 4_000 }], 10_000, 2, 1_000, sum({ passes: 3, claimed: 5, sent: 5 }), 3],
      [[{ claimed: 2, results: sent(2), takesMs: 6_500 }, { claimed: 2, results: sent(2) }],
        12_000, 2, 1_000, sum({ passes: 1, claimed: 2, sent: 2, budgetSpent: true }), 1],
      [[{ claimed: 0 }], 4_000, 1, 5_000, sum({ passes: 0, budgetSpent: true }), 0],
      [[{ claimed: 4, ingested: 1, results: [{ outcome: "sent", providerMessageId: "a" },
        { outcome: "retry", status: "uncertain", reason: "resend_500" }, { outcome: "blocked", reason: "approval_revoked" },
        { outcome: "lost_lease" }] }, { claimed: 3, ingested: 2, results: [{ outcome: "dead", reason: "outcome_unknown" },
        { outcome: "error", error: "boom" }, { outcome: "retry", status: "pending", reason: "resend_429" }] }],
      60_000, 4, 1_000, sum({ passes: 2, ingested: 3, claimed: 7, sent: 1, retried: 2, blocked: 1, dead: 1, errors: 1 }), 2],
    ];
    for (const [passes, b, lim, to, exp, calls] of cases) expect(await runP(passes, b, lim, to)).toEqual({ res: exp, calls });
    const boom = { config: { providerTimeoutMs: 1_000 },
      runOnce: async () => { throw new Error("pool closed"); } } as unknown as DeliveryWorker;
    await expect(createDeliveryRunner({ worker: boom, clock: { now: () => new Date() }, budgetMs: 20_000, claimLimit: 2 }).run())
      .rejects.toThrow("pool closed");
  });
});
describe("production delivery runner against Postgres", () => {
  const sdb = useDb();
  const START = Date.parse("2026-10-20T09:00:00.000Z");
  let [now, messageIds, owner, staff] = [START, 0, "", ""];
  let requests: Array<{ url: string; init: RequestInit; body: Record<string, unknown> }>;
  let reports: DeliveryReport[];
  const clock = { now: () => new Date(now) };
  const fakeResend = async (url: string, init: RequestInit) => {
    requests.push({ url, init, body: JSON.parse(String(init.body)) as Record<string, unknown> });
    return new Response(JSON.stringify({ id: `re_msg_${++messageIds}` }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  const service = <T>(w: (tx: Transaction) => Promise<T>) => asService(sdb.db.servicePool, w);
  const rows = async <T = Record<string, unknown>>(sql: string, p: unknown[]) =>
    service(async (tx) => (await tx.query(sql, p)).rows as T[]);
  const sess = (actorId: string) =>
    createSession({ db: sdb.db.db, clock, generateId: randomUUID }, { tenantId: sdb.fx.a.tenantId, actorId });
  const runner = () => {
    const e = parseDeliveryEnv({ ...ON, CRON_SECRET, DELIVERY_WORKER_ID: "api-test" }).runner!;
    return createDeliveryRunner({ worker: createDeliveryWorkerFromEnv({ env: e, pool: sdb.db.servicePool, clock, generateId: randomUUID,
      fetch: fakeResend, report: (ev) => reports.push(ev) }), clock, budgetMs: e.budgetMs, claimLimit: e.claimLimit });
  };
  beforeEach(async () => {
    now = START; requests = []; reports = [];
    if (!owner) {
      const tid = sdb.fx.a.tenantId;
      owner = await addMemberRow(sdb.fx, tid, "owner", new Date(START));
      staff = await addMemberRow(sdb.fx, tid, "staff", new Date(START));
      await service((tx) => creditWallet(tx, { tenantId: tid, ledgerId: randomUUID(), amount: 1_000,
        idempotencyKey: `credit:${randomUUID()}`, now: new Date(START) }));
    }
    await service((tx) => tx.query("UPDATE outbox SET processed_at=$1 WHERE processed_at IS NULL", [clock.now()]));
  });
  it("sends approved reply once, blocks revoked approval, enforces two-tenant RLS, records heartbeats", async () => {
    const tid = sdb.fx.a.tenantId;
    const mkReply = async () => {
      const email = `guest-${randomUUID().slice(0, 8)}@haldenrowe.example`;
      const cid = (await sess(owner).upsertContact({ displayName: "Halden Guest", email }, randomUUID())).result.contact.id;
      const rid = (await sess(staff).draftReply({ contactId: cid, subject: "Your booking", body: "Your table is ready at 7." },
        randomUUID())).result.id;
      expect((await sess(owner).approveReply(rid, {}, randomUUID())).result.status).toBe("approved");
      const aid = (await rows<{ id: string }>(
        "SELECT id FROM approvals WHERE tenant_id=$1 AND target_type='inbox_reply' AND target_id=$2 AND status='approved'",
        [tid, rid]))[0]!.id;
      return { email, rid, aid };
    };
    const replyOf = async (id: string) => (await rows<{ status: string; settled_at: Date | null }>(
      "SELECT status,settled_at FROM inbox_replies WHERE tenant_id=$1 AND id=$2", [tid, id]))[0]!;
    const delivOf = async (id: string) => (await rows<{ id: string; status: string; provider: string | null;
      provider_message_id: string | null; final_reason: string | null; attempts: number }>(
      "SELECT id,status,provider,provider_message_id,final_reason,attempts FROM message_deliveries WHERE tenant_id=$1 AND message_id=$2",
      [tid, id]))[0];
    const bal = async () => Number((await rows<{ balance: string }>("SELECT balance FROM wallets WHERE tenant_id=$1", [tid]))[0]!.balance);
    const [{ email, rid }, b0] = [await mkReply(), await bal()]; now += 60_000;
    expect(await runner().run()).toEqual(sum({ ingested: 1, claimed: 1, sent: 1 }));
    const row = await delivOf(rid);
    expect(row).toMatchObject({ status: "sent", provider: "resend", provider_message_id: `re_msg_${messageIds}`,
      final_reason: null, attempts: 1 });
    const h = requests[0]!.init.headers as Record<string, string>; const mh = requests[0]!.body.headers as Record<string, string>;
    expect([reports, requests.length, requests[0]!.url, requests[0]!.init.method, h["Idempotency-Key"], h.Authorization,
      mh["List-Unsubscribe"], mh["List-Unsubscribe-Post"], String(requests[0]!.body.text).startsWith("Your table is ready at 7.")])
      .toEqual([[], 1, "https://api.resend.com/emails", "POST", `zsd-${row!.id}`, `Bearer ${RESEND_KEY}`,
        expect.stringMatching(new RegExp(`^<${UNSUB_BASE.replaceAll(".", "\\.")}/[^/<>]+>$`)), "List-Unsubscribe=One-Click", true]);
    expect(requests[0]!.body).toMatchObject({ from: ON.RESEND_FROM, to: [email], subject: "Your booking",
      tags: [{ name: "zs_tenant", value: tid }, { name: "zs_delivery", value: row!.id }] });
    const settledAt = now; expect([await replyOf(rid), await bal()]).toEqual([{ status: "sent", settled_at: new Date(settledAt) }, b0 - 2]);
    now += 60_000; expect(await runner().run()).toMatchObject({ passes: 1, ingested: 0, claimed: 0, sent: 0 });
    expect([requests.length, await replyOf(rid), await bal()]).toEqual([1, { status: "sent", settled_at: new Date(settledAt) }, b0 - 2]);
    for (const t of ["message_deliveries", "inbox_replies", "message_delivery_attempts"])
      expect((await sdb.fx.b.run((tx) => tx.query(`SELECT 1 FROM ${t}`))).rows).toEqual([]);
    expect((await sdb.fx.a.run((tx) => tx.query("SELECT id FROM message_deliveries WHERE message_id=$1", [rid]))).rows)
      .toEqual([{ id: row!.id }]);
    const rev = await mkReply(); await sess(owner).revokeApproval(rev.aid, { note: "Wrong customer" }, randomUUID());
    const [b1, reqsBefore] = [await bal(), requests.length]; now += 60_000;
    expect(await runner().run()).toMatchObject({ passes: 1, ingested: 1, claimed: 1, sent: 0, blocked: 1 });
    expect([requests.length, await delivOf(rev.rid), (await replyOf(rev.rid)).status, await bal(),
      (await sdb.fx.b.run((tx) => tx.query("SELECT id FROM message_deliveries"))).rows])
      .toEqual([reqsBefore, expect.objectContaining({ status: "blocked", final_reason: "approval_revoked", attempts: 0 }),
        "failed", b1, []]);
    const beats = async () => (await sdb.db.pool.query("SELECT runner, fresh_for_seconds FROM runner_heartbeats"
      + " WHERE runner LIKE 'delivery_%' ORDER BY runner")).rows;
    for (const [extra, exp] of [[{}, [{ runner: "delivery_email", fresh_for_seconds: 1800 }]],
      [TW_ENV, [{ runner: "delivery_email", fresh_for_seconds: 1800 }, { runner: "delivery_sms", fresh_for_seconds: 1800 }]]] as const) {
      await sdb.db.pool.query("TRUNCATE runner_heartbeats");
      const p = parseDeliveryEnv({ ...ON, ...extra, CRON_SECRET,
        DELIVERY_DATABASE_URL: sdb.db.url, DELIVERY_WORKER_ID: "api-beat" }).runner!;
      const st = startDeliveryRunner(p, { clock: { now: () => new Date() }, generateId: randomUUID });
      try { await st.runner.run(); } finally { await st.pool.end(); }
      expect(await beats()).toEqual(exp);
    }
  });
});
