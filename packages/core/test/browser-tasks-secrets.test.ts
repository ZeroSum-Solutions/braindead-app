// BT-8, BT-9, BT-10: credentials never reach planner, audit trail or file names; rejected answers billed.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createFakeBrowserRunner, createFakeTextModel, fixturePdf, invoicePlannerAnswer, runBrowserJob, type TextModelRequest,
} from "../src/index.js";
import { createSecretRedactor } from "../src/browser/redact.js";
import { openBrowserEnv } from "./edge-helpers.js";

const U = "alice.planted@clinic.example", P = "Zq-PLANTED-pw-4417", CALL_COST = 87;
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
const runFake = (ans = invoicePlannerAnswer) => createFakeBrowserRunner({ model: createFakeTextModel("personal_data", ans) });
const job = (w: Awaited<ReturnType<typeof env.world>>, runner = runFake()) =>
  runBrowserJob({ service: w.runner, runner, browserRoot: "/var/zs-browser" });
const rowsOf = async (w: Awaited<ReturnType<typeof env.world>>, id: string) => ({
  detail: await w.sessionFor(w.owner).getRun(id),
  events: await env.rows("SELECT t::text AS row FROM browser_run_events t WHERE tenant_id=$1", [w.tenantId]),
  artifacts: await env.rows("SELECT t::text AS row FROM browser_run_artifacts t WHERE tenant_id=$1", [w.tenantId]),
});

beforeAll(async () => { env = await openBrowserEnv("2026-10-20T12:00:00.000Z", 1_000, true); });
afterEach(async () => { await env.closeSites(); vi.restoreAllMocks(); });
afterAll(() => env?.close());

describe("credentials, billing and redactor protocol (BT-8..BT-10)", () => {
  it("redacts echoed and hook values everywhere and bills rejected planner answers", async () => {
    const logs: string[] = [];
    for (const m of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, m).mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(" ")); });
    }
    const w = await world(), req = await w.requestRun(), r = runFake();
    expect((await job(w, r))?.run.status).toBe("completed");
    for (const p of [`/users/${U}`, `/invoices/${U}-2026-09.pdf`, `/invoices/${P}.pdf`]) {
      expect(w.site.requests.some((x) => x.path === p)).toBe(true);
    }
    const prompts = r.modelRequests.join("\n");
    expect(prompts.includes("{{username}}") && prompts.includes("{{password}}")).toBe(true);
    expect(leaks(prompts)).toEqual([]);
    const dump = await rowsOf(w, req.result.id);
    expect(dump.detail.artifacts).toHaveLength(3);
    expect(leaks(JSON.stringify(dump.detail.artifacts.map((a) => a.name)))).toEqual([]);
    expect(leaks(JSON.stringify({
      ...dump, keys: w.store.keys(), logs,
      runs: await env.rows("SELECT t::text AS row FROM browser_runs t WHERE tenant_id=$1", [w.tenantId]),
    }))).toEqual([]);

    const w2 = await world(), q2 = await w2.requestRun();
    const d2 = await runBrowserJob({
      service: w2.runner, browserRoot: "/var/zs-browser",
      runner: {
        async plan({ claim, hooks }) {
          await hooks.recordStep({ action: "open", url: `${claim.target.allowedOrigins[0]}/users/${encodeURIComponent(U)}/${P}` });
          await hooks.saveArtifact({ kind: "invoice_pdf", name: `${P.toUpperCase()}-${U}.pdf`, bytes: fixturePdf("hook") });
          return { outcome: "read_done", steps: 1, artifacts: 1 };
        },
        async execute(): Promise<never> { throw new Error("unused"); },
      },
    });
    expect(d2?.run.status).toBe("completed");
    expect(leaks(JSON.stringify(await rowsOf(w2, q2.result.id)))).toEqual([]);

    const w3 = await world(), q3 = await w3.requestRun(); let calls = 0;
    const d3 = await job(w3, runFake((q: TextModelRequest) => {
      calls += 1; return (q.input as { page: unknown }).page ? { action: "fly", to: "the moon" } : invoicePlannerAnswer(q);
    }));
    expect(d3?.run).toMatchObject({ status: "stopped", stopReason: "model_error", steps: 1, costMicros: 2 * CALL_COST });
    expect(calls).toBe(2);
    const ev = await w3.events(q3.result.id);
    expect([ev.map((e) => e.action), ev[1]!.model !== null, Number(ev[1]!.cost_micros)]).toEqual([["open", "stop"], true, CALL_COST]);
  });

  it.each([
    { username: "a", password: "page" }, { username: "name", password: "goal" }, { username: "user", password: "{{" },
  ])("preserves protocol keys and placeholders for %o", (secrets) => {
    const rd = createSecretRedactor(secrets);
    const v = { goal: { month: "2026-09" }, page: { text: `hi ${secrets.username} ${secrets.password}` },
      placeholders: ["{{username}}", "{{password}}"] };
    const once = rd.deep(v);
    expect([Object.keys(once), Object.keys(once.page), once.placeholders])
      .toEqual([["goal", "page", "placeholders"], ["text"], ["{{username}}", "{{password}}"]]);
    expect(rd.deep(once)).toEqual(once);
    expect(rd.text(rd.text(`x ${secrets.username} y`))).toBe(rd.text(`x ${secrets.username} y`));
  });

  it("matches placeholder-bearing passwords and keeps startUrl, self-link and absolute URLs working", async () => {
    const rd = createSecretRedactor({ username: "alice", password: "{{username}}-Tail9!" });
    expect([rd.text("pw={{username}}-Tail9! user=alice"), rd.text("{{username}} {{password}}")])
      .toEqual(["pw={{password}} user={{username}}", "{{username}} {{password}}"]);

    const w1 = await world({ username: "login", password: P }, { redirect: "/invoices" }), r1 = runFake();
    await w1.requestRun(); expect((await job(w1, r1))?.run.status).toBe("completed");
    expect((JSON.parse(r1.modelRequests[0]!) as { goal: { startUrl: string } }).goal.startUrl)
      .toBe(`${w1.site.origin}/%7B%7Busername%7D%7D`);
    expect(w1.site.requests.some((x) => x.path === "/login" && x.method === "GET")).toBe(true);

    const w2 = await world({ username: U, password: P }, { redirect: "/invoices", extraHtml: '<a href="/invoices">All invoices</a>' });
    await w2.requestRun();
    const self = runFake((q) => {
      const i = q.input as { page: { url: string } | null; history: { action: string }[] };
      return i.page && !i.page.url.endsWith("/login") && !i.history.some((s) => s.action === "click_link")
        ? { action: "click_link", href: "/invoices" } : invoicePlannerAnswer(q);
    });
    expect((await job(w2, self))?.run.status).toBe("completed");

    const w3 = await world({ username: "page", password: P }); await w3.requestRun();
    const d3 = await job(w3); expect(d3?.run.status).toBe("completed"); expect(d3?.run.artifactCount).toBeGreaterThan(0);

    const w4 = await world(); await w4.requestRun();
    const abs = runFake((q) => {
      const p = invoicePlannerAnswer(q) as { action: string; href?: string }, pg = (q.input as { page: { url: string } | null }).page;
      return p.action === "download" && p.href && pg ? { ...p, href: new URL(p.href, pg.url).href } : p;
    });
    expect((await job(w4, abs))?.run).toMatchObject({ status: "completed", artifactCount: 3 });
    expect(w4.site.requests.some((x) => x.path === `/invoices/${U}-2026-09.pdf`)).toBe(true);
    expect(w4.site.requests.some((x) => x.path.includes("%7B%7B"))).toBe(false);
  });
});
