import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setTimeout as delay } from "node:timers/promises";
import { Client, Pool } from "pg";
import { createScopedDatabase, type ScopedDatabase } from "@zs/db";
import {
  abandonedTransactionProbe, abandonGate, concurrentTenantProbe, hostedCheckArgs,
  poolerTransport, sessionContaminationProbe, transportGate,
} from "../src/hosted-probes.js";
import { useDb } from "./helpers-t09.js";
const sdb = useDb(); let pool: Pool;
const rtUrl = () => sdb.db.runtimePool.options.connectionString!;
beforeAll(() => { pool = new Pool({ connectionString: rtUrl(), max: 3 }); });
afterAll(async () => { await pool?.end(); });
const CLEANUP = "CLOSE ALL; UNLISTEN *; DISCARD TEMP; RESET ALL; RESET ROLE; SELECT pg_advisory_unlock_all()";
const handRolled = (target: Pool, onCommit: boolean, onThrow: boolean): ScopedDatabase => ({
  async tenant(tid, work) {
    const c = await target.connect();
    try {
      await c.query("BEGIN; SET LOCAL ROLE authenticated"); await c.query("SELECT set_config('app.tenant_id',$1,true)", [tid]);
      await c.query("SAVEPOINT work");
      try { const r = await work(c); if (onCommit) await c.query(CLEANUP); await c.query("COMMIT"); return r; }
      catch (e) { await c.query("ROLLBACK TO SAVEPOINT work"); if (onThrow) await c.query(CLEANUP); await c.query("ROLLBACK"); throw e; }
    } finally { c.release(); }
  },
  withoutTenant: () => Promise.reject(new Error("unused")),
});
type Policy = { kind: "reuse"; holdMs: number } | { kind: "reset" } | { kind: "destroy" };
class SimulatedPooler {
  private readonly backends = new Set<Client>(); private readonly free: Client[] = [];
  private readonly waiting: ((b: Client) => void)[] = []; private readonly settling = new Set<Promise<void>>();
  constructor(private readonly url: string, private readonly size: number, private readonly policy: Policy) {}
  private async open() { const b = new Client({ connectionString: this.url }); b.on("error", () => undefined);
    this.backends.add(b); await b.connect(); return b; }
  private acquire(): Promise<Client> { const b = this.free.pop();
    return b ? Promise.resolve(b) : this.backends.size < this.size ? this.open() : new Promise((r) => this.waiting.push(r)); }
  private giveBack(b: Client) { const n = this.waiting.shift(); if (n) n(b); else this.free.push(b); }
  private abandon(b: Client, running: Promise<unknown>) {
    const p = (async () => {
      await running; await b.query("ROLLBACK").catch(() => undefined);
      if (this.policy.kind === "destroy") { this.backends.delete(b); await b.end().catch(() => undefined);
        const n = this.waiting.shift(); if (n) n(await this.open()); return; }
      if (this.policy.kind === "reset") await b.query("DISCARD ALL"); else await delay(this.policy.holdMs);
      this.giveBack(b);
    })();
    this.settling.add(p); void p.finally(() => this.settling.delete(p));
  }
  asPool(): Pool {
    const s = this;
    return { get idleCount() { return s.free.length; }, get totalCount() { return s.backends.size; },
      get waitingCount() { return s.waiting.length; }, options: { max: s.size },
      async connect() {
        const b = await s.acquire(); let running: Promise<unknown> = Promise.resolve();
        return { query: (...a: unknown[]) => { const r = (b.query as (...x: unknown[]) => Promise<unknown>).apply(b, a);
          running = r.catch(() => undefined); return r; },
        release: (d?: boolean | Error) => (d ? s.abandon(b, running) : s.giveBack(b)) };
      } } as unknown as Pool;
  }
  readonly query = (async (sql: string, v?: unknown[]) => {
    const b = await this.acquire(); try { return await b.query(sql, v); } finally { this.giveBack(b); }
  }) as unknown as Pool["query"];
  async end() { while (this.settling.size > 0) await Promise.all(this.settling);
    await Promise.all([...this.backends].map((b) => b.end().catch(() => undefined))); }
}
const ZERO = { custom: 0, advisory: 0, prepared: 0 };
describe("hosted DB probes and transport gate", () => {
  it("runs session-contamination and concurrent-tenant load probes", async () => {
    const [small, fails] = [{ rounds: 6, dirtyPerRound: 2, readsPerRound: 4 }, [] as unknown[]];
    const ok = await sessionContaminationProbe(createScopedDatabase(pool, { onResetFailure: (e) => fails.push(e) }),
      sdb.fx.a.tenantId, small);
    expect([ok.ok, fails, ok.detail.handoffs.fromCommitted > 0, ok.detail.handoffs.fromThrown > 0]).toEqual([true, [], true, true]);
    expect(ok.detail).toMatchObject({ reads: 24, dirtied: { committed: 6, thrown: 6 },
      applied: { advisory: 12, temp: 12, cursor: 12, listen: 12 },
      contaminated: { custom: 0, app: 0, advisory: 0, temp: 0, cursor: 0, listen: 0 }, wrongTenant: 0, failures: [] });
    const dirty = new Pool({ connectionString: rtUrl(), max: 1 });
    try {
      const r1 = await sessionContaminationProbe(handRolled(dirty, false, false), sdb.fx.a.tenantId, small);
      const r2 = await sessionContaminationProbe(handRolled(dirty, true, false), sdb.fx.a.tenantId, small);
      expect([r1.ok, r1.detail.contaminated.custom > 0, r1.detail.contaminated.temp > 0, r1.detail.contaminated.cursor > 0,
        r1.detail.contaminated.listen > 0, r2.ok, r2.detail.contaminated.advisory > 0])
        .toEqual([false, true, true, true, true, false, true]);
      expect(r2.detail.contaminated).toMatchObject({ custom: 0, temp: 0, cursor: 0, listen: 0 });
    } finally { await dirty.end(); }
    const pools: Pool[] = [];
    try {
      const fresh: ScopedDatabase = { async tenant(tid, w) { const p = new Pool({ connectionString: rtUrl(), max: 1 });
        pools.push(p); return createScopedDatabase(p).tenant(tid, w); }, withoutTenant: () => Promise.reject(new Error("unused")) };
      const r3 = await sessionContaminationProbe(fresh, sdb.fx.a.tenantId, small);
      expect([r3.ok, r3.detail.handoffs, r3.detail.failures]).toEqual([false, { fromCommitted: 0, fromThrown: 0 }, [
        "no handoff observed from a committed dirtying transaction", "no handoff observed from a throwing dirtying transaction"]]);
    } finally { await Promise.all(pools.map((p) => p.end())); }
    await sdb.fx.service(async (tx) => {
      for (let n = 0; n < 3; n += 1) await tx.query("INSERT INTO crm_contacts (tenant_id,id,display_name,normalized_email,e164_phone,"
        + "created_at,updated_at) VALUES ($1,$2,NULL,$3,NULL,now(),now())", [sdb.fx.a.tenantId, randomUUID(), `load-${n}@example.test`]);
    });
    const loadPool = new Pool({ connectionString: rtUrl(), max: 10 });
    try {
      const targets = [{ tenantId: sdb.fx.a.tenantId, contacts: 3 }, { tenantId: sdb.fx.b.tenantId, contacts: 0 }] as const;
      const lf: unknown[] = [];
      const lok = await concurrentTenantProbe(createScopedDatabase(loadPool, { maxWaiting: 256, onResetFailure: (e) => lf.push(e) }),
        targets);
      const lbusy = await concurrentTenantProbe(createScopedDatabase(loadPool), targets);
      const lwrong = await concurrentTenantProbe(createScopedDatabase(loadPool),
        [{ ...targets[0], contacts: 4 }, targets[1]], { transactions: 10 });
      expect([lok.ok, lf, lbusy.ok, Object.keys(lbusy.detail.rejected), lbusy.detail.fulfilled + lbusy.detail.rejected.busy!,
        loadPool.waitingCount, lbusy.detail.failures, lwrong.ok, lwrong.detail.failures]).toEqual([
        true, [], false, ["busy"], 200, 0, [`${lbusy.detail.rejected.busy} transactions rejected with busy`],
        false, ["5 transactions saw another tenant's setting or rows"]]);
      expect(lok.detail).toMatchObject({ total: 200, fulfilled: 200, rejected: {}, bad: [], failures: [] });
    } finally { await loadPool.end(); }
  });
  it("runs abandoned-transaction probe across pooler policies, gates, and CLI flags", async () => {
    const quick = { rounds: 2, abandonedPerRound: 2, readsPerRound: 3, sleepMs: 400, abandonAfterMs: 50, settleMs: 3000 };
    const runP = async (size: number, policy: Policy, over = {}) => {
      const p = new SimulatedPooler(rtUrl(), size, policy);
      try { return await abandonedTransactionProbe(createScopedDatabase(p.asPool()), p, sdb.fx.b.tenantId, { ...quick, ...over }); }
      finally { await p.end(); }
    };
    let reported = 0; const obs = new Pool({ connectionString: rtUrl(), max: 1 });
    try {
      const r = await abandonedTransactionProbe(createScopedDatabase(pool, { onResetFailure: () => { reported += 1; } }),
        obs, sdb.fx.b.tenantId, quick);
      expect(r.detail).toMatchObject({ abandoned: 4, outcomes: { aborted: 4 }, reads: 6,
        applied: { advisory: 4, prepared: 4, custom: 4 }, lockedBy: [], reused: 0,
        contaminated: { readers: ZERO, observer: ZERO },
        failures: ["no reader or observer poll ran on a backend abandoned before it"] });
      expect([r.detail.backends.abandoned.length, r.status, r.ok, reported, abandonGate(r, "session").ok])
        .toEqual([4, "inconclusive", false, 4, true]);
      expect(abandonGate(r, "transaction")).toEqual({ ok: false, verdict: expect.stringMatching(
        /^inconclusive: .*--abandon-rounds=N above 2, or switch the runtime DATABASE_URL to session mode/) });
    } finally { await obs.end(); }
    const [dest, reuse, obsOnly, clean] = [
      await runP(2, { kind: "destroy" }), await runP(1, { kind: "reuse", holdMs: 0 }, { settleMs: 200 }),
      await runP(4, { kind: "reuse", holdMs: 1000 }, { rounds: 1, abandonedPerRound: 1, settleMs: 2500 }),
      await runP(2, { kind: "reset" }),
    ];
    expect([dest.detail.reused, dest.status, dest.detail.failures])
      .toEqual([0, "inconclusive", ["no reader or observer poll ran on a backend abandoned before it"]]);
    expect([reuse.status, reuse.ok, reuse.detail.abandoned, reuse.detail.backends.abandoned.length, reuse.detail.reusedBy,
      reuse.detail.contaminated.readers, reuse.detail.failures.includes("2 reads saw leftover advisory state"),
      abandonGate(reuse, "session")]).toMatchObject(["contaminated", false, 4, 1, { readers: 6, observer: reuse.detail.observations },
      { custom: 0, advisory: 2, prepared: 2 }, true, { ok: false, verdict: expect.stringMatching(/^contaminated: /) }]);
    expect([obsOnly.detail.abandoned, obsOnly.detail.reusedBy.readers, obsOnly.detail.contaminated.readers,
      obsOnly.detail.reusedBy.observer > 0, obsOnly.detail.contaminated.observer.advisory > 0,
      obsOnly.detail.contaminated.observer.prepared > 0, obsOnly.detail.lockedBy, obsOnly.status, obsOnly.ok])
      .toEqual([1, 0, ZERO, true, true, true, obsOnly.detail.backends.abandoned, "contaminated", false]);
    expect([clean.detail.reusedBy.readers > 0, clean.status, clean.ok, clean.detail.lockedBy, clean.detail.failures,
      clean.detail.contaminated, abandonGate(clean, "transaction")])
      .toMatchObject([true, "clean", true, [], [], { readers: ZERO, observer: ZERO },
        { ok: true, verdict: expect.stringMatching(/^clean: /) }]);
    const probe = { status: "inconclusive" as const, detail: { rounds: 10, reused: 0,
      failures: ["no transaction was abandoned in flight", "no reader or observer poll ran on a backend abandoned before it"] } };
    expect([abandonGate(probe, "transaction"), abandonGate(probe, "session")]).toMatchObject([
      { ok: false, verdict: expect.stringContaining("rerun, or switch") },
      { ok: false, verdict: expect.stringContaining("fix the probe run and rerun") }]);
    expect([poolerTransport("6543"), poolerTransport("5432"), poolerTransport("15432"),
      transportGate("6543", "transaction").ok, transportGate("5432", "session").ok, transportGate("6543", "session").ok,
      hostedCheckArgs([]), hostedCheckArgs(["--", "--expect-transport=session"]), hostedCheckArgs(["--abandon-rounds=40"])]).toEqual([
      { port: "6543", mode: "transaction" }, { port: "5432", mode: "session" }, { port: "15432", mode: "unknown" },
      true, true, false, { transport: "transaction" }, { transport: "session" }, { transport: "transaction", abandonRounds: 40 }]);
    expect([transportGate("5432", "transaction"), transportGate("15432", "transaction")]).toMatchObject([
      { ok: false, detail: { error: "runtime URL uses session mode; the deployment uses transaction mode" } },
      { ok: false, detail: { error: expect.stringContaining("unsupported transport: port 15432") } }]);
    for (const [args, re] of [[["--expect-transport=direct"], /unsupported transport "direct"/],
      [["--abandon-rounds=0"], /unsupported abandon rounds "0"/], [["--abandon-rounds=1.5"], /unsupported abandon rounds/],
      [["--abandon-rounds=201"], /unsupported abandon rounds/], [["--transport=session"], /unknown argument/]] as const)
      expect(() => hostedCheckArgs([...args])).toThrow(re);
  });
});
