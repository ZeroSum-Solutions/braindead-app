import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createFakeBrowserRunner, createInvoicePlanner, fixturePdf, invoicePlannerAnswer, runBrowserJob, type TextModelRequest } from "../src/index.js";
import { createSecretRedactor } from "../src/browser/redact.js";
import { CALL_COST, openBrowserEnv, runnerFor, spyConsole } from "./edge-helpers.js";

const U = "alice.planted@clinic.example", P = "Zq-PLANTED-pw-4417";
const ECHO_HTML = [
  `<p>Welcome ${U}! Your password is ${P}. SHOUTING: ${U.toUpperCase()} ${P.toLowerCase()}</p>`,
  `<form method="get" action="/invoices/profile"><input name="who" value="${U}"><input name="${P}"></form>`,
  `<a href="/invoices/profile?u=${encodeURIComponent(U)}&p=${encodeURIComponent(P)}" title="${P}">Profile of ${U}</a>`,
  `<a href="/users/${U}/settings">Settings</a>`,
  `<button data-requests="GET /invoices/ping?u=${U}">Ping ${P}</button>`,
].join("\n");
const leaks = (t: string) => [U, P, encodeURIComponent(U), encodeURIComponent(P)].filter((f) => t.toLowerCase().includes(f.toLowerCase()));
let env: Awaited<ReturnType<typeof openBrowserEnv>>;
const world = (creds = { username: U, password: P }, opts: { redirect?: string; extraHtml?: string } = {}) =>
  env.world({
    ...creds, allowedPaths: ["/invoices", "/users"], redirect: opts.redirect ?? `/users/${U}`, extraHtml: opts.extraHtml ?? ECHO_HTML,
    invoices: [
      { name: "2026-09-001.pdf", bytes: fixturePdf("one") },
      { name: `${U}-2026-09.pdf`, bytes: fixturePdf("u") }, { name: `${P}.pdf`, bytes: fixturePdf("p") },
    ],
  });
const rowsOf = async (w: Awaited<ReturnType<typeof env.world>>, id: string) => ({
  detail: await w.o.getRun(id),
  events: await env.rows("SELECT t::text AS row FROM browser_run_events t WHERE tenant_id=$1", [w.tenantId]),
  artifacts: await env.rows("SELECT t::text AS row FROM browser_run_artifacts t WHERE tenant_id=$1", [w.tenantId]),
});

beforeAll(async () => { env = await openBrowserEnv(); });
afterEach(async () => { await env.closeSites(); vi.restoreAllMocks(); });
afterAll(() => env?.close());

describe("credentials, billing and redactor protocol (BT-8..BT-10)", () => {
  it("redacts echoed and hook values everywhere and bills rejected planner answers", async () => {
    const logs = spyConsole(), w = await world(), req = await w.requestRun(), r = runnerFor();
    expect((await w.runJob(r))?.run.status).toBe("completed");
    for (const p of [`/users/${U}`, `/invoices/${U}-2026-09.pdf`, `/invoices/${P}.pdf`]) {
      expect(w.site.requests.some((x) => x.path === p)).toBe(true);
    }
    const prompts = r.modelRequests.join("\n"), dump = await rowsOf(w, req.result.id);
    expect([prompts.includes("{{username}}") && prompts.includes("{{password}}"), leaks(prompts), dump.detail.artifacts.length,
      leaks(JSON.stringify(dump.detail.artifacts.map((a) => a.name))),
      leaks(JSON.stringify({ ...dump, keys: w.store.keys(), logs,
        runs: await env.rows("SELECT t::text AS row FROM browser_runs t WHERE tenant_id=$1", [w.tenantId]) }))])
      .toEqual([true, [], 3, [], []]);
    const w2 = await world(), q2 = await w2.requestRun();
    const d2 = await runBrowserJob({
      service: w2.runner, browserRoot: "/var/zs-browser",
      runner: {
        async plan({ claim, hooks }) {
          const admission = await hooks.beforeStep();
          await hooks.recordStep({ action: "open", step: admission.stop === null ? admission.step : 0, url: `${claim.target.allowedOrigins[0]}/users/${encodeURIComponent(U)}/${P}` });
          await hooks.saveArtifact({ kind: "invoice_pdf", name: `${P.toUpperCase()}-${U}.pdf`, bytes: fixturePdf("hook") });
          return { outcome: "read_done", steps: 1, artifacts: 1 };
        },
        async execute(): Promise<never> { throw new Error("unused"); },
      },
    });
    expect([d2?.run.status, leaks(JSON.stringify(await rowsOf(w2, q2.result.id)))]).toEqual(["completed", []]);
    const w3 = await world(), q3 = await w3.requestRun(); let calls = 0;
    const d3 = await w3.runJob(runnerFor((q: TextModelRequest) => {
      calls += 1; return (q.input as { page: unknown }).page ? { action: "fly", to: "the moon" } : invoicePlannerAnswer(q);
    }));
    expect(d3?.run).toMatchObject({ status: "stopped", stopReason: "model_error", steps: 1, costMicros: 2 * CALL_COST });
    const ev = await w3.events(q3.result.id);
    expect([calls, ev.map((e) => e.action), ev[1]!.model !== null, Number(ev[1]!.cost_micros)])
      .toEqual([2, ["open", "stop"], true, CALL_COST]);
  });

  it("reports what the model billed when the step fails after the answer (BT-9)", async () => {
    const w = await world(), broken = { model: createInvoicePlanner(), fetch: async () => { throw new Error("connection reset"); } };
    const missing = [{ action: "submit_form", index: 9 }, { action: "click_link", href: "/none" }, { action: "set_date_filter", month: "2026-09" },
      { action: "sign_in", fields: { username: "{{username}}", password: "{{password}}" } }];
    for (const runner of [...missing.map((answer) => runnerFor(() => answer)), createFakeBrowserRunner(broken)]) {
      const { id } = (await w.requestRun()).result;
      expect((await w.runJob(runner))?.run).toMatchObject({ status: "stopped", stopReason: "runner_error", steps: 0, costMicros: CALL_COST });
      expect((await w.events(id)).map((e) => [e.action, e.model !== null])).toEqual([["stop", true]]);
    }
    // A refused address that cannot be stored as it is, and a refused sign-in, keep their own reason.
    for (const [url, stopReason, path] of [["mailto:billing@supplier.example", "origin_denied", null],
      [`${w.site.origin}/${"a".repeat(600)}`, "write_refused", `/${"a".repeat(499)}`]] as const) {
      const { id } = (await w.requestRun()).result;
      expect((await w.runJob(runnerFor(() => ({ action: "open", url }))))?.run)
        .toMatchObject({ status: "stopped", stopReason, steps: 0, costMicros: CALL_COST });
      expect((await w.events(id)).map((e) => [e.action, e.path])).toEqual([["stop", path]]);
    }
    // Redaction makes this site's address no URL, so the step is stored without it.
    const ip = await world({ username: "127", password: P }), { id: onIp } = (await ip.requestRun()).result; await ip.runJob();
    expect((await ip.events(onIp))[0]).toMatchObject({ action: "open", origin: null, path: null, cost_micros: String(CALL_COST) });
    Object.assign(w.secrets, { [w.secretRef]: { username: U, password: "wrong" } }); await w.requestRun();
    expect((await w.runJob())?.run).toMatchObject({ status: "stopped", stopReason: "needs_owner", steps: 1, costMicros: 2 * CALL_COST });
  });

  it.each([
    { username: "a", password: "page" }, { username: "name", password: "goal" }, { username: "user", password: "{{" },
  ])("preserves protocol keys and placeholders for %o", (secrets) => {
    const rd = createSecretRedactor(secrets);
    const once = rd.deep({ goal: { month: "2026-09" }, page: { text: `hi ${secrets.username} ${secrets.password}` },
      placeholders: ["{{username}}", "{{password}}"] });
    expect([Object.keys(once), Object.keys(once.page), once.placeholders, rd.deep(once), rd.text(rd.text(`x ${secrets.username} y`))])
      .toEqual([["goal", "page", "placeholders"], ["text"], ["{{username}}", "{{password}}"], once, rd.text(`x ${secrets.username} y`)]);
  });

  it("matches placeholder-bearing passwords and keeps startUrl, self-link and absolute URLs working", async () => {
    const rd = createSecretRedactor({ username: "alice", password: "{{username}}-Tail9!" });
    expect([rd.text("pw={{username}}-Tail9! user=alice"), rd.text("{{username}} {{password}}")])
      .toEqual(["pw={{password}} user={{username}}", "{{username}} {{password}}"]);
    const w1 = await world({ username: "login", password: P }, { redirect: "/invoices" }), r1 = runnerFor();
    await w1.requestRun(); expect((await w1.runJob(r1))?.run.status).toBe("completed");
    expect([(JSON.parse(r1.modelRequests[0]!) as { goal: { startUrl: string } }).goal.startUrl,
      w1.site.requests.some((x) => x.path === "/login" && x.method === "GET")])
      .toEqual([`${w1.site.origin}/%7B%7Busername%7D%7D`, true]);
    const w2 = await world({ username: U, password: P }, { redirect: "/invoices", extraHtml: '<a href="/invoices">All invoices</a>' });
    await w2.requestRun();
    const self = runnerFor((q) => {
      const i = q.input as { page: { url: string } | null; history: { action: string }[] };
      return i.page && !i.page.url.endsWith("/login") && !i.history.some((s) => s.action === "click_link")
        ? { action: "click_link", href: "/invoices" } : invoicePlannerAnswer(q);
    });
    expect((await w2.runJob(self))?.run.status).toBe("completed");
    const w3 = await world({ username: "page", password: P }); await w3.requestRun();
    const d3 = await w3.runJob(); expect([d3?.run.status, (d3?.run.artifactCount ?? 0) > 0]).toEqual(["completed", true]);
    const w4 = await world(); await w4.requestRun();
    const abs = runnerFor((q) => {
      const p = invoicePlannerAnswer(q) as { action: string; href?: string }, pg = (q.input as { page: { url: string } | null }).page;
      return p.action === "download" && p.href && pg ? { ...p, href: new URL(p.href, pg.url).href } : p;
    });
    expect((await w4.runJob(abs))?.run).toMatchObject({ status: "completed", artifactCount: 3 });
    expect([w4.site.requests.some((x) => x.path === `/invoices/${U}-2026-09.pdf`),
      w4.site.requests.some((x) => x.path.includes("%7B%7B"))]).toEqual([true, false]);
  });
});
