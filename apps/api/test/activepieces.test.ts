// Activepieces API deployment (activepieces.md W-1..W-14): env parsing, cron route, and HTTP flow.
import { randomUUID } from "node:crypto";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  automationTokenWithSecretSchema, automationWhoAmISchema, proposalRecordSchema,
  webhookDeliveryPageSchema, webhookEndpointWithSecretSchema,} from "@zs/contracts";
import { verifyResendWebhook } from "@zs/core";
import { assertActivepiecesCronFits, parseActivepiecesWorkerEnv as pw, type ActivepiecesRunnerEnv } from "../src/activepieces/config.js";
import { activepiecesCronRoutes } from "../src/activepieces/cron.js";
import { createActivepiecesRunner, createWebhookWorkerFromEnv } from "../src/activepieces/runner.js";
import { parseServerEnv as ps, PLACEHOLDER_ACTIVEPIECES_KEY_SECRET as PH } from "../src/config.js";
import {
  api, BASE_ENV, CA_CERT, checkBadEnv, checkWorkerCron, CRON_SECRET, cronSuite, DB_PW, LOCAL_SVC, REMOTE_SVC,} from "./api-test-kit.js";
import { ACTIVEPIECES_KEY_SECRET as KEY, call, createApiHarness, NOW, signedInMember, type ApiHarness } from "./helpers.js";
const PREV = ["test", "activepieces", "p".repeat(32)].join("-");
const ON: Record<string, string> = {
  ACTIVEPIECES_WEBHOOK_WORKER: "on", ACTIVEPIECES_DATABASE_URL: LOCAL_SVC, ACTIVEPIECES_KEY_SECRET: KEY,};
const SHORT = PREV.slice(0, 20);
const AP = "/v1/integrations/activepieces";

describe("environments & cron (W-14)", () => {
  it("parses API and worker env, enforces cron 20s cap, redacts secrets", () => {
    expect([ps(BASE_ENV).activepieces, ps({ ...BASE_ENV, ACTIVEPIECES_KEY_SECRET: KEY, ACTIVEPIECES_ALLOW_LOOPBACK: "on" })
      .activepieces?.allowLoopback]).toEqual([null, true]);
    expect(ps({ ...BASE_ENV, ACTIVEPIECES_KEY_SECRET: KEY, ACTIVEPIECES_KEY_PREVIOUS_SECRET: PREV }).activepieces)
      .toEqual({ keySecrets: { current: KEY, previous: PREV }, allowLoopback: false });
    checkBadEnv(ps, BASE_ENV, [
      [{ ACTIVEPIECES_KEY_SECRET: SHORT }, /at least 32 characters/], [{ ACTIVEPIECES_KEY_SECRET: PH }, /placeholder/],
      [{ ACTIVEPIECES_KEY_PREVIOUS_SECRET: PREV }, /needs ACTIVEPIECES_KEY_SECRET/],
      [{ ACTIVEPIECES_ALLOW_LOOPBACK: "yes" }, /ACTIVEPIECES_ALLOW_LOOPBACK/],
      [{ DATABASE_URL: REMOTE_SVC, DATABASE_CA_CERT: CA_CERT, SESSION_CHECK: "supabase", SUPABASE_URL: "https://abcd.supabase.co",
        SUPABASE_ANON_KEY: "anon", ACTIVEPIECES_KEY_SECRET: KEY, ACTIVEPIECES_ALLOW_LOOPBACK: "on" }, /needs a loopback database URL/],
    ], [KEY, SHORT]);
    expect([pw({}), pw({ ACTIVEPIECES_WEBHOOK_WORKER: "off", ACTIVEPIECES_DATABASE_URL: "bad" }), pw({ CRON_SECRET })])
      .toEqual([{ runner: null, cronSecret: null }, { runner: null, cronSecret: null }, { runner: null, cronSecret: CRON_SECRET }]);
    expect(pw({ ...ON, CRON_SECRET, ACTIVEPIECES_KEY_PREVIOUS_SECRET: PREV })).toEqual({
      cronSecret: CRON_SECRET, runner: {
        serviceDatabaseUrl: LOCAL_SVC, databaseCaCert: undefined, keySecrets: { current: KEY, previous: PREV }, allowLoopback: false,
        workerId: "activepieces", budgetMs: 20_000, claimLimit: 2, requestTimeoutMs: 5_000, maxAttempts: 8, intervalMs: 15_000,},});
    checkBadEnv(pw, ON, [...["ON", "true", "1", ""].map((v) => [{ ACTIVEPIECES_WEBHOOK_WORKER: v }, /must be on or off/] as const),
      [{ ACTIVEPIECES_KEY_SECRET: undefined }, /ACTIVEPIECES_KEY_SECRET/], [{ ACTIVEPIECES_KEY_SECRET: SHORT }, /at least 32/],
      [{ ACTIVEPIECES_KEY_SECRET: PH }, /placeholder/], [{ ACTIVEPIECES_DATABASE_URL: REMOTE_SVC }, /DATABASE_CA_CERT is required/],
      [{ ACTIVEPIECES_DATABASE_URL: `${REMOTE_SVC}?sslmode=disable`, DATABASE_CA_CERT: CA_CERT }, /query string/],
      [{ ACTIVEPIECES_CLAIM_LIMIT: "10", ACTIVEPIECES_REQUEST_TIMEOUT_MS: "5000" }, /must fit in ACTIVEPIECES_RUN_BUDGET_MS/],
      [{ ACTIVEPIECES_DATABASE_URL: REMOTE_SVC, DATABASE_CA_CERT: CA_CERT, ACTIVEPIECES_ALLOW_LOOPBACK: "on" }, /loopback/],
      [{ CRON_SECRET: "short" }, /CRON_SECRET must be at least 32/],], [DB_PW, KEY, SHORT]);
    checkWorkerCron(pw, assertActivepiecesCronFits, ON, "ACTIVEPIECES_DATABASE_URL", "ACTIVEPIECES_RUN_BUDGET_MS", "600000");
    expect(() => assertActivepiecesCronFits(pw({ ...ON, ACTIVEPIECES_RUN_BUDGET_MS: "20001" }).runner)).toThrow(/at most 20000/);
  });
  cronSuite({
    path: "/cron/activepieces", killSwitch: "ACTIVEPIECES_WEBHOOK_WORKER",
    summary: { passes: 1, ingested: 2, claimed: 2, delivered: 2, retried: 0, dead: 0, errors: 0, budgetSpent: false },
    build: (c) => activepiecesCronRoutes({
      cronSecret: c.cronSecret, runner: c.runner as never, ...(c.onError ? { onError: c.onError } : {}),}),});
});

describe("one flow over HTTP (W-1..W-13)", () => {
  let at = Date.parse(NOW); const clock = { now: () => new Date(at) }; let h: ApiHarness; let port = 0;
  const received: { headers: IncomingHttpHeaders; body: string }[] = [];
  const receiver = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => { received.push({ headers: req.headers, body: Buffer.concat(chunks).toString() }); res.writeHead(200).end("{}"); });
  });
  const runnerEnv = (): ActivepiecesRunnerEnv => ({
    serviceDatabaseUrl: LOCAL_SVC, databaseCaCert: undefined, keySecrets: { current: KEY }, allowLoopback: true,
    workerId: "api-test", budgetMs: 20_000, claimLimit: 2, requestTimeoutMs: 2_000, maxAttempts: 3, intervalMs: 15_000,});
  beforeAll(async () => {
    await new Promise<void>((r) => receiver.listen(0, "127.0.0.1", r));
    port = (receiver.address() as AddressInfo).port;
    h = await createApiHarness({ clock, activepieces: { urlPolicy: { allowLoopback: true } } });
  });
  afterAll(async () => {
    await new Promise<void>((r) => { receiver.closeAllConnections(); receiver.close(() => r()); });
    await h?.close();
  });

  it("404 off, 403 staff, 400 SSRF, delivers signed event, approves proposal, revokes token", async () => {
    const off = await createApiHarness();
    try {
      expect([(await api(off.app, off.a.token).get(`${AP}/webhooks`)).status,
        (await call(off.app, "GET", "/integrations/activepieces/v1/me")).status]).toEqual([404, 404]);
    } finally { await off.close(); }
    const [a, b] = [api(h.app, h.a.token), api(h.app, h.b.token)];
    const staff = api(h.app, (await signedInMember(h.database, h.fixture, h.a.tenantId, "staff")).token);
    expect([
      (await staff.post(`${AP}/webhooks`, { url: `http://127.0.0.1:${port}/hook`, events: ["booking.created"] })).status,
      (await a.post(`${AP}/webhooks`, { url: "https://169.254.169.254/latest", events: ["booking.created"] })).status,
    ]).toEqual([403, 400]);
    const created = await a.post(`${AP}/webhooks`, { url: `http://127.0.0.1:${port}/api/v1/webhooks/flow1`, events: ["booking.created"] });
    const { endpoint, signingSecret } = webhookEndpointWithSecretSchema.parse(created.body);
    expect([created.status, created.headers.get("cache-control"),
      JSON.stringify((await a.get(`${AP}/webhooks`)).body).includes(signingSecret),
      (await b.get(`${AP}/webhooks/${endpoint.id}/deliveries`)).status]).toEqual([201, "no-store", false, 404]);
    at += 1_000;
    expect((await a.post("/v1/booking/bookings", { resourceId: h.a.resourceId, startsAt: "2026-10-19T10:00:00.000Z" })).status).toBe(201);
    const worker = createWebhookWorkerFromEnv({ env: runnerEnv(), pool: h.database.servicePool, clock, generateId: randomUUID });
    expect(await createActivepiecesRunner({ worker, clock, budgetMs: 20_000, claimLimit: 2 }).run())
      .toMatchObject({ ingested: 1, claimed: 1, delivered: 1 });
    const [hit] = received;
    expect(verifyResendWebhook({
      secrets: { current: signingSecret }, body: Buffer.from(hit!.body), now: clock.now(), headers: {
        id: String(hit!.headers["webhook-id"]), timestamp: String(hit!.headers["webhook-timestamp"]),
        signature: String(hit!.headers["webhook-signature"]),},
    })).toMatchObject({ ok: true, payload: { type: "booking.created", tenantId: h.a.tenantId } });
    expect(webhookDeliveryPageSchema.parse((await a.get(`${AP}/webhooks/${endpoint.id}/deliveries`)).body)
      .items.map((i) => i.status)).toEqual(["delivered"]);
    const { token, secret } = automationTokenWithSecretSchema.parse(
      (await a.post(`${AP}/tokens`, { name: "Lead flow", scopes: ["contacts:propose"] })).body);
    const flow = api(h.app, secret, "/integrations/activepieces/v1");
    expect(automationWhoAmISchema.parse((await flow.get("/me")).body)).toMatchObject({ tokenId: token.id, scopes: ["contacts:propose"] });
    const badBearer = await call(h.app, "GET", "/integrations/activepieces/v1/me", { headers: { Authorization: "Bearer nope" } });
    expect([badBearer.status, badBearer.headers.get("www-authenticate"), (await a.get("/integrations/activepieces/v1/me")).status])
      .toEqual([401, "Bearer", 401]);
    const email = `lead-${randomUUID().slice(0, 8)}@haldenrowe.example`; const pKey = randomUUID();
    const pBody = { action: "contact.upsert", input: { displayName: "Rowan Halden", email } };
    const proposal = proposalRecordSchema.parse((await flow.post("/proposals", pBody, { key: pKey })).body);
    expect([proposal.action, proposal.standing, proposal.executed,
      proposalRecordSchema.parse((await flow.post("/proposals", pBody, { key: pKey })).body).id, (await flow.post("/proposals", {
        action: "booking.create", input: { resourceId: h.a.resourceId, startsAt: "2026-10-19T11:00:00.000Z" },
      })).status]).toEqual(["contact.upsert", "pending", false, proposal.id, 403]);
    const contacts = () => h.fixture.service((tx) => tx.query(
      "SELECT id FROM crm_contacts WHERE tenant_id=$1 AND normalized_email=$2", [h.a.tenantId, email]));
    expect((await contacts()).rows).toHaveLength(0);
    expect((await a.post(`/v1/approvals/${proposal.id}/approve`, {})).status).toBe(200);
    expect((await contacts()).rows).toHaveLength(1);
    expect(proposalRecordSchema.parse((await flow.get(`/proposals/${proposal.id}`)).body))
      .toMatchObject({ standing: "approved", executed: true });
    expect((await a.post(`${AP}/tokens/${token.id}/revoke`, {})).status).toBe(200);
    expect((await flow.get("/me")).status).toBe(401);
  });
});
