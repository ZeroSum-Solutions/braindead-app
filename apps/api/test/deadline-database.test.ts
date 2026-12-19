// Request deadline over Postgres: caps lock wait and ends pool checkout wait (fake timers, no wall clock).
import { Pool } from "pg";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createScopedDatabase } from "@zs/db";
import { answeredAtDeadline, appOnDatabase, call } from "./helpers.js";
import { useApi } from "./helpers-t09.js";

const [DEADLINE_MS, PATIENT, TEST_MS] = [1000, { lockTimeoutMs: 600_000, statementTimeoutMs: 600_000 }, 120_000];
const api = useApi();
describe("request deadline over the database", () => {
  it("caps lock wait and answers 503 on saturated pool then recovers", async () => {
    const { h } = api; const holder = await h.database.pool.connect();
    onTestFinished(async () => { await holder.query("ROLLBACK").catch(() => undefined); holder.release(); });
    await holder.query("BEGIN"); await holder.query("LOCK TABLE booking_resources IN ACCESS EXCLUSIVE MODE");
    const app = appOnDatabase(createScopedDatabase(h.database.runtimePool, PATIENT), { requestTimeoutMs: DEADLINE_MS });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => { vi.useRealTimers(); });
    const locked = await call(app, "GET", "/v1/booking/resources", { token: h.a.token });
    vi.useRealTimers();
    await holder.query("ROLLBACK");
    expect([locked.status, locked.headers.get("retry-after"), locked.body])
      .toEqual([503, "1", { error: { code: "Unavailable", message: "Service unavailable", details: {} } }]);
    const pool = new Pool({ connectionString: h.database.runtimePool.options.connectionString, max: 1, connectionTimeoutMillis: 0 });
    onTestFinished(() => pool.end());
    const pApp = appOnDatabase(createScopedDatabase(pool, PATIENT), { requestTimeoutMs: DEADLINE_MS });
    const busy = await pool.connect();
    let [released, ended] = [false, false];
    const release = () => { if (!released) { released = true; busy.release(); } };
    onTestFinished(() => { ended = true; release(); });
    const parked = (async () => { while (pool.waitingCount === 0 && !ended) await new Promise((r) => setImmediate(r)); })();
    const sat = await answeredAtDeadline(() => call(pApp, "GET", "/v1/booking/resources", { token: h.a.token }), parked, DEADLINE_MS);
    expect([sat.status, sat.headers.get("retry-after")]).toEqual([503, "1"]);
    release();
    const rec = appOnDatabase(createScopedDatabase(pool, PATIENT), { requestTimeoutMs: 600_000 });
    expect((await call(rec, "GET", "/v1/booking/resources", { token: h.a.token })).status).toBe(200);
  }, TEST_MS);
});
