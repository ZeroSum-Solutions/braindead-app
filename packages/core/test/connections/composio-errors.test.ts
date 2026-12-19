// C-10: Composio client bounds non-2xx bodies and classifies strictly from structured fields.
import { describe, expect, it, vi } from "vitest";
import { COMPOSIO_MAX_ERROR_BODY_BYTES, ComposioError, classifyHttpError, createComposioClient } from "../../src/index.js";

const SECRET = "PROVIDER-WORDS-do-not-leak";
const env = (status: number, extra: Record<string, unknown> = {}) =>
  ({ error: { message: SECRET, status, request_id: "req_abc123def456", suggested_fix: "fix it", ...extra } });
const reply = (s: number, body: BodyInit | null, headers: Record<string, string> = {}): typeof fetch =>
  async () => new Response(body, { status: s, headers });
const json = (s: number, body: unknown) => reply(s, JSON.stringify(body));
const link = async (fetchImpl: typeof fetch, extra: { maxErrorBodyBytes?: number; timeoutMs?: number } = {}) => {
  const c = createComposioClient({ apiKey: "k", baseUrl: "https://composio.test/api/v3.1", fetch: fetchImpl, ...extra });
  try { await c.link({ authConfigId: "ac_1", userId: "u", callbackUrl: "https://app.test/cb" }); }
  catch (e) { if (e instanceof ComposioError) return e; throw e; }
  throw new Error("expected failure");
};
const streamErr = (status: number, onPull: (s?: AbortSignal) => void | Promise<never>): typeof fetch => async (_u, init) =>
  new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"error":')); },
    pull() { return onPull(init?.signal ?? undefined); } }), { status });

describe("Composio error classes (C-10)", () => {
  it.each([400, 404, 422])("classifies %i envelope as provider_refused", async (status) => {
    const err = await link(json(status, env(status)));
    expect(err).toMatchObject({ errorClass: "provider_refused", status, requestId: "req_abc123def456" });
    expect([err.namedAccountId, (err.body as { error: { status: number } }).error.status]).toEqual([undefined, status]);
  });

  it.each([[400, "bad_request"], [404, "not_found"], [401, "key_refused"], [429, "rate_limited"], [503, "unavailable"]] as const)(
    "keeps legacy kind %i -> %s", async (s, kind) => { expect((await link(json(s, env(s)))).kind).toBe(kind); });

  it.each([429, 402, 408, 500, 502, 503, 504])("classifies %i as transient with or without body", async (s) => {
    expect([(await link(json(s, env(s)))).errorClass, (await link(reply(s, "<html>gw</html>"))).errorClass])
      .toEqual(["transient", "transient"]);
  });

  it("classifies network failure and timeout as transient", async () => {
    const hang: typeof fetch = (_u, i) => new Promise((_, r) =>
      i?.signal?.addEventListener("abort", () => r(new DOMException("timeout", "TimeoutError"))));
    expect([await link(async () => { throw new TypeError("fetch failed"); }), await link(hang, { timeoutMs: 20 })]).toMatchObject([
      { kind: "unavailable", detail: "network", errorClass: "transient" }, { detail: "timeout", errorClass: "transient" },]);
  });

  it.each([401, 403, 410, 409, 405, 413])("classifies %i as unknown even with valid envelope", async (s) => {
    expect((await link(json(s, env(s)))).errorClass).toBe("unknown");
  });

  it.each(["<html>bad</html>", "", "not json", "[1,2]", "null", '"text"', "{}", JSON.stringify({ message: SECRET })])(
    "classifies raw 400 body %j as unknown", async (b) => { expect((await link(reply(400, b))).errorClass).toBe("unknown"); });

  it.each([env(422), { error: { message: "", status: 400, request_id: "req_1" } }, { error: { status: 400, request_id: "req_1" } },
    { error: { message: "x", status: 400 } }, { error: { message: "x", status: "400", request_id: "req_1" } },
    { error: { message: "x", status: 400, request_id: "has space" } }, { error: "plain string" },
    { error: { message: "x", status: 400, request_id: "r".repeat(201) } }])(
    "classifies malformed envelope %j as unknown", async (b) => { expect((await link(json(400, b))).errorClass).toBe("unknown"); });

  it("is strict on extra keys, nested values, optional suggested_fix, namedAccountId, depth cutoff 6", async () => {
    const base = env(400); const { suggested_fix: _, ...without } = base.error;
    for (const body of [{ ...base, data: { connected_account_id: "ca_x" } }, { ...base, extra: 1 },
      { error: { ...base.error, details: { connected_account_id: "ca_x" } } }, { error: { ...base.error, details: [] } },
      { error: { ...base.error, code: 10401 } }, { error: { ...base.error, suggested_fix: { how: "x" } } },
      { error: { ...base.error, request_id: { id: "ca_deep" } } }, { error: { ...base.error, message: { text: "x" } } },
      { error: [base.error] }, [base]]) expect((await link(json(400, body))).errorClass).toBe("unknown");
    expect([(await link(json(400, base))).errorClass, (await link(json(400, { error: without }))).errorClass])
      .toEqual(["provider_refused", "provider_refused"]);
    for (const [body, id] of [[{ ...env(400), data: { connected_account_id: "ca_a" } }, "ca_a"],
      [{ error: { ...env(400).error, details: { connectedAccountId: "ca_b" } } }, "ca_b"],
      [{ error: { ...env(400).error, details: [{ nested: { id: "ca_c" } }] } }, "ca_c"],
      [env(400, { connected_account_id: "ca_made" }), "ca_made"], [{ ...env(400), connected_account_id: "ca_made" }, "ca_made"],
      [env(400, { id: "ca_made" }), "ca_made"], [{ ...env(400), id: "ca_made" }, "ca_made"]] as const) {
      const err = await link(json(400, body));
      expect([err.errorClass, err.namedAccountId, err.accountId]).toEqual(["unknown", id, undefined]);
    }
    const odd = await link(json(400, env(400, { connected_account_id: 7 })));
    let deep: unknown = { id: "ca_deep" }; for (let i = 0; i < 50; i++) deep = { n: deep };
    expect([odd.errorClass, odd.namedAccountId, classifyHttpError(400, { error: {}, deep }).namedAccountId])
      .toEqual(["unknown", undefined, undefined]);
  });

  it("validates request_id, body-read failures, size caps, 2xx failures, no leaks, and pure classifyHttpError", async () => {
    const w = (request_id: string) => ({ error: { message: "x", status: 400, request_id } });
    for (const bad of ["access_token=abc123", "has space", "a/b", "x".repeat(129), "", "tok\u0000en"]) {
      const err = await link(json(400, w(bad)));
      expect([err.requestId, err.errorClass, JSON.stringify(err).includes("access_token")]).toEqual([undefined, "unknown", false]);
    }
    expect([(await link(json(400, w("req_AB-12.3:x")))).requestId,
      (await link(json(503, { error: { message: "x", status: 503, request_id: "req_1", extra: true } }))).errorClass,
      (await link(json(503, { error: { message: "x", status: 503, request_id: "req_1", extra: true } }))).requestId,
      (await link(json(503, { error: { message: "x", status: 400, request_id: "req_1" } }))).requestId,
      (await link(json(503, env(503)))).requestId]) .toEqual(["req_AB-12.3:x", "transient", undefined, undefined, "req_abc123def456"]);

    const net = await link(streamErr(400, () => { throw new TypeError("terminated"); }));
    const hang = streamErr(422, (s) => new Promise((_, r) =>
      s?.addEventListener("abort", () => r(new DOMException("t", "TimeoutError")))));
    expect([net.kind, net.status, net.detail, net.errorClass, net.message.includes("terminated"),
      await link(hang, { timeoutMs: 30 })]).toMatchObject([
      "bad_request", 400, "network", "transient", false, { kind: "bad_request", status: 422, detail: "timeout", errorClass: "transient" },
    ]);
    for (const r of ["", "{", "x".repeat(COMPOSIO_MAX_ERROR_BODY_BYTES + 1)]) {
      expect((await link(reply(400, r))).errorClass).toBe("unknown");
    }
    let pulls = 0; const ch = new Uint8Array(1024).fill(120);
    const end: typeof fetch = async () => new Response(new ReadableStream({ pull(c) { pulls += 1; c.enqueue(ch); } }), { status: 400 });
    expect([(await link(end, { maxErrorBodyBytes: 4096 })).errorClass, pulls <= 8]).toEqual(["unknown", true]);

    const raw = JSON.stringify(env(400));
    const streamed = await link(json(400, { ...env(400), padding: "x".repeat(COMPOSIO_MAX_ERROR_BODY_BYTES) }));
    const declared = await link(reply(400, raw, { "content-length": String(COMPOSIO_MAX_ERROR_BODY_BYTES + 1) }));
    expect([streamed.errorClass, streamed.body, declared.errorClass, declared.body,
      (await link(reply(400, raw), { maxErrorBodyBytes: raw.length })).errorClass,
      (await link(reply(400, raw), { maxErrorBodyBytes: raw.length - 1 })).errorClass, await link(reply(200, "not json")),
      await link(reply(200, "{}", { "content-length": String(2 * 1024 * 1024) }))]).toMatchObject([
      "unknown", undefined, "unknown", undefined, "provider_refused", "unknown",
      { detail: "malformed", errorClass: "unknown" }, { detail: "too_large", errorClass: "unknown" },]);

    const spies = (["error", "warn", "log"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    try { for (const s of [400, 404, 422, 429, 500]) { const err = await link(json(s, env(s)));
        expect(err.message).not.toMatch(new RegExp(`${SECRET}|req_abc`));
        expect([JSON.stringify(err).includes(SECRET), JSON.stringify({ ...err }).includes(SECRET),
          Object.keys(err).includes("body")]).toEqual([false, false, false]);
      }
      for (const s of spies) expect(s).not.toHaveBeenCalled();
    } finally { spies.forEach((s) => s.mockRestore()); }
    expect([classifyHttpError(400, env(400)).errorClass, classifyHttpError(400, undefined).errorClass,
      classifyHttpError(500, undefined).errorClass,
      classifyHttpError(400, { error: { message: "rate limit exceeded", status: 400, request_id: "r1" } }).errorClass,
      classifyHttpError(400, { error: { message: "Account created", status: 401, request_id: "r1" } }).errorClass])
      .toEqual(["provider_refused", "unknown", "transient", "provider_refused", "unknown"]);
  });
});
