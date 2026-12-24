import { describe, expect, it } from "vitest";
import { ApiError, demoError } from "../src/lib/api/errors";
import { createIntentKeys, fingerprint, isDefinitive } from "../src/lib/intent-key";

const keys = () => { let n = 0; return createIntentKeys(() => `key-${++n}`); };
const booking = { resourceId: "showroom", startsAt: "2026-10-20T14:00:00.000Z" };
const lost = new ApiError("network", "offline");

describe("intent keys", () => {
  it("reuses key per payload until definitive settle, isolates payloads, and fingerprints deeply", () => {
    const intents = keys(), first = intents.keyFor(booking), other = { ...booking, resourceId: "repair" }, b = intents.keyFor(other);
    expect([intents.keyFor({ ...booking }), intents.keyFor(other) === first,
      intents.keyFor({ ...booking, startsAt: "2026-10-20T15:00:00.000Z" }) === first]).toEqual([first, false, false]);
    intents.settle(booking, lost); expect(intents.keyFor(booking)).toBe(first);
    intents.settle(booking, new ApiError("server", "boom", 503)); expect(intents.keyFor(booking)).toBe(first);
    intents.settle(booking, new ApiError("server", "slow", 408)); expect(intents.keyFor(booking)).toBe(first);
    intents.settle(booking, demoError("Conflict", { reason: "overlap" }));
    expect([intents.keyFor(booking) === first, intents.keyFor(other)]).toEqual([false, b]);
    const move = { dealId: "d1", pipelineId: "p1", stageId: "deposit", expectedRevision: 3 }, mk = intents.keyFor(move);
    expect(intents.keyFor(move)).toBe(mk);
    for (const p of [{ expectedRevision: 4 }, { stageId: "delivered" }, { dealId: "d2" }]) {
      expect(intents.keyFor({ ...move, ...p })).not.toBe(mk);
    }
    expect(fingerprint({ a: 1, b: { c: 2, d: [1, { e: 3, f: 4 }] } })).toBe(fingerprint({ b: { d: [1, { f: 4, e: 3 }], c: 2 }, a: 1 }));
    expect(fingerprint({ a: 1 })).not.toBe(fingerprint({ a: 2 }));
  });

  it.each([
    [undefined, true], [null, true], [demoError("ValidationFailed"), true],
    [demoError("Conflict", { reason: "stale_revision" }), true], [lost, false],
    [new ApiError("server", "boom", 500), false], [new ApiError("server", "slow", 408), false], [new ApiError("invalid_response", "bad", 200), false],
    [new Error("thrown by code"), false],
  ])("isDefinitive(%#) -> %s", (err, exp) => expect(isDefinitive(err)).toBe(exp));
});
