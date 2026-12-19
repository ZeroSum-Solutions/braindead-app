import { randomUUID } from "node:crypto";
import { createServer, connect, type Socket } from "node:net";
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vitest";
import { createOrFindContactOutputSchema, publicBookingReplySchema } from "@zs/contracts";
import { createLocalStubSessionCheck } from "@zs/core";
import { createRuntimePool, createScopedDatabase, DatabaseUnavailable, type ScopedDatabase, type Transaction } from "@zs/db";
import { createApp, createHs256Verifier } from "../src/app.js";
import { addResource, api, expectErr } from "./api-test-kit.js";
import {
  answeredAtDeadline, call, clock, createApiHarness, KEY_SECRET, ORIGIN, provisionPage,
  PUBLIC_BASE_URL, SECRET, type ApiHarness, waitUntil,} from "./helpers.js";
const DB_TEST_MS = 120_000;
const DEADLINE_MS = 30_000;
const publicIntake = { keySecrets: { current: KEY_SECRET }, publicBaseUrl: PUBLIC_BASE_URL };
let h: ApiHarness;
beforeAll(async () => { h = await createApiHarness({ publicIntake: {} }); }, DB_TEST_MS);
afterAll(async () => { await h?.close(); });
const makeApp = (db: ScopedDatabase, requestTimeoutMs = DEADLINE_MS, withPublic = false) => createApp({
  verifier: createHs256Verifier(SECRET, { clock }), sessionCheck: createLocalStubSessionCheck(h.database.db, clock),
  clock, db, generateId: randomUUID, config: { allowedOrigins: [ORIGIN], requestTimeoutMs }, ...(withPublic ? { publicIntake } : {}),});
/** TCP proxy as zs_runtime that forwards a write's COMMIT to Postgres but drops its reply. */
async function commitReplyLosingProxy(databaseUrl: string) {
  const target = new URL(databaseUrl);
  const sockets = new Set<Socket>();
  let held!: () => void;
  const stalled = new Promise<void>((resolve) => { held = resolve; });
  const server = createServer((client) => {
    let wrote = false; let isStalled = false; let tail = Buffer.alloc(0);
    const upstream = connect(Number(target.port || 5432), target.hostname);
    for (const s of [client, upstream]) {
      sockets.add(s); s.on("error", () => undefined); s.on("close", () => { client.destroy(); upstream.destroy(); });
    }
    client.on("data", (chunk: Buffer) => {
      upstream.write(chunk);
      const seen = Buffer.concat([tail, chunk]); tail = seen.subarray(Math.max(0, seen.length - 16));
      if (seen.includes("INSERT INTO")) wrote = true;
      if (wrote && seen.includes("COMMIT\0")) isStalled = true;
    });
    upstream.on("data", (chunk) => { if (isStalled) held(); else client.write(chunk); });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = new URL(databaseUrl);
  const port = String((server.address() as { port: number }).port);
  Object.assign(url, { username: "zs_runtime", password: "", hostname: "127.0.0.1", port });
  return {
    url: url.href, stalled, close: async () => { for (const s of sockets) s.destroy(); await new Promise((r) => server.close(r)); },};
}

async function withProxy(withPublic: boolean, fn: (app: ReturnType<typeof makeApp>, stalled: Promise<void>) => Promise<void>) {
  const proxy = await commitReplyLosingProxy(h.database.url);
  const pool = createRuntimePool({ connectionString: proxy.url, max: 2, connectionTimeoutMs: 2000, onError: () => undefined });
  try {
    const inner = createScopedDatabase(pool); const failures: unknown[] = [];
    const db: ScopedDatabase = withPublic ? inner : {
      ...inner, tenant: (tId, work, opts) => inner.tenant(tId, work, opts).catch((err: unknown) => { failures.push(err); throw err; }),};
    await fn(makeApp(db, DEADLINE_MS, withPublic), proxy.stalled);
    if (!withPublic) {
      await waitUntil(() => failures.length > 0, "the transaction to report its outcome");
      expect(failures).toHaveLength(1);
      expect(failures[0]).toBeInstanceOf(DatabaseUnavailable);
      expect((failures[0] as DatabaseUnavailable).reason).toBe("commit_unknown");
    }
  } finally { await proxy.close(); await pool.end().catch(() => undefined); }}

async function bookablePage() {
  const resourceId = await addResource(h, h.a.tenantId, { schedule: "weekdays", name: "Fitting room" });
  const page = await provisionPage(h, h.a, { resourceIds: [resourceId] });
  const body = {
    resourceId, startsAt: "2026-10-20T10:00:00.000Z", name: "Mira Rowe",
    email: `mira.${randomUUID().slice(0, 8)}@haldenrowe.example`, phone: null, notes: null,
    consent: { email: false, sms: false }, disclosureVersion: "v1", channel: "widget", website: "",};
  const bookings = async () => (await h.database.pool.query(
    "SELECT id FROM bookings WHERE tenant_id=$1 AND resource_id=$2", [h.a.tenantId, resourceId])).rows;
  return { path: `/public/v1/pages/${page.key}/requests`, body, bookings };
}

describe("lost COMMIT reply & lock timeout at deadline", () => {
  it("contact write answers 503, reports commit_unknown, and retries replay committed row", async () => {
    const key = randomUUID(); const body = { displayName: "Lost Reply", email: "lost-reply@example.com" };
    await withProxy(false, async (stalling, stalled) => {
      expectErr(await answeredAtDeadline(() => api(stalling, h.a.token).post("/v1/crm/contacts", body, { key }), stalled, DEADLINE_MS),
        503, "Unavailable");
    });
    const rows = await h.database.pool.query<{ id: string }>(
      "SELECT id FROM crm_contacts WHERE tenant_id=$1 AND normalized_email=$2", [h.a.tenantId, body.email]);
    expect(rows.rows).toHaveLength(1);
    const retried = await api(h.app, h.a.token).post("/v1/crm/contacts", body, { key });
    expect(retried.status).toBe(201);
    expect(createOrFindContactOutputSchema.parse(retried.body).result).toMatchObject({ created: true, contact: { id: rows.rows[0]!.id } });
    expect((await h.database.pool.query("SELECT 1 FROM crm_contacts WHERE tenant_id=$1 AND normalized_email=$2",
      [h.a.tenantId, body.email])).rowCount).toBe(1);
  }, DB_TEST_MS);

  it("public booking answers 503 on lost COMMIT reply or lock timeout, and retries replay", async () => {
    const p1 = await bookablePage(); const k1 = randomUUID();
    await withProxy(true, async (stalling, stalled) => {
      const first = await answeredAtDeadline(() => call(stalling, "POST", p1.path, { key: k1, body: p1.body }), stalled, DEADLINE_MS);
      expectErr(first, 503, "Unavailable");
      expect([first.headers.get("retry-after"), first.headers.get("cache-control")]).toEqual(["1", "no-store"]);
    });
    expect(await p1.bookings()).toHaveLength(1);
    const r1 = await call(h.app, "POST", p1.path, { key: k1, body: p1.body });
    expect([r1.status, publicBookingReplySchema.parse(r1.body).startsAt]).toEqual([201, p1.body.startsAt]);
    expect(await p1.bookings()).toHaveLength(1);
    let release!: () => void; const gate = new Promise<void>((r) => { release = r; }); onTestFinished(() => release());
    let holding!: () => void; const held = new Promise<void>((r) => { holding = r; });
    const rt = createScopedDatabase(h.database.runtimePool);
    const slow: ScopedDatabase = {
      ...rt, tenant: (tId, work, opts) => rt.tenant(tId, (tx) => {
        let first = true;
        const gated: Transaction = {
          query: (async (...args: unknown[]) => {
            const res = await (tx.query as (...a: unknown[]) => Promise<unknown>)(...args);
            if (first && String(args[0]).includes("pg_advisory_xact_lock")) { first = false; holding(); await gate; }
            return res;
          }) as Transaction["query"],};
        return work(gated);
      }, opts),};
    const p2 = await bookablePage(); const k2 = randomUUID();
    const original = call(makeApp(slow, 600_000, true), "POST", p2.path, { key: k2, body: p2.body });
    original.catch(() => undefined); await held;
    expectErr(await call(makeApp(createScopedDatabase(h.database.runtimePool, { lockTimeoutMs: 200 }), 600_000, true),
      "POST", p2.path, { key: k2, body: p2.body }), 503, "Unavailable");
    release();
    const done = await original;
    expect(done.status).toBe(201);
    expect(await call(h.app, "POST", p2.path, { key: k2, body: p2.body })).toMatchObject({ status: 201, body: done.body });
    expect(await p2.bookings()).toHaveLength(1);
  }, DB_TEST_MS);
});
