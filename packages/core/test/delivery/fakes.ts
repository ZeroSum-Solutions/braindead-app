// Shared in-process HTTP server, scripted Resend/Twilio fakes, and fault checks (127.0.0.1 only).
import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { expect } from "vitest";
import type { DeliveryProvider, ProviderSendRequest } from "../../src/index.js";

export const FAKE_RESEND_WINDOW_MS = 86_400_000;
const [E164, TWILIO_PATH] = [/^\+[1-9][0-9]{1,14}$/, /^\/2010-04-01\/Accounts\/([^/]+)\/Messages\.json$/];
export type ScriptBehaviour = "accept" | "lose-reply" | "drop"
  | { respond: number; body?: unknown; raw?: string; headers?: Readonly<Record<string, string>> }
  | { huge: number; status?: number; id?: string; sid?: string }
  | { hold: Promise<void>; then?: ScriptBehaviour; reached?: () => void } | { delay: number; then?: ScriptBehaviour };
export const fakeMessageSid = () => `SM${randomBytes(16).toString("hex")}`;
export const readBody = (req: IncomingMessage) => new Promise<string>((resolve, reject) => {
  const chunks: Buffer[] = [];
  req.on("data", (c: Buffer) => chunks.push(c)); req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  req.on("error", reject);
});
export function replyJson(res: ServerResponse, status: number, body: unknown, hdrs: Readonly<Record<string, string>> = {}) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { "content-type": "application/json", ...hdrs });
  res.end(typeof body === "string" ? body : JSON.stringify(body ?? null));
}
export async function startHttpServer(handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void) {
  const srv = createServer((req, res) => {
    res.on("error", () => {}); void Promise.resolve(handler(req, res)).catch(() => { res.socket?.destroy(); });
  });
  srv.on("connection", (s) => s.on("error", () => {}));
  await new Promise<void>((res, rej) => { srv.once("error", rej); srv.listen(0, "127.0.0.1", () => res()); });
  const { port } = srv.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, port,
    close: () => { srv.closeAllConnections(); return new Promise<void>((r) => srv.close(() => r())); } };
}
export const closedPort = async () => { const s = await startHttpServer(() => {}); await s.close(); return s.port; };
export function gate() {
  let reached!: () => void, release!: () => void;
  return { arrived: new Promise<void>((r) => { reached = r; }), wait: new Promise<void>((r) => { release = r; }),
    reached: () => reached(), release: () => release() };
}
export async function observeServer<R, D, T>(srv: { received: readonly R[]; delivered: readonly D[] }, work: () => Promise<T>) {
  const [r0, d0] = [srv.received.length, srv.delivered.length];
  return { result: await work(), received: srv.received.slice(r0), delivered: srv.delivered.slice(d0) };
}
async function runScripted<Req, Del>(
  parse: (req: IncomingMessage, raw: string) => Req,
  accept: (req: Req, res: ServerResponse, waits: Promise<void>[], lose: boolean, del: Del[]) => Promise<void>,
  huge: { status: number; field: "id" | "sid" },
) {
  const [received, delivered, script] = [[] as Req[], [] as Del[], [] as ScriptBehaviour[]];
  let fallback: ScriptBehaviour = "accept";
  const act = async (b: ScriptBehaviour, req: Req, res: ServerResponse, waits: Promise<void>[]): Promise<void> => {
    if (b === "accept" || b === "lose-reply") return accept(req, res, waits, b === "lose-reply", delivered);
    if (b === "drop") { await Promise.all(waits); return void res.socket?.destroy(); }
    if ("hold" in b) { b.reached?.(); return act(b.then ?? "accept", req, res, [...waits, b.hold]); }
    if ("delay" in b) return act(b.then ?? "accept", req, res, [...waits, new Promise<void>((r) => setTimeout(r, b.delay))]);
    await Promise.all(waits);
    if ("huge" in b) {
      const val = b[huge.field];
      const head = val === undefined ? '{"pad":"' : `{"${huge.field}":${JSON.stringify(val)},"pad":"`;
      return replyJson(res, b.status ?? huge.status, `${head}${"a".repeat(Math.max(0, b.huge - head.length - 2))}"}`);
    }
    return replyJson(res, b.respond, b.raw ?? b.body ?? "", b.headers);
  };
  const http = await startHttpServer(async (req, res) => {
    const parsed = parse(req, await readBody(req)); received.push(parsed); await act(script.shift() ?? fallback, parsed, res, []);
  });
  return { url: http.url, received: received as readonly Req[], delivered: delivered as readonly Del[],
    queue: (...items: ScriptBehaviour[]) => { script.push(...items); },
    setFallback: (item: ScriptBehaviour) => { fallback = item; }, close: http.close };
}
const rErr = (statusCode: number, name: string, message: string) => ({ statusCode, name, message });
const parseJson = (t: string): unknown => { try { return JSON.parse(t); } catch { return null; } };
const reqPath = (req: IncomingMessage) => (req.url ?? "/").split("?")[0] ?? "/";

export async function startFakeResend(opts: { apiKey: string; clock: { now(): Date }; windowMs?: number }) {
  const [windowMs, now] = [opts.windowMs ?? FAKE_RESEND_WINDOW_MS, () => opts.clock.now().getTime()];
  const keys = new Map<string, { state: "p" | "d"; raw: string; at: number; status?: number; res?: unknown }>();
  type Req = { method: string; path: string; headers: IncomingHttpHeaders; raw: string; body: unknown; at: number };
  type Del = { id: string; idempotencyKey: string | null; raw: string; body: unknown; at: number };
  const refusal = (r: Req) => {
    if (r.path !== "/emails") return { status: 404, body: rErr(404, "not_found", "Not found.") };
    if (r.method !== "POST") return { status: 405, body: rErr(405, "method_not_allowed", "Method not allowed.") };
    const auth = r.headers.authorization;
    if (!auth) return { status: 401, body: rErr(401, "missing_api_key", "Missing key.") };
    if (auth !== `Bearer ${opts.apiKey}`) return { status: 403, body: rErr(403, "invalid_api_key", "Invalid key.") };
    const b = r.body as { from?: unknown; to?: unknown; subject?: unknown } | null;
    if (!b || typeof b !== "object" || typeof b.from !== "string" || !Array.isArray(b.to) || typeof b.subject !== "string")
      return { status: 422, body: rErr(422, "validation_error", "Missing field.") };
    return null;
  };
  return runScripted<Req, Del>(
    (req, raw) => ({ method: req.method ?? "", path: reqPath(req), headers: req.headers, raw, body: parseJson(raw), at: now() }),
    async (r, res, waits, lose, delivered) => {
      const send = async (s: number, b: unknown) => {
        await Promise.all(waits); return lose ? void res.socket?.destroy() : replyJson(res, s, b);
      };
      const ref = refusal(r); if (ref) return send(ref.status, ref.body);
      const key = typeof r.headers["idempotency-key"] === "string" ? r.headers["idempotency-key"] : null;
      if (key !== null) {
        const prev = keys.get(key); if (prev && now() - prev.at > windowMs) keys.delete(key);
        const cur = keys.get(key);
        if (cur?.state === "p") return send(409, rErr(409, "concurrent_idempotent_requests", "In progress."));
        if (cur?.state === "d")
          return cur.raw === r.raw ? send(cur.status!, cur.res) : send(409, rErr(409, "invalid_idempotent_request", "Body mismatch."));
        keys.set(key, { state: "p", raw: r.raw, at: r.at });
      }
      try { await Promise.all(waits); } catch (e) { if (key !== null) keys.delete(key); throw e; }
      const id = randomUUID(); delivered.push({ id, idempotencyKey: key, raw: r.raw, body: r.body, at: now() });
      if (key !== null) keys.set(key, { state: "d", raw: r.raw, at: r.at, status: 200, res: { id } });
      return lose ? void res.socket?.destroy() : replyJson(res, 200, { id });
    }, { status: 200, field: "id" },
  );
}
export type FakeResend = Awaited<ReturnType<typeof startFakeResend>>;

const tErr = (status: number, code: number, msg: string) =>
  ({ code, message: msg, more_info: `https://errors.example.test/${code}`, status });
export async function startFakeTwilio(opts: { accountSid: string; authToken?: string; apiKey?: { sid: string; secret: string } }) {
  const optedOut = new Set<string>();
  const basic = (u: string, p: string) => `Basic ${Buffer.from(`${u}:${p}`).toString("base64")}`;
  const allowed = new Set<string>([
    ...(opts.authToken === undefined ? [] : [basic(opts.accountSid, opts.authToken)]),
    ...(opts.apiKey === undefined ? [] : [basic(opts.apiKey.sid, opts.apiKey.secret)]),
  ]);
  type Req = { method: string; path: string; headers: IncomingHttpHeaders; raw: string;
    fields: readonly (readonly [string, string])[]; form: Readonly<Record<string, string>> };
  type Del = { sid: string; to: string; from: string; body: string; statusCallback: string | null; raw: string };
  const refusal = (r: Req) => {
    if (!r.headers.authorization || !allowed.has(r.headers.authorization)) return { status: 401, body: tErr(401, 20003, "Auth.") };
    const m = TWILIO_PATH.exec(r.path);
    if (!m || m[1] !== opts.accountSid) return { status: 404, body: tErr(404, 20404, "No resource.") };
    if (r.method !== "POST") return { status: 405, body: tErr(405, 20004, "Method.") };
    const { To: to, From: from, Body: body } = r.form;
    if (!to || !E164.test(to)) return { status: 400, body: tErr(400, 21211, "Bad To.") };
    if (!from || !E164.test(from)) return { status: 400, body: tErr(400, 21212, "Bad From.") };
    if (!body) return { status: 400, body: tErr(400, 21602, "No body.") };
    if (body.length > 1600) return { status: 400, body: tErr(400, 21617, "Too long.") };
    return optedOut.has(to) ? { status: 400, body: tErr(400, 21610, "Opted out.") } : null;
  };
  const api = await runScripted<Req, Del>(
    (req, raw) => {
      const fields = [...new URLSearchParams(raw)].map(([k, v]) => [k, v] as const);
      return { method: req.method ?? "", path: reqPath(req), headers: req.headers, raw, fields, form: Object.fromEntries(fields) };
    },
    async (r, res, waits, lose, delivered) => {
      await Promise.all(waits); const ref = refusal(r);
      if (ref) return lose ? void res.socket?.destroy() : replyJson(res, ref.status, ref.body);
      const [sid, { To: to = "", From: from = "", Body: body = "", StatusCallback: cb }] = [fakeMessageSid(), r.form];
      delivered.push({ sid, to, from, body, statusCallback: cb ?? null, raw: r.raw });
      if (lose) return void res.socket?.destroy();
      replyJson(res, 201, { sid, account_sid: opts.accountSid, to, from, body, status: "queued", direction: "outbound-api",
        num_segments: "1", error_code: null, error_message: null, api_version: "2010-04-01",
        uri: `/2010-04-01/Accounts/${opts.accountSid}/Messages/${sid}.json` });
    }, { status: 201, field: "sid" },
  );
  return { ...api, optOut: (n: string) => { optedOut.add(n); } };
}
export type FakeTwilio = Awaited<ReturnType<typeof startFakeTwilio>>;

export async function checkCommonHttpFaults(opts: {
  prefix: "resend" | "twilio";
  server: { url: string; received: readonly unknown[]; delivered: readonly unknown[]; queue: (...items: ScriptBehaviour[]) => void };
  makeProvider: (baseUrl?: string) => DeliveryProvider;
  makeRequest: () => ProviderSendRequest;
  huge: { field: "id" | "sid"; val: string; errStatus: number; errExpected: unknown };
}) {
  const { prefix, server, makeProvider, makeRequest, huge } = opts;
  const open = () => ({ signal: new AbortController().signal });
  const [p, g, ac] = [makeProvider(), gate(), new AbortController()];
  server.queue({ hold: g.wait, then: { respond: 200, body: { [huge.field]: "late" } }, reached: g.reached });
  const pending = p.send(makeRequest(), { signal: ac.signal });
  await g.arrived; ac.abort(); expect(await pending).toEqual({ status: "uncertain", code: `${prefix}_timeout` }); g.release();
  server.queue({ delay: 300 }); const d0 = server.delivered.length;
  expect(await p.send(makeRequest(), { signal: AbortSignal.timeout(30) })).toEqual({ status: "uncertain", code: `${prefix}_timeout` });
  await new Promise((r) => setTimeout(r, 400)); expect(server.delivered.length).toBe(d0 + 1);
  expect(await makeProvider(`http://127.0.0.1:${await closedPort()}`).send(makeRequest(), open()))
    .toEqual({ status: "failed", code: `${prefix}_connect_econnrefused` });
  server.queue("drop"); const dropped = await observeServer(server, () => p.send(makeRequest(), open()));
  expect([dropped.result.status, dropped.received.length, dropped.delivered.length]).toEqual(["uncertain", 1, 0]);
  server.queue({ huge: 65_537, [huge.field]: huge.val }, { huge: 1_048_576, status: huge.errStatus },
    { huge: 65_536, [huge.field]: huge.val });
  expect([await p.send(makeRequest(), open()), await p.send(makeRequest(), open()), await p.send(makeRequest(), open())])
    .toEqual([{ status: "uncertain", code: `${prefix}_unreadable_success` }, huge.errExpected,
      { status: "accepted", providerMessageId: huge.val }]);
}
