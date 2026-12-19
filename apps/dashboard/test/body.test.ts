import { describe, expect, it } from "vitest";
import { readBoundedBody } from "../src/lib/server/body";
import { chunkedBody, chunks, manualTimer, settle } from "./helpers/streams";

const post = (body: BodyInit | null, headers: Record<string, string> = {}) =>
  new Request("http://dashboard.test/api/x", { method: "POST", body, headers, duplex: "half" } as RequestInit);
const LIMIT = 1024;
const opts = (extra: Partial<Parameters<typeof readBoundedBody>[1]> = {}) => ({ maxBytes: LIMIT, deadlineMs: 1000, ...extra });

describe("bounded body reader", () => {
  it("validates Content-Length, cancels oversize streams, accepts exact/empty, and handles stall/fail/abort", async () => {
    const over = chunkedBody(chunks(4, 512)), t0 = manualTimer();
    expect(await readBoundedBody(post(over.stream, { "Content-Length": "2048" }), opts({ timer: t0.start })))
      .toEqual({ ok: false, reason: "too_large" });
    expect([over.state.pulls, t0.timer.started]).toEqual([0, []]);
    for (const v of ["12abc", "-1", "1, 1", ""]) {
      const b = chunkedBody(chunks(1, 10));
      expect(await readBoundedBody(post(b.stream, { "Content-Length": v }), opts()), v).toEqual({ ok: false, reason: "failed" });
      expect(b.state.pulls, v).toBe(0);
    }
    for (const h of [{}, { "Content-Length": "10" }] as Record<string, string>[]) {
      const b = chunkedBody(chunks(10, 300)), t = manualTimer();
      expect(await readBoundedBody(post(b.stream, h), opts({ timer: t.start }))).toEqual({ ok: false, reason: "too_large" });
      expect([b.state.cancelled, b.state.served, t.timer.cleared]).toEqual([true, 4, 1]);
    }
    const exact = chunkedBody(chunks(4, 256)), t1 = manualTimer();
    const res = await readBoundedBody(post(exact.stream), opts({ timer: t1.start }));
    expect([res.ok && res.bytes.byteLength === LIMIT && res.bytes.every((b) => b === 0x61), exact.state.cancelled,
      t1.timer.started, t1.timer.cleared]).toEqual([true, false, [1000], 1]);
    const decl = await readBoundedBody(post("a".repeat(LIMIT), { "Content-Length": String(LIMIT) }), opts());
    expect([decl.ok && decl.bytes.byteLength, await readBoundedBody(post("a".repeat(LIMIT + 1)), opts())])
      .toEqual([LIMIT, { ok: false, reason: "too_large" }]);
    for (const body of [null, ""]) { const e = await readBoundedBody(post(body), opts()); expect(e.ok && e.bytes.byteLength).toBe(0); }

    const slow = chunkedBody(chunks(2, 100), "stall"), t2 = manualTimer();
    const pending = readBoundedBody(post(slow.stream), opts({ deadlineMs: 5000, timer: t2.start }));
    await settle(); expect([slow.state.served, slow.state.cancelled]).toEqual([2, false]); t2.timer.fire();
    expect([await pending, slow.state.cancelled, t2.timer.started]).toEqual([{ ok: false, reason: "timeout" }, true, [5000]]);
    const real = chunkedBody([], "stall");
    expect([await readBoundedBody(post(real.stream), opts({ deadlineMs: 20 })), real.state.cancelled])
      .toEqual([{ ok: false, reason: "timeout" }, true]);
    expect(await readBoundedBody(post(chunkedBody(chunks(2, 100), "fail").stream), opts())).toEqual({ ok: false, reason: "failed" });
    const ab = chunkedBody(chunks(1, 100), "stall"), ac = new AbortController();
    const w = readBoundedBody(post(ab.stream), opts({ signal: ac.signal })); await settle(); ac.abort();
    expect([await w, ab.state.cancelled]).toEqual([{ ok: false, reason: "failed" }, true]);
    const gone = chunkedBody(chunks(1, 100));
    expect([await readBoundedBody(post(gone.stream), opts({ signal: AbortSignal.abort() })), gone.state.cancelled])
      .toEqual([{ ok: false, reason: "failed" }, true]);
  });
});
