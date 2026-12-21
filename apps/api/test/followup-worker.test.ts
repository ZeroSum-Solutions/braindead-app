// Child-process checks for followup-worker.ts and followup-global-switch.ts (G-13).
import { describe, expect, it } from "vitest";
import { CA_CERT, DB_PASSWORD, sleep, spawnTsx, useDb } from "./helpers-t09.js";

const sdb = useDb(true, 60_000);
const rtUrl = () => { const u = new URL(sdb.db.url); u.username = "zs_runtime"; return u.href; };
const run = (env: Record<string, string>, script = "src/scripts/followup-worker.ts", args: string[] = []) => spawnTsx(script, env, args);
describe("follow-up worker and global switch scripts", () => {
  it("handles off exit, privileged login refusal, missing templated env, SIGTERM run, and switch TLS/toggle", async () => {
    const off = run({ FOLLOWUP_AGENT: "off" });
    expect([await off.exited, off.output().includes("FOLLOWUP_AGENT is off; nothing to run")]).toEqual([0, true]);
    const priv = run({ FOLLOWUP_AGENT: "on", FOLLOWUP_MODEL: "fake",
      FOLLOWUP_DATABASE_URL: sdb.db.url, FOLLOWUP_SERVICE_DATABASE_URL: sdb.db.url });
    expect([await priv.exited !== 0, priv.output().includes("Refusing to start")]).toEqual([true, true]);
    const base = { FOLLOWUP_AGENT: "on", FOLLOWUP_MODEL: "fake", AGENT_TEMPLATED: "on",
      FOLLOWUP_DATABASE_URL: rtUrl(), FOLLOWUP_SERVICE_DATABASE_URL: sdb.db.url };
    for (const [extra, msg] of [[{ PUBLIC_BASE_URL: "https://book.example.test" }, "PUBLIC_BOOKING_KEY_SECRET"],
      [{ PUBLIC_BOOKING_KEY_SECRET: ["test", "booking", "k".repeat(32)].join("-") }, "PUBLIC_BASE_URL"]] as const) {
      const w = run({ ...base, ...extra });
      expect([await w.exited !== 0, w.output().includes(`Invalid environment: AGENT_TEMPLATED=on: ${msg}`)]).toEqual([true, true]);
    }
    await sdb.fx.service((tx) => tx.query(
      "INSERT INTO agent_settings (tenant_id,enabled,quiet_start_minute,quiet_end_minute,updated_at) VALUES ($1,true,0,0,now())",
      [sdb.fx.a.tenantId]));
    const w = run({ FOLLOWUP_AGENT: "on", FOLLOWUP_MODEL: "fake", FOLLOWUP_DATABASE_URL: rtUrl(),
      FOLLOWUP_SERVICE_DATABASE_URL: sdb.db.url, FOLLOWUP_INTERVAL_MS: "1000" });
    try { for (let i = 0; i < 200 && !w.output().includes("Follow-up run"); i += 1) await sleep(50);
      expect(w.output()).toContain("Follow-up run"); } finally { w.child.kill("SIGTERM"); }
    expect([await w.exited, (await sdb.fx.service((tx) => tx.query("SELECT tenant_id,requested_by,status FROM agent_runs"))).rows])
      .toEqual([0, [{ tenant_id: sdb.fx.a.tenantId, requested_by: null, status: "completed" }]]);
    const [SW, remote] = ["src/scripts/followup-global-switch.ts", `postgres://postgres:${DB_PASSWORD}@db.abcd.supabase.co:5432/postgres`];
    const killed = async () => (await sdb.fx.service((tx) => tx.query("SELECT killed,note FROM agent_global_switch WHERE id"))).rows[0];
    for (const [url, msg] of [[`${remote}?sslmode=no-verify`, "FOLLOWUP_SERVICE_DATABASE_URL must not carry a query string"],
      [remote, "DATABASE_CA_CERT is required"]] as const) {
      const r = run({ FOLLOWUP_SERVICE_DATABASE_URL: url, ...(url === remote ? {} : { DATABASE_CA_CERT: CA_CERT }) }, SW, ["off"]);
      expect([await r.exited !== 0, r.output().includes(msg)]).toEqual([true, true]);
    }
    expect(await killed()).toMatchObject({ killed: false });
    const sOff = run({ FOLLOWUP_SERVICE_DATABASE_URL: sdb.db.url }, SW, ["off", "Checking", "the", "wording"]);
    expect([await sOff.exited, await killed()]).toEqual([0, { killed: true, note: "Checking the wording" }]);
    const sOn = run({ FOLLOWUP_SERVICE_DATABASE_URL: sdb.db.url }, SW, ["on"]);
    expect([await sOn.exited, await killed()]).toEqual([0, { killed: false, note: null }]);
  }, 60_000);
});
