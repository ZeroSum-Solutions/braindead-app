// Real `src/main.ts` child-process checks: lost idle conn (W2), saturated pool (W3),
// cross-instance rate limits (P-10), document intake mount (DL-3, DL-5), sign-in limits (L9).
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { describe, expect, it, onTestFailed, onTestFinished } from "vitest";
import { parseServerEnv } from "../src/config.js";
import { signDevToken } from "../src/dev-token.js";
import { createServer as createApiServer } from "../src/server.js";
import { KEY_SECRET, signedInMember } from "./helpers.js";
import { spawnTsx, useDb } from "./helpers-t09.js";

const [SECRET, CHILD_MS] = [["entry", "point", "x".repeat(32)].join("-"), 180_000];
const sdb = useDb(true, 60_000);
const kill = async (child: ChildProcess) => {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit"); child.kill("SIGTERM");
  const t = setTimeout(() => child.kill("SIGKILL"), 10_000);
  try { await exited; } finally { clearTimeout(t); }
};
interface Running { port: number; output: () => string; exited: () => number | null; stop(): Promise<void>; }
const hit = (a: Running, p: string, init?: RequestInit) => fetch(`http://127.0.0.1:${a.port}${p}`, init);
async function startApi(extra: Record<string, string> = {}): Promise<Running> {
  const srv = createServer(); srv.listen(0, "127.0.0.1"); await once(srv, "listening");
  const addr = srv.address(); srv.close(); if (!addr || typeof addr === "string") throw new Error("no port");
  const url = new URL(sdb.db.url); url.username = "zs_runtime";
  const p = spawnTsx("src/main.ts", { DATABASE_URL: url.href, JWT_VERIFIER: "hs256", JWT_SECRET: SECRET,
    SESSION_CHECK: "local-stub", PORT: String(addr.port), ...extra });
  onTestFinished(() => kill(p.child));
  await new Promise<void>((res) => { const c = () => { if (p.exitedCode() !== null || p.output().includes("listening")) res(); };
    p.watch(c); c(); });
  if (p.exitedCode() !== null || !p.output().includes("listening")) throw new Error(`API did not start: ${p.output()}`);
  onTestFailed(() => console.error(`API output on ${addr.port}:\n${p.output()}`));
  return { port: addr.port, output: p.output, exited: p.exitedCode, stop: () => kill(p.child) };
}
const withApis = async (envs: Record<string, string>[], fn: (apis: Running[]) => Promise<void>) => {
  const apis = await Promise.all(envs.map(startApi));
  try { await fn(apis); } finally { await Promise.all(apis.map((a) => a.stop())); }
};
const memberTok = async () => signDevToken(SECRET, await signedInMember(sdb.db, sdb.fx, sdb.fx.a.tenantId, "owner"),
  { now: () => new Date() }, 600);
const terminateRuntime = async () => (await sdb.db.pool.query<{ n: number }>(
  "SELECT count(*) FILTER (WHERE pg_terminate_backend(pid))::int AS n FROM pg_stat_activity"
  + " WHERE datname=current_database() AND usename='zs_runtime'")).rows[0]?.n ?? 0;
describe("API entry point", () => {
  it("survives terminated idle conn, respects DATABASE_POOL_MAX, and recovers from saturated lock", async () => {
    const rt = new URL(sdb.db.url); rt.username = "zs_runtime";
    const { pool } = await createApiServer(parseServerEnv({ DATABASE_URL: rt.href, JWT_VERIFIER: "hs256", JWT_SECRET: SECRET,
      SESSION_CHECK: "local-stub", DATABASE_POOL_MAX: "1" }), { now: () => new Date() });
    onTestFinished(() => pool.end()); expect(pool.options.max).toBe(1);
    await withApis([{}], async ([api]) => {
      const token = await memberTok();
      while (await terminateRuntime() === 0) {
        const r = await hit(api!, "/v1/booking/resources", { headers: { Authorization: `Bearer ${token}` } });
        await r.body?.cancel(); expect(r.status).toBe(200);
      }
      while (!api!.output().includes("57P01")) {
        if (api!.exited() !== null) throw new Error(`API exited: ${api!.output()}`);
        await new Promise((r) => setTimeout(r, 25));
      }
      expect([api!.exited(), (await hit(api!, "/v1/booking/resources", { headers: { Authorization: `Bearer ${token}` } })).status])
        .toEqual([null, 200]);
      let ready = await hit(api!, "/readyz");
      while (ready.status !== 200) { expect(ready.status).toBe(503); await ready.body?.cancel(); ready = await hit(api!, "/readyz"); }
      expect([await ready.json(), api!.output().includes(sdb.db.name)]).toEqual([{ ok: true }, false]);
    });
    await withApis([{ DATABASE_POOL_MAX: "1", REQUEST_TIMEOUT_MS: "4000" }], async ([api]) => {
      const holder = await sdb.db.pool.connect();
      onTestFinished(async () => { await holder.query("ROLLBACK").catch(() => undefined); holder.release(); });
      const tok = await memberTok();
      await holder.query("BEGIN"); await holder.query("LOCK TABLE booking_resources IN ACCESS EXCLUSIVE MODE");
      const read = () => hit(api!, "/v1/booking/resources", { headers: { Authorization: `Bearer ${tok}` } });
      for (const reply of await Promise.all([read(), read()]))
        expect([reply.status, reply.headers.get("retry-after"), await reply.json()])
          .toEqual([503, "1", { error: { code: "Unavailable", message: "Service unavailable", details: {} } }]);
      await holder.query("ROLLBACK");
      for (;;) {
        if (api!.exited() !== null) throw new Error(`API exited: ${api!.output()}`);
        const after = await read(); await after.body?.cancel(); if (after.status === 200) break; expect(after.status).toBe(503);
      }
      expect(api!.exited()).toBeNull();
    });
  }, CHILD_MS);
  it("shares public/sign-in limits across instances and mounts document intake only when configured", async () => {
    const base = { PUBLIC_BOOKING_KEY_SECRET: KEY_SECRET, PUBLIC_RATE_ADDRESS_WRITES: "2" };
    const wr = (a: Running) => hit(a, "/public/v1/pages/zsb1_forged/requests",
      { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }).then((r) => r.status);
    for (const [env, exp, line] of [[base, [404, 404, 429, 429], null],
      [{ ...base, PUBLIC_RATE_LIMIT_STORE: "memory" }, [404, 404, 404, 404], "PUBLIC_RATE_LIMIT_STORE=memory"]] as const) {
      await withApis([env, env], async ([a, b]) => {
        expect([await wr(a!), await wr(b!), await wr(a!), await wr(b!)]).toEqual(exp);
        if (line) expect(a!.output()).toContain(line);
      });
    }
    const [TOKEN, PDF] = [["entry", "intake", "w".repeat(32)].join("-"), Buffer.from("%PDF-1.4\n% entry point upload\n%%EOF\n", "latin1")];
    const up = (a: Running, headers: Record<string, string>) => hit(a, "/v1/document-intake/uploads", {
      method: "POST", headers: { "Content-Type": "application/pdf", "X-Filename": "prices.pdf", "Idempotency-Key": crypto.randomUUID(),
        ...headers }, body: PDF });
    await withApis([{ SITES_STORE: "memory", DOCUMENT_INTAKE_WORKER_TOKEN: TOKEN }], async ([api]) => {
      expect((await up(api!, {})).status).toBe(401);
      const q = await up(api!, { Authorization: `Bearer ${await memberTok()}` });
      const job = await q.json() as { jobId: string; status: string }; expect([q.status, job.status]).toEqual([201, "queued"]);
      const cl = (t: string) => hit(api!, "/v1/workers/document-intake/claim",
        { method: "POST", headers: { Authorization: `Bearer ${t}` } });
      expect((await cl("x".repeat(40))).status).toBe(401);
      const cr = await cl(TOKEN); const lease = (await cr.json() as { job: { id: string; leaseToken: string } }).job;
      expect([cr.status, lease.id]).toEqual([200, job.jobId]);
      const file = await hit(api!, `/v1/workers/document-intake/jobs/${job.jobId}/file`,
        { headers: { Authorization: `Bearer ${TOKEN}`, "X-Lease-Token": lease.leaseToken } });
      expect([file.status, Buffer.from(await file.arrayBuffer()), api!.output().includes(TOKEN)]).toEqual([200, PDF, false]);
    });
    await withApis([{ SITES_STORE: "memory" }], async ([off]) => {
      expect([(await up(off!, { Authorization: `Bearer ${await memberTok()}` })).status,
        (await hit(off!, "/v1/workers/document-intake/claim", { method: "POST", headers: { Authorization: `Bearer ${TOKEN}` } })).status])
        .toEqual([404, 401]);
    });
    const [CUR, PREV] = [["entry", "sign-in", "c".repeat(32)].join("-"), ["entry", "sign-in", "p".repeat(32)].join("-")];
    const adm = (a: Running, addr: string, sec: string) => hit(a, "/public/v1/sign-in/admit", {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${sec}` },
      body: JSON.stringify({ address: addr, perAddress: 4, global: 1000 }) });
    const siEnv = { SIGN_IN_LIMITER_SECRET: CUR, SIGN_IN_LIMITER_PREVIOUS_SECRET: PREV };
    await withApis([siEnv, siEnv], async ([a, b]) => {
      expect((await hit(a!, "/public/v1/sign-in/admit", { method: "POST" })).status).toBe(401);
      const res = await Promise.all(Array.from({ length: 12 }, (_, i) => adm(i % 2 ? b! : a!, "192.0.2.201", CUR)));
      const st = res.map((r) => r.status);
      expect([st.filter((s) => s === 204).length, st.filter((s) => s === 429).length,
        res.find((r) => r.status === 429)?.headers.get("cache-control"),
        (await adm(a!, "192.0.2.202", PREV)).status, (await adm(b!, "192.0.2.203", PREV)).status,
        (await adm(b!, "192.0.2.204", "q".repeat(40))).status, new RegExp(`${CUR}|${PREV}`).test(a!.output() + b!.output())])
        .toEqual([4, 8, "no-store", 204, 204, 401, false]);
    });
    await withApis([{}], async ([off]) => { expect((await adm(off!, "192.0.2.205", CUR)).status).toBe(404); });
  }, CHILD_MS);
});
