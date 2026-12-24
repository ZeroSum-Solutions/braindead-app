// agents.md G-11, G-14 over HTTP as zs_runtime.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agentKindStatusOutputSchema, agentKindStatusSchema, DEFAULT_FOLLOW_UP_SETTINGS,
  followUpRunDetailSchema, followUpRunPageSchema, followUpStatusOutputSchema, followUpStatusSchema, type FollowUpSettings,
} from "@zs/contracts";
import { createFakeFollowUpModel, createLocalStubSessionCheck, type FakeFollowUpModel } from "@zs/core";
import { createApp, createHs256Verifier, type App } from "../src/app.js";
import { addResource, api, expectErr, tokenOf } from "./api-test-kit.js";
import {
  call, createApiHarness, KEY_SECRET, NOW, ORIGIN, provisionPage, SECRET,
  signedInMember, type ApiHarness, type MemberSetup, type PageSetup,} from "./helpers.js";
let now = Date.parse(NOW); const testClock = { now: () => new Date(now) }; const BASE = "/v1/agents/followup";
let h: ApiHarness; let agentApp: App; let model: FakeFollowUpModel; let page: PageSetup; let calId: string; let staff: MemberSetup;
beforeAll(async () => {
  h = await createApiHarness({
    clock: testClock, publicIntake: { keySecrets: { current: KEY_SECRET }, clientIp: { header: "x-real-ip" } },});
  model = createFakeFollowUpModel();
  agentApp = createApp({
    verifier: createHs256Verifier(SECRET, { clock: testClock }), sessionCheck: createLocalStubSessionCheck(h.database.db, testClock),
    clock: testClock, db: h.database.db, generateId: randomUUID, config: { allowedOrigins: [ORIGIN] },
    followUp: { model, maxCandidatesPerRun: 50 },});
  calId = await addResource(h, h.a.tenantId, { schedule: "allWeek", name: "Fitting room" });
  page = await provisionPage(h, h.a, { resourceIds: [calId] });
  staff = await signedInMember(h.database, h.fixture, h.a.tenantId, "staff");
});
afterAll(async () => { await h?.close(); });
const ag = async (m: MemberSetup, app: App = h.app, base = BASE) => api(app, await tokenOf(m, testClock), base);
const st = async (m: MemberSetup = h.a) => followUpStatusSchema.parse((await (await ag(m)).get("")).body);
const set = (over: Partial<FollowUpSettings>, expectedRevision: number) => ({ ...DEFAULT_FOLLOW_UP_SETTINGS, ...over, expectedRevision });

describe("follow-up & other agent kinds (G-2, G-3, G-7, G-11, G-14)", () => {
  it("handles settings, kill/resume, runs/replay, review_request kind, tenancy & Bearer auth", async () => {
    const [a, s, b] = [await ag(h.a), await ag(staff), await ag(h.b)];
    expect(await st()).toEqual({
      settings: DEFAULT_FOLLOW_UP_SETTINGS, revision: 0, updatedAt: null, killed: null,
      globalKilled: false, canDraft: false, blockedBy: "disabled", costSpentMicros: 0, costCapMicros: 1_000_000, costWarning: false,
      companyBudget: { spentMicros: 0, capMicros: 3_000_000, warning: false },});
    expect((await st(staff)).revision).toBe(0);
    expect(followUpStatusOutputSchema.parse((await a.put("/settings", set({ enabled: true, maxDraftsPerDay: 5 }, 0))).body).result)
      .toMatchObject({ revision: 1, settings: { enabled: true, maxDraftsPerDay: 5 }, updatedAt: NOW });
    expectErr(await a.put("/settings", set({ enabled: true, maxDraftsPerDay: 7 }, 0)),
      409, "Conflict", { reason: "stale_revision", currentRevision: 1 });
    expect(await st(h.b)).toMatchObject({ revision: 0, settings: DEFAULT_FOLLOW_UP_SETTINGS });
    expectErr(await a.put("/settings", set({ maxDraftsPerDay: 0 }, 1)), 400, "ValidationFailed");
    expect([(await a.put("/settings", { ...set({}, 1), surprise: true })).status,
      (await a.put("/settings", set({}, 1), { key: null })).status,
      (await a.put("/settings", set({}, 1), { key: `agent:${randomUUID()}` })).status,
      (await s.post("/kill", {}, { key: `agent:${randomUUID()}` })).status,
      (await a.req("PUT", "/settings", { headers: { "Content-Type": "text/plain" } })).status,]).toEqual([400, 400, 400, 400, 400]);
    expectErr(await s.put("/settings", set({ enabled: false }, 1)), 403, "Forbidden");
    const preflight = await h.app.request(`${BASE}/settings`, {
      method: "OPTIONS", headers: { Origin: ORIGIN, "Access-Control-Request-Method": "PUT" },});
    expect([preflight.status < 300, preflight.headers.get("Access-Control-Allow-Methods")?.includes("PUT")]).toEqual([true, true]);
    expect(followUpStatusOutputSchema.parse((await s.post("/kill", { note: "Pausing while we check the wording" })).body).result.killed)
      .toEqual({ at: NOW, by: staff.actorId, note: "Pausing while we check the wording" });
    expect(await st()).toMatchObject({ killed: { by: staff.actorId }, canDraft: false, blockedBy: "tenant_killed" });
    expect([(await s.post("/resume", {})).status, (await a.post("/resume", { note: "no fields here" })).status]).toEqual([403, 400]);
    expect(followUpStatusOutputSchema.parse((await a.post("/resume", {})).body).result.killed).toBeNull();
    expect((await st()).killed).toBeNull();
    const req = await call(h.app, "POST", `/public/v1/pages/${page.key}/requests`, {
      key: randomUUID(), headers: { "X-Real-IP": "203.0.113.7" }, body: {
        resourceId: calId, startsAt: new Date(now + 48 * 3_600_000).toISOString(),
        name: "Mira Rowe", email: `mira.${randomUUID().slice(0, 8)}@haldenrowe.example`, phone: null,
        notes: "Can you resize a ring?", consent: { email: false, sms: false }, disclosureVersion: "v1", channel: "widget", website: "",},
    });
    expect(req.status).toBe(201);
    now += 28 * 3_600_000;
    const [a2, s2, b2] = [await ag(h.a), await ag(staff), await ag(h.b)];
    const [aa, sa] = [await ag(h.a, agentApp), await ag(staff, agentApp)];
    expect(await st()).toMatchObject({ canDraft: true, blockedBy: null });
    const run = followUpRunDetailSchema.parse((await aa.post("/runs", {})).body);
    expect(run).toMatchObject({ status: "completed", stopReason: null, considered: 1, drafted: 1, skipped: 0, requestedBy: h.a.actorId });
    expect(run.decisions).toEqual([expect.objectContaining({ intakeItemId: req.body.requestId, outcome: "drafted", reason: null })]);
    expect([model.prompts.length, followUpRunPageSchema.parse((await a2.get("/runs")).body).items.map((i) => i.id),
      followUpRunPageSchema.parse((await s2.get("/runs?limit=10")).body).items.length,
      followUpRunDetailSchema.parse((await a2.get(`/runs/${run.id}`)).body),]).toEqual([1, [run.id], 1, run]);
    const sends = await h.fixture.service((tx) => tx.query(
      "SELECT 1 FROM outbox WHERE tenant_id=$1 AND event_type='message.send_requested'"
      + " AND NOT (payload->>'purpose'='transactional' AND payload->>'body' LIKE '%/manage/zsm1_%')", [h.a.tenantId]));
    expect(sends.rows).toHaveLength(0);
    const rk = randomUUID();
    expect([(await aa.post("/runs", {}, { key: rk })).body.id === (await aa.post("/runs", {}, { key: rk })).body.id,
      (await sa.post("/runs", {})).status, (await aa.post("/runs", { now: true })).status,
      (await aa.post("/runs", {}, { key: `agent:${randomUUID()}` })).status,
      (await b2.get(`/runs/${run.id}`)).status, followUpRunPageSchema.parse((await b2.get("/runs")).body).items,
      (await a2.get(`/runs/${randomUUID()}`)).status, (await a2.get("/runs/not-a-uuid")).status, (await a2.get("/runs?limit=0")).status,
    ]).toEqual([true, 403, 400, 400, 404, [], 404, 400, 400]);
    expectErr(await a2.post("/runs", {}), 404, "NotFound");
    const KIND = "/v1/agents/review_request";
    const [ka, ks, kb] = [await ag(h.a, h.app, KIND), await ag(staff, h.app, KIND), await ag(h.b, h.app, KIND)];
    const cur = agentKindStatusSchema.parse((await ka.get("")).body);
    expect(cur).toMatchObject({
      agentKind: "review_request", revision: 0, canRun: false, blockedBy: "disabled", killed: null,
      costSpentMicros: 0, costCapMicros: 1_000_000, costWarning: false, settings: { enabled: false, maxCostMicrosPerDay: 1_000_000 },
      // The follow-up draft above cost 87, and every kind shows the same company figures.
      companyBudget: { spentMicros: 87, capMicros: 3_000_000, warning: false },});
    expect((await ka.put("/settings", { ...cur.settings, enabled: true, config: { timingHours: 48 }, expectedRevision: 0 })).status)
      .toBe(400);
    expect(agentKindStatusOutputSchema.parse((await ka.put("/settings", {
      ...cur.settings, enabled: true, quietStartMinute: 0, quietEndMinute: 0, maxCostMicrosPerDay: 250_000,
      config: { timingHours: 48, reviewUrl: "https://reviews.example.test/acme" }, expectedRevision: 0,
    })).body).result).toMatchObject({ revision: 1, canRun: true, costCapMicros: 250_000, settings: { enabled: true } });
    expect([(await ka.put("/settings", { ...cur.settings, expectedRevision: 0 })).status,
      (await ka.put("/settings", { ...cur.settings, config: { sendLimit: 5 }, expectedRevision: 1 })).status]).toEqual([409, 400]);
    expect(agentKindStatusOutputSchema.parse((await ks.post("/kill", { note: "Paused" })).body).result)
      .toMatchObject({ canRun: false, blockedBy: "tenant_killed" });
    expect((await ks.post("/resume", {})).status).toBe(403);
    expect(agentKindStatusOutputSchema.parse((await ka.post("/resume", {})).body).result).toMatchObject({ canRun: true, killed: null });
    expect([(await st()).killed, agentKindStatusSchema.parse((await kb.get("")).body).revision,
      (await ks.put("/settings", { ...cur.settings, expectedRevision: 1 })).status, b.get !== undefined]).toEqual([null, 0, 403, true]);
    const tok = await tokenOf(h.a, testClock);
    expect((await call(h.app, "GET", "/v1/agents/nope", { token: tok })).status).toBe(400);
    for (const [m, p, body] of [["PUT", "/settings", set({}, 0)], ["POST", "/kill", {}], ["POST", "/resume", {}]] as const)
      expect((await call(h.app, m, `/v1/agents/inquiry_followup${p}`, { token: tok, body, key: randomUUID() })).status).toBe(400);
    for (const [m, p, app] of [["GET", "", h.app], ["PUT", "/settings", h.app], ["POST", "/kill", h.app], ["POST", "/resume", h.app],
      ["GET", "/runs", h.app], ["GET", `/runs/${randomUUID()}`, h.app], ["POST", "/runs", agentApp], ["POST", "/runs", h.app],
    ] as const) {
      const r = await call(app, m, `${BASE}${p}`, m === "GET" ? {} : { body: {}, key: randomUUID() });
      expect([r.status, r.headers.get("WWW-Authenticate")]).toEqual([401, "Bearer"]);
    }
    for (const [m, p] of [["GET", ""], ["PUT", "/settings"], ["POST", "/kill"], ["POST", "/resume"]] as const)
      expect((await call(h.app, m, `${KIND}${p}`, m === "GET" ? {} : { body: {}, key: randomUUID() })).status).toBe(401);
  });
});
