// browser-tasks.md over HTTP as zs_runtime: /v1/browser and /browser-runner/v1.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  browserAdmissionSchema, browserClaimResponseSchema, browserRunDetailSchema, browserRunListSchema, browserStatusSchema, type BrowserClaim,} from "@zs/contracts";
import { asService, type Transaction } from "@zs/db";
import {
  FAKE_MODEL_PRICES, browserConfig, createBrowserRunnerService, createFakeBrowserRunner, createInvoicePlanner,
  createLocalStubSessionCheck, createMemoryArtifactStore, createStaticCredentialResolver, creditWallet, fixturePdf,
  startFixtureSite, type BrowserHooks, type FixtureSite, type MemoryArtifactStore,} from "@zs/core";
import { createApp, createHs256Verifier, type App } from "../src/app.js";
import { api, expectErr, tokenOf } from "./api-test-kit.js";
import { call, createApiHarness, NOW, ORIGIN, SECRET, signedInMember, type ApiHarness, type MemberSetup } from "./helpers.js";
const clock = { now: () => new Date(NOW) };
const RUNNER_TOKEN = "runner-token-for-tests-0123456789";
const PASSWORD = "p4ss-PLANTED-HTTP-5521";
const config = browserConfig({ stepPrice: 10, modelPrices: FAKE_MODEL_PRICES, allowLoopback: true,
  stepMaxRequestBytes: 32_000, stepMaxOutputTokens: 300 });
let h: ApiHarness; let app: App; let site: FixtureSite; let store: MemoryArtifactStore; let staff: MemberSetup;
const service = <T>(work: (tx: Transaction) => Promise<T>) => asService(h.database.servicePool, work);

beforeAll(async () => {
  h = await createApiHarness();
  site = await startFixtureSite({
    username: "buyer@clinic.example", password: PASSWORD,
    invoices: [{ name: "2026-09-001.pdf", bytes: fixturePdf("one") }, { name: "2026-09-002.pdf", bytes: fixturePdf("two") }],});
  store = createMemoryArtifactStore();
  const ref = `browser/${h.a.tenantId}/supplier`;
  const runnerService = createBrowserRunnerService({
    service, clock, generateId: randomUUID, newToken: () => `${randomUUID()}${randomUUID()}`, config,
    credentials: createStaticCredentialResolver({ [ref]: { username: "buyer@clinic.example", password: PASSWORD } }), artifacts: store,
    onOverrun: (o) => { throw o.error; },});
  app = createApp({
    verifier: createHs256Verifier(SECRET, { clock }), sessionCheck: createLocalStubSessionCheck(h.database.db, clock),
    clock, db: h.database.db, generateId: randomUUID, config: { allowedOrigins: [ORIGIN] },
    browser: { config, artifacts: store, runner: { token: RUNNER_TOKEN, service: runnerService } },});
  await service((tx) => creditWallet(tx, {
    tenantId: h.a.tenantId, ledgerId: randomUUID(), amount: 10_000, idempotencyKey: "credit:browser", now: clock.now(),}));
  staff = await signedInMember(h.database, h.fixture, h.a.tenantId, "staff");
});
afterAll(async () => { await site?.close(); await h?.close(); });
const runnerCall = async (path: string, opts: { lease?: string; body?: unknown; token?: string; raw?: Uint8Array } = {}) => {
  const headers: Record<string, string> = { Authorization: `Bearer ${opts.token ?? RUNNER_TOKEN}` };
  if (opts.lease) headers["Lease-Token"] = opts.lease;
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  const body = opts.body !== undefined ? JSON.stringify(opts.body)
    : opts.raw ? new Blob([new Uint8Array(opts.raw).buffer as ArrayBuffer]) : undefined;
  const res = await app.request(`/browser-runner/v1${path}`, { method: "POST", headers, ...(body ? { body } : {}) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
};
const httpHooks = (c: BrowserClaim): BrowserHooks => {
  const check = async (path: string, ok: number, opts: Parameters<typeof runnerCall>[1] = {}) => {
    const res = await runnerCall(`/runs/${c.runId}${path}`, { lease: c.leaseToken, ...opts });
    if (res.status !== ok) throw new Error(`${path} ${res.status} ${JSON.stringify(res.body)}`);
    return res.body;
  };
  let step = 0;
  return {
    beforeStep: async () => {
      const admission = browserAdmissionSchema.parse(await check("/control", 200));
      if (admission.stop === null) step = admission.step;
      expect((await runnerCall(`/runs/${c.runId}/control`, { lease: c.leaseToken })).status).toBe(409); // One open step at a time.
      return admission;
    },
    recordStep: (body) => check("/events", 201, { body: { ...body, step } }),
    saveArtifact: (i) => check(`/artifacts?kind=${i.kind}&name=${encodeURIComponent(i.name)}`, 201, { raw: i.bytes }),};
};

describe("owner routes & runner interface over HTTP", () => {
  it("runs task via runner API, downloads PDF, enforces lease/permissions/tenant isolation/BT-11/off", async () => {
    const [aTok, bTok, sTok] = await Promise.all([tokenOf(h.a, clock), tokenOf(h.b, clock), tokenOf(staff, clock)]);
    const [a, b, s] = [api(app, aTok, "/v1/browser"), api(app, bTok, "/v1/browser"), api(app, sTok, "/v1/browser")];
    expect((await a.get("")).status).toBe(200);
    expect((await a.put("/settings", { expectedRevision: 0, enabled: true, maxRunsPerDay: 5, maxCostMicrosPerDay: 5_000_000 })).status)
      .toBe(200);
    const saved = await a.post("/targets", {
      expectedRevision: 0, name: "Supplier portal", taskKind: "supplier_invoice_download", allowedOrigins: [site.origin],
      allowedPaths: ["/invoices"], assetPaths: [], signInPath: "/login", enabled: true, secretRef: `browser/${h.a.tenantId}/supplier`,
      attestation: { termsAllowAutomatedAccess: true, notInsurerOrPayerPortal: true },});
    expect([saved.status, JSON.stringify(saved.body).includes(PASSWORD)]).toEqual([201, false]);
    expect(saved.body.result).toMatchObject({ enabled: true, hasCredentials: true, attestedBy: h.a.actorId });
    const targetId = saved.body.result.id as string;
    const runId = (await a.post("/runs", { targetId, month: "2026-09" })).body.result.id as string;
    expect([(await runnerCall("/claim", { token: "wrong-token" })).status,
      (await call(app, "POST", "/browser-runner/v1/claim")).status]).toEqual([401, 401]);
    const claimed = browserClaimResponseSchema.parse((await runnerCall("/claim")).body).claim!;
    expect(claimed).toMatchObject({ runId, tenantId: h.a.tenantId, targetId, month: "2026-09", attempt: 1 });
    expectErr(await runnerCall(`/runs/${runId}/control`), 403, "Forbidden");
    expectErr(await runnerCall(`/runs/${runId}/control`, { lease: "x".repeat(40) }), 403, "Forbidden");
    const runner = createFakeBrowserRunner({ model: createInvoicePlanner() });
    expect(await runner.plan({
      claim: claimed, profileDir: `/var/zs-browser/${claimed.tenantId}/${claimed.targetId}/profile`, hooks: httpHooks(claimed),
    })).toMatchObject({ outcome: "read_done", artifacts: 2 });
    expect((await runnerCall(`/runs/${runId}/finish`, { lease: claimed.leaseToken, body: { outcome: "read_done" } })).body)
      .toMatchObject({ status: "completed", artifactCount: 2, steps: 5 });
    const detail = browserRunDetailSchema.parse((await a.get(`/runs/${runId}`)).body);
    const artPath = `/v1/browser/runs/${runId}/artifacts/${detail.artifacts[0]!.id}`;
    const file = await app.request(artPath, { headers: { Authorization: `Bearer ${aTok}` } });
    expect([file.status, file.headers.get("content-type")]).toEqual([200, "application/pdf"]);
    expect(file.headers.get("content-disposition")).toMatch(/^attachment; filename="2026-09-00[12]\.pdf"$/);
    expect(new TextDecoder().decode((await file.arrayBuffer()).slice(0, 5))).toBe("%PDF-");
    expect(browserRunListSchema.parse((await a.get("/runs")).body).items).toHaveLength(1);
    expect(browserStatusSchema.parse((await a.get("")).body)).toMatchObject({ runsToday: 1 });
    expect((await runnerCall(`/runs/${runId}/events`, { lease: claimed.leaseToken, body: { step: 1, action: "open" } })).status).toBe(403);
    expect([(await b.get(`/runs/${runId}`)).status, (await b.get("/runs")).body.items.length,
      (await app.request(artPath, { headers: { Authorization: `Bearer ${bTok}` } })).status,
      (await b.post("/runs", { targetId, month: "2026-09" })).status,]).toEqual([404, 0, 404, 409]);
    const stopped = await s.post("/kill", { note: "wrong supplier" });
    expect(stopped.body.result.killed).toMatchObject({ by: staff.actorId, note: "wrong supplier" });
    expect([stopped.status, (await s.post("/resume", {})).status,
      (await s.put("/settings", { expectedRevision: 1, enabled: false, maxRunsPerDay: 1, maxCostMicrosPerDay: 0 })).status,
      (await a.post("/runs", { targetId: randomUUID(), month: "2026-09" })).status,
      (await a.post("/resume", {})).status, (await a.post("/submit", {})).status,
      (await call(h.app, "GET", "/v1/browser", { token: aTok })).status,
      (await call(h.app, "POST", "/browser-runner/v1/claim", { token: RUNNER_TOKEN })).status,
    ]).toEqual([200, 403, 403, 409, 200, 404, 404, 404]);
    expectErr(await a.put("/settings", { expectedRevision: 0, enabled: true, maxRunsPerDay: 5, maxCostMicrosPerDay: 1 }),
      409, "Conflict", { reason: "stale_revision" });
    expectErr(await a.post("/runs", { targetId: randomUUID(), month: "2026-09", tenantId: h.b.tenantId }), 400, "ValidationFailed");
  });
});
