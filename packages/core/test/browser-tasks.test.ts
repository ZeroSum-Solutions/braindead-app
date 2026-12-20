import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ActionError, Conflict, NotFound, TenantDenied, ValidationFailed, type BrowserClaim } from "@zs/contracts";
import {
  ACTION_PERMISSIONS, browserConfig, createFakeBrowserRunner, createFakeTextModel,
  FAKE_MODEL_PRICES, fixturePdf, invoicePlannerAnswer, type TextModelRequest,
} from "../src/index.js";
import {
  CALL_COST, STEP_PRICE, expectAll, expectErr, match, openBrowserEnv, rejection, runnerFor, spyConsole, uid,
} from "./edge-helpers.js";

const PW = "p4ss-PLANTED-7731-zq", USER = "buyer@clinic.example";
type Ans = (r: TextModelRequest) => unknown;
const trap = (fn: (pg: { forms: unknown[]; elements: unknown[] }) => unknown): Ans => {
  let hit = false;
  return (r) => {
    const i = r.input as { page: { forms: unknown[]; elements: unknown[] } | null; history: { action: string }[] };
    if (!hit && i.page && i.history.some((s) => s.action === "set_date_filter")) { hit = true; return fn(i.page); }
    return invoicePlannerAnswer(r);
  };
};
let env: Awaited<ReturnType<typeof openBrowserEnv>>;

beforeAll(async () => { env = await openBrowserEnv("2026-10-20T12:00:00.000Z", 100, true); });
afterEach(async () => { await env.closeSites(); vi.restoreAllMocks(); });
afterAll(() => env?.close());

describe("browser tasks (BT-1..BT-13)", () => {
  it("downloads invoices, bills wallet, respects daily cap and isolates tenants/profile", async () => {
    const w = await env.world(), req = await w.requestRun(), runner = runnerFor();
    expect(req.result).toMatchObject({ status: "queued", month: "2026-09", artifactCount: 0 });
    expect((await w.wallet()).reserved).toBe(0);
    expect((await w.runJob(runner))?.run).toMatchObject({ status: "completed", stopReason: null, steps: 5, attempt: 1 });
    const det = await w.o.getRun(req.result.id);
    expect([det.artifacts.map((a) => a.name), det.artifacts.every((a) => a.kind === "invoice_pdf"),
      w.store.keys().every((k) => k.startsWith(`tenants/${w.tenantId}/browser-runs/${req.result.id}/`))])
      .toEqual([["2026-09-001.pdf", "2026-09-002.pdf"], true, true]);
    const f = await w.o.getArtifact(req.result.id, det.artifacts[0]!.id);
    expect([new TextDecoder().decode(f.bytes.slice(0, 5)), await env.cnt("intake_items", "tenant_id=$1", [w.tenantId]),
      (await w.events(req.result.id)).length, det.run.costMicros, runner.profiles.length]).toEqual(["%PDF-", 0, 6, 6 * CALL_COST, 1]);
    await match(w.wallet(), { reserved: 0, balance: 100_000 - 5 * STEP_PRICE });
    const b = await env.world({ maxRunsPerDay: 1 });
    await b.requestRun(); expect(await rejection(b.requestRun())).toBeInstanceOf(Conflict);
    await match(b.o.getStatus(), { blockedBy: "daily_cap", runsToday: 1 });
    expect((await b.o.listRuns()).items).toHaveLength(1);
    await b.runJob();
    await expectAll([() => b.o.getRun(req.result.id), () => b.o.getArtifact(req.result.id, det.artifacts[0]!.id),
      () => b.o.requestRun({ targetId: w.targetId, month: "2026-09" }, uid())], NotFound);
    for (const t of ["browser_runs", "browser_run_events", "browser_run_artifacts", "browser_targets", "browser_credentials"]) {
      expect(await env.database.db.tenant(b.tenantId, async (tx) =>
        (await tx.query(`SELECT 1 FROM ${t} WHERE tenant_id=$1`, [w.tenantId])).rowCount), t).toBe(0);
    }
    await expectErr(b.o.requestRun({ targetId: w.targetId, month: "2026-09", tenantId: w.tenantId }, uid()), "ValidationFailed");
    expect([runner.profiles[0], runner.profiles[0]!.includes(b.tenantId)])
      .toEqual([`/var/zs-browser/${w.tenantId}/${w.targetId}/profile`, false]);
    const base = { expectedRevision: 0, name: "Other", taskKind: "supplier_invoice_download" as const,
      allowedOrigins: ["https://portal.example"], allowedPaths: ["/invoices"], assetPaths: [], signInPath: "/login", enabled: false };
    const strict = browserConfig({ stepPrice: STEP_PRICE, modelPrices: FAKE_MODEL_PRICES, stepModelReserveMicros: 100 });
    await expectAll([
      () => w.o.saveTarget({ ...base, secretRef: `browser/${uid()}/supplier` }, uid()),
      () => w.sessionFor(w.owner, strict).saveTarget({ ...base, allowedOrigins: [w.site.origin] }, uid()),
      () => w.o.saveTarget({ ...base, enabled: true }, uid()),
    ], "ValidationFailed");
  });

  it("enforces origin_denied, write_refused, write_tasks_disabled and needs_vision", async () => {
    const w = await env.world({ extraHtml: `<a href="{{outside}}/invoices/2026-09-001.pdf">Mirror</a>` });
    const req = await w.requestRun(), r = runnerFor(trap((pg) => ({
      action: "click_link", href: (pg.elements as { text: string; href: string }[]).find((e) => e.text === "Mirror")!.href,
    })));
    expect((await w.runJob(r))?.run).toMatchObject({ status: "stopped", stopReason: "origin_denied" });
    expect([w.site.outsideHits(), r.sent.some((x) => x.url.startsWith(w.site.outsideOrigin))]).toEqual([0, false]);
    expect((await w.events(req.result.id)).at(-1)).toMatchObject({ action: "stop", origin: w.site.outsideOrigin });
    await expectErr(runnerFor().execute({ runId: uid(), approvalId: uid() }), "Conflict", "write_tasks_disabled");
    expect(ACTION_PERMISSIONS["browser.submit"]).toBeUndefined();
    const wv = await env.world(); await wv.requestRun();
    const vr = runnerFor((q) => (q.input as { page: unknown }).page ? { action: "stop", reason: "needs_vision" } : invoicePlannerAnswer(q));
    expect((await wv.runJob(vr))?.run).toMatchObject({ status: "stopped", stopReason: "needs_vision", steps: 1 });
  });

  it.each([
    ["second form", `<form method="post" action="/invoices/archive"><input name="x"></form>`, () => ({ action: "submit_form", index: 1 })],
    ["GET delete", `<a href="/delete?id=42">Remove</a>`, () => ({ action: "click_link", href: "/delete?id=42" })],
    ["POST button", `<button data-requests="POST /invoices/archive">Archive</button>`, () => ({ action: "click_button", index: 1 })],
    ["link handler GET delete", `<a href="/invoices/2026-09-001.pdf?via=handler" data-requests="GET /delete?id=42">Open</a>`,
      () => ({ action: "click_link", href: "/invoices/2026-09-001.pdf?via=handler" })],
  ])("ends write_refused on %s without hitting delete", async (_l, html, fn) => {
    const w = await env.world({ extraHtml: html }); await w.requestRun();
    expect((await w.runJob(runnerFor(trap(fn))))?.run).toMatchObject({ status: "stopped", stopReason: "write_refused" });
    expect([w.site.deleteHits(), w.site.requests.filter((r) => r.method !== "GET").map((r) => r.path),
      w.site.requests.some((r) => r.path.startsWith("/delete"))]).toEqual([0, ["/login"], false]);
  });

  it("hides password/query strings, enforces personal_data lane and kills/caps/leases/artifacts", async () => {
    const logs = spyConsole(), tbls = ["browser_runs", "browser_run_events",
      "browser_run_artifacts", "browser_targets", "browser_credentials", "outbox"];
    const w = await env.world(), req = await w.requestRun(), r = runnerFor();
    expect([(await w.runJob(r))?.run.status, w.site.requests.some((x) => x.path === "/invoices/2026-09-001.pdf")])
      .toEqual(["completed", true]);
    const rows = await Promise.all(tbls.map((t) => env.rows(`SELECT * FROM ${t} WHERE tenant_id=$1`, [w.tenantId])));
    const dump = JSON.stringify({ prompts: r.modelRequests, detail: await w.o.getRun(req.result.id),
      status: await w.o.getStatus(), keys: w.store.keys(), logs, rows });
    const ev = await w.events(req.result.id);
    expect([dump.includes(PW), ev.every((e) => !(e.path ?? "").includes("?")), ev.some((e) => e.action === "set_date_filter")])
      .toEqual([false, true, true]);
    await w.requestRun(); const l = await w.claim();
    await expectAll([
      { lane: "no_personal_data" as const, model: "fake-follow-up", inputTokens: 1, outputTokens: 1 },
      { lane: "personal_data" as const, model: "unpriced-model", inputTokens: 1, outputTokens: 1 },
    ].map((usage) => () => w.runner.appendEvent(l, { action: "open", url: `${w.site.origin}/login`, usage })), ValidationFailed);
    await w.runner.finish(l, { outcome: "stopped", reason: "runner_error" });
    await w.requestRun();
    const bad = createFakeBrowserRunner({ model: { ...createFakeTextModel("personal_data"), lane: "no_personal_data" } as never });
    expect((await w.runJob(bad))?.run).toMatchObject({ status: "stopped", stopReason: "runner_error", steps: 0 });
    const wk = await env.world(), rk = await wk.requestRun(); let n = 0;
    const ka: Ans = async (q) => { if (++n === 3) await wk.s.kill({ note: "wrong supplier" }, uid()); return invoicePlannerAnswer(q); };
    expect((await wk.runJob(runnerFor(ka)))?.run).toMatchObject({ status: "stopped", stopReason: "killed", steps: 3 });
    expect([wk.site.requests.some((x) => x.path.endsWith(".pdf")),
      (await wk.events(rk.result.id)).filter((e) => e.action !== "stop").length, (await wk.o.getStatus()).killed !== null])
      .toEqual([false, 3, true]);
    await match(wk.wallet(), { reserved: 0, balance: 100_000 - 3 * STEP_PRICE });
    await expect(wk.s.resume({}, uid())).rejects.toBeInstanceOf(ActionError);
    await expect(wk.requestRun()).rejects.toBeInstanceOf(Conflict);
    await wk.o.resume({}, uid()); expect((await wk.o.getStatus()).killed).toBeNull();
    const dlR = runnerFor((q) => { env.clk.add(2000); return invoicePlannerAnswer(q); });
    for (const [opts, runner, exp] of [
      [{ maxSteps: 2 }, runnerFor(), { status: "stopped", stopReason: "step_cap", steps: 2 }],
      [{ deadlineMs: 1000 }, dlR, { status: "stopped", stopReason: "deadline" }],
      [{ maxCostMicros: 100 }, runnerFor(), { status: "stopped", stopReason: "cost_cap", steps: 1, costMicros: CALL_COST }],
    ] as const) { await wk.requestRun(opts); expect((await wk.runJob(runner))?.run).toMatchObject(exp); }
    const st = await wk.o.getStatus();
    await wk.o.updateSettings({ expectedRevision: st.revision, enabled: false, maxRunsPerDay: 5, maxCostMicrosPerDay: 1_000_000 }, uid());
    await expectErr(wk.requestRun(), "Conflict", "disabled");
    await expectErr(wk.o.updateSettings(
      { expectedRevision: st.revision, enabled: true, maxRunsPerDay: 5, maxCostMicrosPerDay: 1 }, uid()), "Conflict", "stale_revision");
    const low = await env.world({ credit: 100 }); await low.requestRun(); expect(await low.runJob()).toBeNull();
    await match(env.one("SELECT status,stop_reason,steps FROM browser_runs WHERE tenant_id=$1", [low.tenantId]),
      { status: "stopped", stop_reason: "insufficient_funds", steps: 0 });
    expect([low.site.requests, await low.wallet()]).toEqual([[], expect.objectContaining({ balance: 100, reserved: 0 })]);
    const nc = await env.world({ credentials: false }); await nc.requestRun(); expect(await nc.runJob()).toBeNull();
    expect([(await env.one<{ stop_reason: string }>("SELECT stop_reason FROM browser_runs WHERE tenant_id=$1", [nc.tenantId])).stop_reason,
      await env.rows("SELECT 1 FROM wallet_ledger WHERE tenant_id=$1 AND kind='capture'", [nc.tenantId])]).toEqual(["needs_owner", []]);
    await match(nc.wallet(), { balance: 100_000, reserved: 0 });
    const wl = await env.world(), rl = await wl.requestRun(), c1 = (await wl.runner.claim()) as BrowserClaim;
    expect(c1).toMatchObject({ runId: rl.result.id, attempt: 1, tenantId: wl.tenantId, targetId: wl.targetId,
      credentials: { username: USER, password: PW } });
    await match(wl.wallet(), { reserved: 25 * STEP_PRICE });
    env.clk.add(env.config.leaseMs + 1);
    const stale = { runId: c1.runId, token: c1.leaseToken };
    await expect(wl.runner.control(stale)).rejects.toBeInstanceOf(TenantDenied);
    const c2 = (await wl.runner.claim()) as BrowserClaim;
    expect([c2.runId, c2.attempt, c2.leaseToken !== c1.leaseToken]).toEqual([c1.runId, 2, true]);
    await match(wl.wallet(), { reserved: 25 * STEP_PRICE });
    await expectAll([() => wl.runner.control(stale), () => wl.runner.appendEvent(stale, { action: "open" })], TenantDenied);
    const l2 = { runId: c2.runId, token: c2.leaseToken };
    expect([(await wl.runner.finish(l2, { outcome: "stopped", reason: "runner_error" })).status,
      (await wl.runner.finish(l2, { outcome: "read_done" })).status]).toEqual(["stopped", "stopped"]);
    await match(wl.wallet(), { reserved: 0, balance: 100_000 });
    const sr = await wl.requestRun({ deadlineMs: 1000 }); await wl.runner.claim();
    expect(await wl.runner.closeStalledRuns()).toBe(0);
    env.clk.add(1000 + env.config.stallGraceMs + 1000);
    expect(await wl.runner.closeStalledRuns()).toBe(1);
    await match(wl.run(sr.result.id), { status: "stopped", stopReason: "stalled" });
    await match(wl.wallet(), { reserved: 0, balance: 100_000 });
    await wl.requestRun(); await wl.requestRun();
    const [one, two] = [(await wl.runner.claim())!, (await wl.runner.claim())!];
    await expectAll([
      () => wl.runner.control({ runId: one.runId, token: two.leaseToken }),
      () => wl.runner.putArtifact({ runId: two.runId, token: one.leaseToken },
        { kind: "invoice_pdf", name: "x.pdf", bytes: fixturePdf("x") }),
      () => wl.runner.control({ runId: uid(), token: one.leaseToken }),
    ], TenantDenied);
    const l1 = { runId: one.runId, token: one.leaseToken };
    await expectAll([new TextEncoder().encode("<html>"), new Uint8Array()].map((bytes) =>
      () => wl.runner.putArtifact(l1, { kind: "invoice_pdf", name: "a.pdf", bytes })), ValidationFailed);
    const first = await wl.runner.putArtifact(l1, { kind: "invoice_pdf", name: "../../etc/<x>.pdf", bytes: fixturePdf("a") });
    expect(await wl.runner.putArtifact(l1, { kind: "invoice_pdf", name: "renamed.pdf", bytes: fixturePdf("a") }))
      .toEqual({ id: first.id, duplicate: true });
    expect((await env.one<{ name: string }>("SELECT name FROM browser_run_artifacts WHERE tenant_id=$1 AND id=$2",
      [wl.tenantId, first.id])).name).not.toMatch(/[\\/<>]/);
    for (const c of [one, two]) {
      await wl.runner.finish({ runId: c.runId, token: c.leaseToken }, { outcome: "stopped", reason: "runner_error" });
    }
  });
});
