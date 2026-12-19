// plans.md PL-26: repeatable read holds one snapshot while default reads each statement fresh.
import { describe, expect, it } from "vitest";
import { createScopedDatabase } from "../src/scoped.js";
import { expectCode, useTwoTenantDb } from "./helpers.js";

const t = useTwoTenantDb();

describe("tenant transaction isolation", () => {
  const runtime = () => createScopedDatabase(t.db.runtimePool);
  const BEAT = "INSERT INTO runner_heartbeats (runner, beat_at, fresh_for_seconds)"
    + " VALUES ('followup', $1, 1800) ON CONFLICT (runner) DO UPDATE SET beat_at = $1";
  const beat = (at: string) => t.s.exec(BEAT, [at]);
  const read = async (tx: { query: (sql: string) => Promise<{ rows: { beat_at: Date }[] }> }) =>
    (await tx.query("SELECT beat_at FROM runner_heartbeats WHERE runner='followup'")).rows[0]!.beat_at.toISOString();

  it.each([
    ["repeatable read", { isolation: "repeatable read" as const }, "2026-11-20T00:00:00.000Z"],
    ["default (read committed)", undefined, "2026-11-20T00:10:00.000Z"],
  ])("reads at %s: second statement sees %s", async (_l, opts, second) => {
    await beat("2026-11-20T00:00:00.000Z");
    const seen = await runtime().tenant(t.a.id, async (tx) => {
      const first = await read(tx); await beat("2026-11-20T00:10:00.000Z"); return [first, await read(tx)];
    }, opts);
    expect(seen).toEqual(["2026-11-20T00:00:00.000Z", second]);
  });

  it("lets the tenant's session read the heartbeats but not write them", async () => {
    await expectCode(runtime().tenant(t.a.id, (tx) => tx.query(BEAT, ["2026-11-20T00:00:00.000Z"])), "42501");
    await expect(runtime().tenant(t.a.id, (tx) => tx.query("SELECT count(*) FROM runner_heartbeats"))).resolves.toBeDefined();
  });
});
