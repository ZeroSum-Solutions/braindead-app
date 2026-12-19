// Read-only browser tasks (BT-1..BT-13) under the runtime role using fake runner + loopback site.
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ActionError, Conflict, NotFound, TenantDenied, ValidationFailed, type BrowserClaim } from "@zs/contracts";
import {
  ACTION_PERMISSIONS, browserConfig, createFakeBrowserRunner, createFakeTextModel,
  FAKE_MODEL_PRICES, fixturePdf, invoicePlannerAnswer, runBrowserJob, type TextModelRequest,
} from "../src/index.js";
import { openBrowserEnv, rejection } from "./edge-helpers.js";

const PW = "p4ss-PLANTED-7731-zq", USER = "buyer@clinic.example", STEP_PRICE = 10, CALL_COST = 87;
type Ans = (r: TextModelRequest) => unknown;
const runnerFor = (a: Ans = invoicePlannerAnswer) => createFakeBrowserRunner({ model: createFakeTextModel("personal_data", a) });
const trap = (fn: (pg: { forms: unknown[]; elements: unknown[] }) => unknown): Ans => {
  let hit = false;
  return (r) => {
    const i = r.input as { page: { forms: unknown[]; elements: unknown[] } | null; history: { action: string }[] };
    if (!hit && i.page && i.history.some((s) => s.action === "set_date_filter")) { hit = true; return fn(i.page); }
    return invoicePlannerAnswer(r);
  };
};
let env: Awaited<ReturnType<typeof openBrowserEnv>>;
const runJob = (w: Awaited<ReturnType<typeof env.world>>, runner = runnerFor()) =>
  runBrowserJob({ service: w.runner, runner, browserRoot: "/var/zs-browser" });

beforeAll(async () => { env = await openBrowserEnv("2026-10-20T12:00:00.000Z", 100, true); });
afterEach(async () => { await env.closeSites(); vi.restoreAllMocks(); });
afterAll(() => env?.close());

describe("browser tasks (BT-1..BT-13)", () => {
  it("downloads invoices, bills wallet, respects daily cap and isolates tenants/profile", async () => {
    const w = await env.world(), req = await w.requestRun(), runner = runnerFor();
    expect(req.result).toMatchObject({ status: "queued", month: "2026-09", artifactCount: 0 });
    expect((await w.wallet()).reserved).toBe(0);
    expect((await runJob(w, runner))?.run).toMatchObject({ status: "completed", stopReason: null, steps: 5, attempt: 1 });
    const det = await w.sessionFor(w.owner).getRun(req.result.id);
    expect(det.artifacts.map((a) => a.name)).toEqual(["2026-09-001.pdf", "2026-09-002.pdf"]);
    expect(det.artifacts.every((a) => a.kind === "invoice_pdf")).toBe(true);
    expect(w.store.keys().every((k) => k.startsWith(`tenants/${w.tenantId}/browser-runs/${req.result.id}/`))).toBe(true);
    const f = await w.sessionFor(w.owner).getArtifact(req.result.id, det.artifacts[0]!.id);
    expect(new TextDecoder().decode(f.bytes.slice(0, 5))).toBe("%PDF-");
    expect(await env.count("SELECT count(*) AS n FROM intake_items WHERE tenant_id=$1", [w.tenantId])).toBe(0);
    expect(await w.wallet()).toMatchObject({ reserved: 0, balance: 100_000 - 5 * STEP_PRICE });
    expect([(await w.events(req.result.id)).length, det.run.costMicros, runner.profiles.length]).toEqual([6, 6 * CALL_COST, 1]);

    const b = await env.world({ maxRunsPerDay: 1 }), bo = b.sessionFor(b.owner);
    await b.requestRun(); expect(await rejection(b.requestRun())).toBeInstanceOf(Conflict);
    expect(await bo.getStatus()).toMatchObject({ blockedBy: "daily_cap", runsToday: 1 });
    expect((await bo.listRuns()).items).toHaveLength(1);
    await runJob(b);

    await expect(bo.getRun(req.result.id)).rejects.toBeInstanceOf(NotFound);
    await expect(bo.getArtifact(req.result.id, det.artifacts[0]!.id)).rejects.toBeInstanceOf(NotFound);
    for (const t of ["browser_runs", "browser_run_events", "browser_run_artifacts", "browser_targets", "browser_credentials"]) {
      const seen = await env.database.db.tenant(b.tenantId, async (tx) =>
        (await tx.query(`SELECT 1 FROM ${t} WHERE tenant_id=$1`, [w.tenantId])).rowCount);
      expect(seen, t).toBe(0);
    }
    const badReq = bo.requestRun({ targetId: w.targetId, month: "2026-09", tenantId: w.tenantId }, randomUUID());
    expect((await rejection(badReq)).name).toBe("ValidationFailed");
    await expect(bo.requestRun({ targetId: w.targetId, month: "2026-09" }, randomUUID())).rejects.toBeInstanceOf(NotFound);
    expect(runner.profiles[0]).toBe(`/var/zs-browser/${w.tenantId}/${w.targetId}/profile`);
    expect(runner.profiles[0]).not.toContain(b.tenantId);

    const base = { expectedRevision: 0, name: "Other", taskKind: "supplier_invoice_download" as const,
      allowedOrigins: ["https://portal.example"], allowedPaths: ["/invoices"], assetPaths: [], signInPath: "/login", enabled: false };
    const wo = w.sessionFor(w.owner);
    await expect(wo.saveTarget({ ...base, secretRef: `browser/${randomUUID()}/supplier` }, randomUUID()))
      .rejects.toBeInstanceOf(ValidationFailed);
    const strict = browserConfig({ stepPrice: STEP_PRICE, modelPrices: FAKE_MODEL_PRICES, stepModelReserveMicros: 100 });
    await expect(w.sessionFor(w.owner, strict).saveTarget({ ...base, allowedOrigins: [w.site.origin] }, randomUUID()))
      .rejects.toBeInstanceOf(ValidationFailed);
    expect((await rejection(wo.saveTarget({ ...base, enabled: true }, randomUUID()))).name).toBe("ValidationFailed");
  });

  it("enforces origin_denied, write_refused, write_tasks_disabled and needs_vision", async () => {
    const w = await env.world({ extraHtml: `<a href="{{outside}}/invoices/2026-09-001.pdf">Mirror</a>` });
    const req = await w.requestRun(), r = runnerFor(trap((pg) => ({
      action: "click_link", href: (pg.elements as { text: string; href: string }[]).find((e) => e.text === "Mirror")!.href,
    })));
    expect((await runJob(w, r))?.run).toMatchObject({ status: "stopped", stopReason: "origin_denied" });
    expect([w.site.outsideHits(), r.sent.some((x) => x.url.startsWith(w.site.outsideOrigin))]).toEqual([0, false]);
    expect((await w.events(req.result.id)).at(-1)).toMatchObject({ action: "stop", origin: w.site.outsideOrigin });

    const err = await runnerFor().execute({ runId: randomUUID(), approvalId: randomUUID() }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Conflict);
    expect((err as Conflict).details).toMatchObject({ reason: "write_tasks_disabled" });
    expect(ACTION_PERMISSIONS["browser.submit"]).toBeUndefined();
    const wv = await env.world(); await wv.requestRun();
    const vr = runnerFor((q) => (q.input as { page: unknown }).page
      ? { action: "stop", reason: "needs_vision" } : invoicePlannerAnswer(q));
    expect((await runJob(wv, vr))?.run).toMatchObject({ status: "stopped", stopReason: "needs_vision", steps: 1 });
  });

  it.each([
    ["second form", `<form method="post" action="/invoices/archive"><input name="x"></form>`, () => ({ action: "submit_form", index: 1 })],
    ["GET delete", `<a href="/delete?id=42">Remove</a>`, () => ({ action: "click_link", href: "/delete?id=42" })],
    ["POST button", `<button data-requests="POST /invoices/archive">Archive</button>`, () => ({ action: "click_button", index: 1 })],
    ["link handler GET delete", `<a href="/invoices/2026-09-001.pdf?via=handler" data-requests="GET /delete?id=42">Open</a>`,
      () => ({ action: "click_link", href: "/invoices/2026-09-001.pdf?via=handler" })],
  ])("ends write_refused on %s without hitting delete", async (_l, html, fn) => {
    const w = await env.world({ extraHtml: html }); await w.requestRun();
    expect((await runJob(w, runnerFor(trap(fn))))?.run).toMatchObject({ status: "stopped", stopReason: "write_refused" });
    expect(w.site.deleteHits()).toBe(0);
    expect(w.site.requests.filter((r) => r.method !== "GET").map((r) => r.path)).toEqual(["/login"]);
    expect(w.site.requests.some((r) => r.path.startsWith("/delete"))).toBe(false);
  });

  it("hides password/query strings, enforces personal_data lane and kills/caps/leases/artifacts", async () => {
    const logs: string[] = [], tbls = ["browser_runs", "browser_run_events",
      "browser_run_artifacts", "browser_targets", "browser_credentials", "outbox"];
    for (const m of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, m).mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(" ")); });
    }
    const w = await env.world(), req = await w.requestRun(), r = runnerFor();
    expect((await runJob(w, r))?.run.status).toBe("completed");
    expect(w.site.requests.some((x) => x.path === "/invoices/2026-09-001.pdf")).toBe(true);
    const dump = JSON.stringify({ prompts: r.modelRequests, detail: await w.sessionFor(w.owner).getRun(req.result.id),
      status: await w.sessionFor(w.owner).getStatus(), keys: w.store.keys(), logs,
      rows: await Promise.all(tbls.map((t) => env.rows(`SELECT * FROM ${t} WHERE tenant_id=$1`, [w.tenantId]))) });
    expect(dump).not.toContain(PW);
    const ev = await w.events(req.result.id);
    expect(ev.every((e) => !(e.path ?? "").includes("?")) && ev.some((e) => e.action === "set_date_filter")).toBe(true);

    await w.requestRun(); const l = await w.claim();
    for (const usage of [
      { lane: "no_personal_data" as const, model: "fake-follow-up", inputTokens: 1, outputTokens: 1 },
      { lane: "personal_data" as const, model: "unpriced-model", inputTokens: 1, outputTokens: 1 },
    ]) await expect(w.runner.appendEvent(l, { action: "open", url: `${w.site.origin}/login`, usage }))
      .rejects.toBeInstanceOf(ValidationFailed);
    await w.runner.finish(l, { outcome: "stopped", reason: "runner_error" });
    await w.requestRun();
    const bad = createFakeBrowserRunner({ model: { ...createFakeTextModel("personal_data"), lane: "no_personal_data" } as never });
    expect((await runJob(w, bad))?.run).toMatchObject({ status: "stopped", stopReason: "runner_error", steps: 0 });

    const wk = await env.world(), rk = await wk.requestRun(); let n = 0;
    const ka: Ans = async (q) => {
      if (++n === 3) await wk.sessionFor(wk.staff).kill({ note: "wrong supplier" }, randomUUID());
      return invoicePlannerAnswer(q);
    };
    expect((await runJob(wk, runnerFor(ka)))?.run).toMatchObject({ status: "stopped", stopReason: "killed", steps: 3 });
    expect(wk.site.requests.some((x) => x.path.endsWith(".pdf"))).toBe(false);
    expect(await wk.wallet()).toMatchObject({ reserved: 0, balance: 100_000 - 3 * STEP_PRICE });
    expect((await wk.events(rk.result.id)).filter((e) => e.action !== "stop")).toHaveLength(3);
    expect((await wk.sessionFor(wk.owner).getStatus()).killed).not.toBeNull();
    await expect(wk.sessionFor(wk.staff).resume({}, randomUUID())).rejects.toBeInstanceOf(ActionError);
    await expect(wk.requestRun()).rejects.toBeInstanceOf(Conflict);
    await wk.sessionFor(wk.owner).resume({}, randomUUID());
    expect((await wk.sessionFor(wk.owner).getStatus()).killed).toBeNull();

    await wk.requestRun({ maxSteps: 2 });
    expect((await runJob(wk))?.run).toMatchObject({ status: "stopped", stopReason: "step_cap", steps: 2 });
    await wk.requestRun({ deadlineMs: 1000 });
    expect((await runJob(wk, runnerFor((q) => { env.clk.add(2000); return invoicePlannerAnswer(q); })))?.run)
      .toMatchObject({ status: "stopped", stopReason: "deadline" });
    await wk.requestRun({ maxCostMicros: 100 });
    expect((await runJob(wk))?.run).toMatchObject({ status: "stopped", stopReason: "cost_cap", steps: 1, costMicros: CALL_COST });
    const wo = wk.sessionFor(wk.owner), st = await wo.getStatus();
    await wo.updateSettings(
      { expectedRevision: st.revision, enabled: false, maxRunsPerDay: 5, maxCostMicrosPerDay: 1_000_000 }, randomUUID());
    expect((await rejection(wk.requestRun())).details).toMatchObject({ reason: "disabled" });
    expect((await rejection(wo.updateSettings(
      { expectedRevision: st.revision, enabled: true, maxRunsPerDay: 5, maxCostMicrosPerDay: 1 }, randomUUID()))).details)
      .toMatchObject({ reason: "stale_revision" });

    const low = await env.world({ credit: 100 }); await low.requestRun(); expect(await runJob(low)).toBeNull();
    expect((await env.rows("SELECT status,stop_reason,steps FROM browser_runs WHERE tenant_id=$1", [low.tenantId]))[0])
      .toMatchObject({ status: "stopped", stop_reason: "insufficient_funds", steps: 0 });
    expect([low.site.requests, await low.wallet()]).toEqual([[], expect.objectContaining({ balance: 100, reserved: 0 })]);

    const nc = await env.world({ credentials: false }); await nc.requestRun(); expect(await runJob(nc)).toBeNull();
    expect((await env.rows("SELECT stop_reason FROM browser_runs WHERE tenant_id=$1", [nc.tenantId]))[0]?.stop_reason).toBe("needs_owner");
    expect(await nc.wallet()).toMatchObject({ balance: 100_000, reserved: 0 });
    expect(await env.rows("SELECT 1 FROM wallet_ledger WHERE tenant_id=$1 AND kind='capture'", [nc.tenantId])).toEqual([]);

    const wl = await env.world(), rl = await wl.requestRun(), c1 = (await wl.runner.claim()) as BrowserClaim;
    expect(c1).toMatchObject({ runId: rl.result.id, attempt: 1, tenantId: wl.tenantId, targetId: wl.targetId });
    expect(c1.credentials).toEqual({ username: USER, password: PW });
    expect(await wl.wallet()).toMatchObject({ reserved: 25 * STEP_PRICE });
    env.clk.add(env.config.leaseMs + 1);
    const stale = { runId: c1.runId, token: c1.leaseToken };
    await expect(wl.runner.control(stale)).rejects.toBeInstanceOf(TenantDenied);
    const c2 = (await wl.runner.claim()) as BrowserClaim;
    expect([c2.runId, c2.attempt, c2.leaseToken !== c1.leaseToken]).toEqual([c1.runId, 2, true]);
    expect(await wl.wallet()).toMatchObject({ reserved: 25 * STEP_PRICE });
    await expect(wl.runner.control(stale)).rejects.toBeInstanceOf(TenantDenied);
    await expect(wl.runner.appendEvent(stale, { action: "open" })).rejects.toBeInstanceOf(TenantDenied);
    const l2 = { runId: c2.runId, token: c2.leaseToken };
    expect((await wl.runner.finish(l2, { outcome: "stopped", reason: "runner_error" })).status).toBe("stopped");
    expect((await wl.runner.finish(l2, { outcome: "read_done" })).status).toBe("stopped");
    expect(await wl.wallet()).toMatchObject({ reserved: 0, balance: 100_000 });

    const sr = await wl.requestRun({ deadlineMs: 1000 }); await wl.runner.claim();
    expect(await wl.runner.closeStalledRuns()).toBe(0);
    env.clk.add(1000 + env.config.stallGraceMs + 1000);
    expect(await wl.runner.closeStalledRuns()).toBe(1);
    expect(await wl.run(sr.result.id)).toMatchObject({ status: "stopped", stopReason: "stalled" });
    expect(await wl.wallet()).toMatchObject({ reserved: 0, balance: 100_000 });

    await wl.requestRun(); await wl.requestRun();
    const [one, two] = [(await wl.runner.claim())!, (await wl.runner.claim())!];
    await expect(wl.runner.control({ runId: one.runId, token: two.leaseToken })).rejects.toBeInstanceOf(TenantDenied);
    await expect(wl.runner.putArtifact({ runId: two.runId, token: one.leaseToken },
      { kind: "invoice_pdf", name: "x.pdf", bytes: fixturePdf("x") })).rejects.toBeInstanceOf(TenantDenied);
    await expect(wl.runner.control({ runId: randomUUID(), token: one.leaseToken })).rejects.toBeInstanceOf(TenantDenied);
    const l1 = { runId: one.runId, token: one.leaseToken };
    for (const bytes of [new TextEncoder().encode("<html>"), new Uint8Array()]) {
      await expect(wl.runner.putArtifact(l1, { kind: "invoice_pdf", name: "a.pdf", bytes })).rejects.toBeInstanceOf(ValidationFailed);
    }
    const first = await wl.runner.putArtifact(l1, { kind: "invoice_pdf", name: "../../etc/<x>.pdf", bytes: fixturePdf("a") });
    expect(await wl.runner.putArtifact(l1, { kind: "invoice_pdf", name: "renamed.pdf", bytes: fixturePdf("a") }))
      .toEqual({ id: first.id, duplicate: true });
    const [art] = await env.rows<{ name: string }>("SELECT name FROM browser_run_artifacts WHERE tenant_id=$1 AND id=$2",
      [wl.tenantId, first.id]);
    expect(art!.name).not.toMatch(/[\\/<>]/);
    for (const c of [one, two]) {
      await wl.runner.finish({ runId: c.runId, token: c.leaseToken }, { outcome: "stopped", reason: "runner_error" });
    }
  });
});
