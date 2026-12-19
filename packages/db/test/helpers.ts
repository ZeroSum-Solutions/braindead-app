import { randomUUID } from "node:crypto";
import { copyFile, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Pool, type PoolClient, type QueryResult } from "pg";
import { afterAll, beforeAll, expect } from "vitest";
import { migrate } from "../src/migrate.js";
import { asService, type Transaction } from "../src/scoped.js";
import { createTestDatabase, createTwoTenantFixture, type TestDatabase } from "../src/testing.js";

export const MIGRATIONS_DIR = new URL("../../../supabase/migrations/", import.meta.url);
export const plantedLoginPattern = "^zs_guard_[0-9a-f]{12}$";
export const plantedLoginName = () => `zs_guard_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
export const expectedOwner = (r: { fn: string; definer: boolean }): string =>
  !r.definer ? "zs_function_owner"
    : /^(?:rate_limit_(?:take|receipt_take|refund)|connections_org_budget)\(/.test(r.fn) ? "zs_rate_limiter" : "zs_dispatcher";

export type Runner = <R>(work: (tx: Transaction) => Promise<R>) => Promise<R>;
export interface DbRole {
  readonly id: string; readonly run: Runner;
  exec(sql: string, params?: unknown[]): Promise<QueryResult>;
  rows<T extends object = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  one<T extends object = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T>;
  count(sql: string, params?: unknown[]): Promise<number>;
}
export const makeRole = (id: string, run: Runner): DbRole => ({
  id, run,
  exec: (sql, p) => run((tx) => tx.query(sql, p)),
  rows: <T extends object = Record<string, unknown>>(sql: string, p?: unknown[]) => run(async (tx) => (await tx.query<T>(sql, p)).rows),
  one: async <T extends object = Record<string, unknown>>(sql: string, p?: unknown[]) =>
    (await run(async (tx) => (await tx.query<T>(sql, p)).rows))[0]!,
  count: (sql, p) => run(async (tx) => (await tx.query(sql, p)).rowCount ?? 0),
});
export const useDb = () => {
  let db!: TestDatabase; beforeAll(async () => { db = await createTestDatabase(); }, 120_000); afterAll(async () => { await db?.close(); });
  return { get db() { return db; } };
};
export const useTwoTenantDb = () => {
  let db!: TestDatabase, a!: DbRole, b!: DbRole, s!: DbRole;
  beforeAll(async () => {
    db = await createTestDatabase(); const fx = await createTwoTenantFixture(db);
    a = makeRole(fx.a.tenantId, fx.a.run); b = makeRole(fx.b.tenantId, fx.b.run); s = makeRole("", fx.service);
  });
  afterAll(async () => { await db?.close(); });
  return { get db() { return db; }, get a() { return a; }, get b() { return b; }, get s() { return s; },
    admin: <R>(work: (tx: PoolClient) => Promise<R>, rollback = false) => withTx(db.pool, work, { rollback }) };
};

type Lazy = Promise<unknown> | (() => Promise<unknown>);
const toP = (x: Lazy) => (typeof x === "function" ? Promise.resolve().then(x) : x);
export const expectCode = (target: Lazy, code: string, constraint?: string, label?: string) =>
  expect(toP(target), label).rejects.toMatchObject(constraint ? { code, constraint } : { code });
export const denySql = async (
  r: DbRole, code: string, items: readonly (string | readonly [string, readonly unknown[]])[], constraint?: string,
) => {
  for (const it of items) {
    const [sql, params] = typeof it === "string" ? [it, undefined] : [it[0], [...it[1]]];
    await expectCode(r.exec(sql, params), code, constraint, sql);
  }
};
export async function withClient<R>(pool: Pool, work: (c: PoolClient) => Promise<R>): Promise<R> {
  const c = await pool.connect(); try { return await work(c); } finally { c.release(); }
}
export const withTx = <R>(
  pool: Pool, work: (c: PoolClient) => Promise<R>, opts: { rollback?: boolean; tenantId?: string; setup?: string } = {},
) => withClient(pool, async (c) => {
  await c.query("BEGIN");
  try {
    if (opts.setup) await c.query(opts.setup);
    if (opts.tenantId !== undefined) await c.query("SELECT set_config('app.tenant_id',$1,true)", [opts.tenantId]);
    const res = await work(c); await c.query(opts.rollback ? "ROLLBACK" : "COMMIT"); return res;
  } catch (e) { await c.query("ROLLBACK").catch(() => undefined); throw e; }
});
export async function withPool<R>(pool: Pool, work: (p: Pool) => Promise<R>, swallow = false): Promise<R> {
  try { return await work(pool); } finally { await (swallow ? pool.end().catch(() => undefined) : pool.end()); }
}
export const runtimeUrl = (db: TestDatabase) => { const u = new URL(db.url); u.username = "zs_runtime"; return u.href; };
export const listMigrations = async (pred: (n: string) => boolean = () => true) =>
  (await readdir(MIGRATIONS_DIR)).filter((n) => n.endsWith(".sql") && pred(n)).sort();
export interface StagedCtx {
  db: TestDatabase; s: DbRole; dir: string; copy: (pred: (n: string) => boolean) => Promise<void>;
  migrateAs: (dir?: string, onNotice?: (m: string) => void) => ReturnType<typeof migrate>;
}
export async function withStagedDb<R>(
  include: (n: string) => boolean, body: (ctx: StagedCtx) => Promise<R>,
  opts: { nonSuperuserMigrator?: boolean; authStub?: boolean } = {},
): Promise<R> {
  const dir = await mkdtemp(join(tmpdir(), "zs-migrations-"));
  const copy = async (pred: (n: string) => boolean) => {
    for (const n of await listMigrations(pred)) await copyFile(new URL(n, MIGRATIONS_DIR), join(dir, n));
  };
  try {
    await copy(include);
    const db = await createTestDatabase(undefined, { migrations: pathToFileURL(`${dir}/`), ...opts });
    const s = makeRole("", (w) => asService(db.servicePool, w));
    const migrateAs = (d?: string, onNotice?: (m: string) => void) => {
      const u = new URL(db.url); if (db.migrator) u.username = db.migrator;
      return withPool(new Pool({ connectionString: u.href, max: 1 }), (p) => {
        if (onNotice) p.on("connect", (c) => c.on("notice", (n) => onNotice(n.message ?? "")));
        return migrate(p, d ? pathToFileURL(`${d}/`) : MIGRATIONS_DIR);
      });
    };
    try { return await body({ db, s, dir, copy, migrateAs }); } finally { await db.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
}

const seed = async (r: DbRole, sql: string, p: unknown[], id: string) => { await r.exec(sql, p); return id; };
export const seedTenant = (r: DbRole, name = "Tenant", id = randomUUID()) =>
  seed(r, "INSERT INTO tenants (tenant_id,name) VALUES ($1,$2)", [id, name], id);
export const seedMember = (
  r: DbRole, tid: string, id = randomUUID(), role = "owner", at = "2026-11-06T12:00:00.000Z", userId?: string,
) => seed(r, `INSERT INTO tenant_members (tenant_id,id,email,${userId ? "user_id," : ""}role,created_at,updated_at)`
  + ` VALUES ($1,$2,$3,${userId ? "$6," : ""}$4,$5,$5)`,
userId ? [tid, id, `${id}@example.test`, role, at, userId] : [tid, id, `${id}@example.test`, role, at], id);
export const seedContact = (
  r: DbRole, tid: string, name = "Mira", email?: string | null, at = "2026-10-18T09:00:00.000Z", phone: string | null = null,
) => {
  const id = randomUUID();
  return seed(r, "INSERT INTO crm_contacts (tenant_id,id,display_name,normalized_email,e164_phone,created_at,updated_at)"
    + " VALUES ($1,$2,$3,$4,$5,$6,$6)", [tid, id, name, email === undefined ? `${id}@example.com` : email, phone, at], id);
};
export const seedResource = (r: DbRole, tid: string, tz = "UTC", id = randomUUID(), name?: string) =>
  seed(r, `INSERT INTO booking_resources (tenant_id,id,${name ? "name," : ""}time_zone,slot_length_minutes,slot_step_minutes,`
    + "buffer_before_minutes,buffer_after_minutes,minimum_notice_minutes,booking_horizon_minutes)"
    + ` VALUES ($1,$2,${name ? "$4," : ""}$3,30,30,0,0,0,60)`, name ? [tid, id, tz, name] : [tid, id, tz], id);
export const seedPage = (r: DbRole, tid: string, id = randomUUID(), title = "Page") =>
  seed(r, "INSERT INTO booking_pages (tenant_id,id,title,created_at) VALUES ($1,$2,$3,now())", [tid, id, title], id);
export const seedAction = (r: DbRole, tid: string, id = randomUUID(), type = "test.order", key: string = id) =>
  seed(r, "INSERT INTO actions (tenant_id,id,actor_id,action_type,target,payload,idempotency_key,result,created_at)"
    + " VALUES ($1,$2,$3,$4,'{}','{}',$5,'{}',now())", [tid, id, randomUUID(), type, key], id);
export const seedPipeline = (r: DbRole, tid: string, name = "Sales", id = randomUUID()) =>
  seed(r, "INSERT INTO crm_pipelines (tenant_id,id,name) VALUES ($1,$2,$3)", [tid, id, name], id);
export const insertConnSql = (withComposio: boolean) =>
  `INSERT INTO connections (tenant_id,id,tier,toolkit,${withComposio ? "composio_account_id," : ""}`
  + "external_account_id,account_domain,account_label,status,connected_by,last_checked_at,created_at,updated_at)"
  + ` VALUES ($1,$2,$3,$4,${withComposio ? "$5,$6,$7,'Shop',$8,$9,$10,$10,$10" : "$5,$6,'Shop',$7,$8,$9,$9,$9"})`;
