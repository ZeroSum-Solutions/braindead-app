// Connections worker app (connections.md C-3, C-7, C-9, C-14, B-6): env, signed routes, cron, log.
import { randomUUID } from "node:crypto";
import { CONNECTOR_SIGNATURE_HEADERS, createHttpConnectorPort, signConnectorRequest } from "@zs/core";
import { describe, expect, it } from "vitest";
import { parseConnectionsEnv as pc } from "../src/connections/config.js";
import { connectionsWorkerReporter } from "../src/connections/start.js";
import { connectionsInternalRoutes } from "../src/connections/internal.js";
import { createConnectionsRunner } from "../src/connections/runner.js";
import { cronRoutes } from "../src/delivery/cron.js";
import { CA_CERT, checkBadEnv, checkMissing, CRON_SECRET, noSecrets, omit } from "./api-test-kit.js";
const SECRET = ["test", "internal", "a".repeat(32)].join("-"); const PREV = ["test", "internal", "p".repeat(32)].join("-");
const API_KEY = ["test", "composio", "k".repeat(20)].join("-");
const ENV = {
  COMPOSIO_API_KEY: API_KEY, CONNECTIONS_ENV: "preview", CONNECTIONS_INTERNAL_SECRET: SECRET,
  CONNECTIONS_DATABASE_URL: "postgres://zs_connections@127.0.0.1:55432/zs_dev",
  CONNECTIONS_SHOPIFY_AUTH_CONFIG_ID: "ac_shopify",
  CONNECTIONS_CALLBACK_URL: "https://app.haldenrowe.example/api/connections/callback", CRON_SECRET,
};
const HOST = "worker.haldenrowe.example"; const ORIGIN = `https://${HOST}`; const C = "/internal/connections/cancel";
const NOW = new Date("2026-11-06T12:00:00.000Z");
const mkInt = (worker: unknown, extra: Partial<Parameters<typeof connectionsInternalRoutes>[0]> = {}) => connectionsInternalRoutes({
  worker: worker as never, env: "preview", secrets: { current: SECRET }, clock: { now: () => NOW }, ...extra,});

describe("parseConnectionsEnv, internal routes, cron & log", () => {
  it("parses worker env and enforces all-or-none, TLS, secrets, and CRON_SECRET", () => {
    for (const e of [{}, { COMPOSIO_API_KEY: API_KEY, CRON_SECRET }, { CRON_SECRET: "short" }, { CONNECTIONS_ENV: "" }])
      expect(pc(e)).toEqual({ worker: null, cronSecret: null });
    expect(pc(ENV)).toEqual({
      cronSecret: CRON_SECRET, worker: {
        env: "preview", composioApiKey: API_KEY, internalSecrets: { current: SECRET },
        serviceDatabaseUrl: ENV.CONNECTIONS_DATABASE_URL, databaseCaCert: undefined,
        authConfigIds: { shopify: "ac_shopify" }, callbackUrl: ENV.CONNECTIONS_CALLBACK_URL, shopify: null,},});
    const remote = "postgres://zs_connections@db.example.test:5432/postgres";
    expect([pc({ ...ENV, CONNECTIONS_INTERNAL_PREVIOUS_SECRET: PREV }).worker?.internalSecrets,
      pc({ ...ENV, CONNECTIONS_CALLBACK_URL: "http://127.0.0.1:3000/api/connections/callback" }).worker !== null,
      pc(omit(ENV, "CRON_SECRET")).cronSecret,
      pc({ ...ENV, CONNECTIONS_DATABASE_URL: remote, DATABASE_CA_CERT: CA_CERT }).worker?.databaseCaCert,
    ]).toEqual([{ current: SECRET, previous: PREV }, true, null, CA_CERT]);
    checkMissing(pc, ENV, ["COMPOSIO_API_KEY", "CONNECTIONS_ENV", "CONNECTIONS_INTERNAL_SECRET",
      "CONNECTIONS_DATABASE_URL", "CONNECTIONS_SHOPIFY_AUTH_CONFIG_ID", "CONNECTIONS_CALLBACK_URL"],
    [SECRET, API_KEY, CRON_SECRET], (k) => new RegExp(k));
    checkBadEnv(pc, ENV, [
      [{ CONNECTIONS_INTERNAL_SECRET: "short" }, "CONNECTIONS_INTERNAL_SECRET"], [{ CONNECTIONS_ENV: "staging" }, "CONNECTIONS_ENV"],
      [{ CONNECTIONS_SHOPIFY_AUTH_CONFIG_ID: "ac shopify/../" }, "CONNECTIONS_SHOPIFY_AUTH_CONFIG_ID"],
      [{ CONNECTIONS_CALLBACK_URL: "http://app.haldenrowe.example/cb" }, "CONNECTIONS_CALLBACK_URL"],
      [{ CONNECTIONS_CALLBACK_URL: "https://u:p@app.haldenrowe.example/cb" }, "CONNECTIONS_CALLBACK_URL"],
      [{ CONNECTIONS_INTERNAL_PREVIOUS_SECRET: SECRET }, "CONNECTIONS_INTERNAL_PREVIOUS_SECRET"],
      [{ CONNECTIONS_DATABASE_URL: remote }, "DATABASE_CA_CERT"],
      [{ CONNECTIONS_DATABASE_URL: `${remote}?sslmode=disable`, DATABASE_CA_CERT: CA_CERT }, "query string"],
      [{ CRON_SECRET: "short" }, "CRON_SECRET"], [{ CRON_SECRET: "PLACEHOLDER_CRON_SECRET" }, "CRON_SECRET"],]);
    checkBadEnv(pc, {}, [[{ CONNECTIONS_ENV: "production" }, "CONNECTIONS_INTERNAL_SECRET"]]);
  });

  function harness(o: { worker?: boolean; env?: "production" | "preview"; previous?: string } = {}) {
    const calls: { operation: string; body: unknown }[] = []; const seen = new Set<string>(); const refused: string[] = [];
    const worker = o.worker === false ? null : {
      takeNonce: async (j: string) => (seen.has(j) ? false : (seen.add(j), true)),
      cancel: async (r: unknown) => { calls.push({ operation: "cancel", body: r }); return { outcome: "cancelled", revokeFailed: false }; },
      link: async () => { throw new Error("unused"); }, complete: async () => { throw new Error("unused"); },
      run: async () => { throw new Error("unused"); }, disconnect: async () => { throw new Error("unused"); },};
    const app = mkInt(worker, {
      env: o.env ?? "preview", secrets: { current: SECRET, ...(o.previous ? { previous: o.previous } : {}) },
      onRefused: (op, r) => refused.push(`${op}:${r}`),});
    const body = JSON.stringify({ tenantId: randomUUID(), attemptId: randomUUID() });
    const sign = (s: { secret?: string; env?: "production" | "preview"; host?: string; at?: Date; jti?: string; path?: string },
      t = body) => signConnectorRequest({ secret: s.secret ?? SECRET, env: s.env ?? "preview", host: s.host ?? HOST,
      path: s.path ?? C, body: t, now: s.at ?? NOW, ...(s.jti ? { jti: s.jti } : {}) });
    const send = (s: Parameters<typeof sign>[0] | null,
      over: { body?: string; path?: string; method?: string; headers?: Record<string, string> } = {}) => {
      const p = over.path ?? C; const t = over.body ?? body;
      const headers: Record<string, string> = { "content-type": "application/json", ...(over.headers ?? {}), ...(s ? sign(s, t) : {}) };
      return app.request(`${ORIGIN}${p}`,
        over.method === "GET" ? { method: "GET", headers } : { method: over.method ?? "POST", headers, body: t });
    };
    return { app, send, sign, calls, refused, body };
  }

  it("verifies signed requests, replay, rotation, HTTP port, B-6 limits, abort, redaction & DB 503", async () => {
    const h = harness(); const ok = await h.send({});
    expect([ok.status, ok.headers.get("cache-control"), await ok.json(), h.calls.map((c) => c.operation)])
      .toEqual([200, "no-store", { outcome: "cancelled", revokeFailed: false }, ["cancel"]]);
    const { [CONNECTOR_SIGNATURE_HEADERS.signature]: _d, ...noSig } = h.sign({});
    const tampered = JSON.stringify({ tenantId: randomUUID(), attemptId: randomUUID() });
    for (const r of [await h.send(null), await h.send({ secret: "x".repeat(40) }), await h.send(null, { headers: noSig }),
      await h.send({ at: new Date(NOW.getTime() - 61_000) }), await h.send({ at: new Date(NOW.getTime() + 61_000) }),
      await h.send({ host: "other.example" }), await h.send({ path: "/internal/connections/run" }),
      await h.send(null, { headers: h.sign({}), body: tampered }),]) expect(r.status).toBe(401);
    expect([h.refused.slice(0, 5), (await h.send({ at: new Date(NOW.getTime() - 30_000) })).status,
      (await harness({ env: "production" }).send({ env: "preview" })).status,
      (await harness({ previous: PREV }).send({ secret: PREV })).status, (await harness().send({ secret: PREV })).status])
      .toEqual([["cancel:unsigned", "cancel:bad_signature", "cancel:unsigned", "cancel:stale", "cancel:stale"], 200, 401, 200, 401]);
    const jti = randomUUID().replaceAll("-", ""); const rh = harness();
    expect([(await rh.send({ secret: "y".repeat(40), jti })).status, (await rh.send({ jti })).status, (await rh.send({ jti })).status,
      rh.refused, rh.calls.length]).toEqual([401, 200, 401, ["cancel:bad_signature", "cancel:replayed"], 1]);
    const eh = harness(); const [tId, aId] = [randomUUID(), randomUUID()];
    const port = createHttpConnectorPort({
      workerUrl: ORIGIN, env: "preview", secrets: { current: SECRET }, clock: { now: () => NOW },
      fetch: ((i: RequestInfo | URL, init?: RequestInit) => eh.app.request(i as string, init)) as typeof fetch,});
    await expect(port.cancel({ tenantId: tId, attemptId: aId })).resolves.toEqual({ outcome: "cancelled", revokeFailed: false });
    expect(eh.calls).toEqual([{ operation: "cancel", body: { tenantId: tId, attemptId: aId } }]);
    const h2 = harness(); const offR = await harness({ worker: false }).send({});
    expect([
      (await h2.send({}, { path: "/internal/connections/export" })).status, (await h2.send({}, { path: "/internal/connections/" })).status,
      (await h2.send({}, { method: "GET" })).status, offR.status, JSON.stringify(await offR.json()).includes("onfigur"),
      (await h2.app.request(`${ORIGIN}${C}?x=1`, { method: "POST", headers: h2.sign({}), body: h2.body })).status,
      (await h2.send({}, { body: "x".repeat(70 * 1024) })).status,]).toEqual([404, 404, 404, 404, false, 400, 400]);
    let pulled = 0; const chunk = new Uint8Array(16 * 1024).fill(120);
    const stream = new ReadableStream<Uint8Array>({
      pull(ctrl) { pulled += chunk.byteLength; if (pulled > 1024 * 1024) ctrl.close(); else ctrl.enqueue(chunk); },});
    expect((await h2.app.request(`${ORIGIN}${C}`, { method: "POST", body: stream, duplex: "half" } as RequestInit)).status).toBe(400);
    expect([pulled <= 128 * 1024, h2.refused, h2.calls]).toEqual([true, [], []]);
    const stalled = () => new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new Uint8Array([123])); } });
    const nc: string[] = []; const ac = new AbortController(); setTimeout(() => ac.abort(), 20); const t0 = performance.now();
    const nW = { takeNonce: async () => { nc.push("n"); return true; } };
    expect((await mkInt(nW, { readTimeoutMs: 50 }).request(`${ORIGIN}${C}`,
      { method: "POST", body: stalled(), duplex: "half" } as RequestInit)).status).toBe(400);
    expect(performance.now() - t0).toBeLessThan(2_000);
    expect((await mkInt(nW, { readTimeoutMs: 60_000 }).request(new Request(`${ORIGIN}${C}`,
      { method: "POST", body: stalled(), duplex: "half", signal: ac.signal } as RequestInit))).status).toBe(400);
    expect(nc).toEqual([]);
    let seen: AbortSignal | undefined; const ac2 = new AbortController();
    const sigApp = mkInt({
      takeNonce: async () => true, cancel: async (_r: unknown, s?: AbortSignal) => { seen = s; return { outcome: "not_found" }; },});
    expect((await sigApp.request(new Request(`${ORIGIN}${C}`,
      { method: "POST", headers: h2.sign({}), body: h2.body, signal: ac2.signal }))).status).toBe(200);
    expect(seen!.aborted).toBe(false); ac2.abort(); expect(seen!.aborted).toBe(true);
    expect([(await h2.send({}, { body: "not json" })).status,
      (await h2.send({}, { body: JSON.stringify({ tenantId: "x", extra: true }) })).status]).toEqual([400, 400]);
    noSecrets(await (await h2.send({ secret: "z".repeat(40) })).text(), [SECRET, h2.body, "signature"]);
    expect(h2.refused.join()).not.toContain(h2.body);
    const errs: unknown[] = [];
    const downApp = mkInt({ takeNonce: async () => { throw new Error("db down"); } }, { onError: (e) => errs.push(e) });
    const down = await downApp.request(`${ORIGIN}${C}`, { method: "POST", headers: h2.sign({}), body: h2.body });
    expect([down.status, await down.json(), errs.length])
      .toEqual([503, { error: { code: "Unavailable", message: "Connections are unavailable", details: {} } }, 1]);
  });

  it("serves GET /cron/connections and logs runs + warning events only", async () => {
    let passes = 0;
    const runner = createConnectionsRunner({
      pass: async () => { passes += 1; return { disconnected: 0, swept: 1, checked: 2, composioCalls: 3, stopped: null } as never; },});
    const rt = (cronSecret: string | null, r: typeof runner | null) => cronRoutes({
      path: "/cron/connections", killSwitch: "the CONNECTIONS_ variables", name: "Connections", cronSecret, runner: r,});
    const auth = { headers: { authorization: `Bearer ${CRON_SECRET}` } };
    expect([(await rt(null, runner).request("/cron/connections", auth)).status,
      (await rt(CRON_SECRET, runner).request("/cron/connections")).status,
      (await rt(CRON_SECRET, runner).request("/cron/connections", { headers: { authorization: "Bearer wrong" } })).status, passes])
      .toEqual([404, 401, 401, 0]);
    const ok = await rt(CRON_SECRET, runner).request("/cron/connections", auth);
    expect([ok.status, passes, await ok.json()]).toEqual([
      200, 1, { ran: true, disconnected: 0, swept: 1, checked: 2, composioCalls: 3, stopped: null },]);
    expect(await (await rt(CRON_SECRET, null).request("/cron/connections", auth)).json()).toMatchObject({ ran: false });
    const fail = await cronRoutes({
      path: "/cron/connections", name: "Connections", cronSecret: CRON_SECRET,
      runner: createConnectionsRunner({ pass: async () => { throw new Error("secret detail"); } }),}).request("/cron/connections", auth);
    expect([fail.status, (await fail.text()).includes("secret detail")]).toEqual([503, false]);
    const lines: { level: "info" | "warn"; message: string; event: unknown }[] = [];
    const report = connectionsWorkerReporter({
      info: (message: string, event: unknown) => lines.push({ level: "info", message, event }),
      warn: (message: string, event: unknown) => lines.push({ level: "warn", message, event }),});
    const [tId, cId] = [randomUUID(), randomUUID()];
    report({ kind: "run", tenantId: tId, connectionId: cId, tool: "shopify_list_orders", code: "ok", ms: 120 });
    expect(lines).toEqual([{
      level: "info", message: "Connections run",
      event: { tenantId: tId, connectionId: cId, tool: "shopify_list_orders", code: "ok", ms: 120 },}]);
    lines.length = 0;
    report({ kind: "account_mismatch", tenantId: tId, attemptId: randomUUID() });
    report({ kind: "link_orphan", tenantId: tId, attemptId: randomUUID(), composioAccountId: "ca_orphan" });
    report({ kind: "key_refused", env: "preview", status: 401 });
    report({ kind: "swept", tenantId: tId, attemptId: randomUUID() });
    report({ kind: "restored", tenantId: tId, connectionId: cId });
    expect(lines.map((l) => [l.level, (l.event as { kind: string }).kind]))
      .toEqual([["warn", "account_mismatch"], ["warn", "link_orphan"], ["warn", "key_refused"]]);
  });
});
