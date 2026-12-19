// industry-templates.md IT-9 & acceptance 7: local and hosted owner-run tenant creation.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyTemplateResponseSchema } from "@zs/contracts";
import { asService } from "@zs/db";
import { createTestDatabase, readAuthUserTenant, startAuthSession, upsertAuthUser, type TestDatabase } from "@zs/db/testing";
import { parseHostedTenantCreateArgs, runHostedTenantCreate } from "../src/hosted-tenant-create.js";
import { createSupabaseAuthAdmin } from "../src/supabase-auth-admin.js";
import {
  createTenant, readTenantState, runTenantCreate, tenantIdForKey, type TenantCreateInput, type TenantCreateSummary,
} from "../src/tenant-create.js";
import { FAKE_REF, FAKE_SERVICE_KEY, fakeGoTrue } from "./fake-gotrue.js";
import { appOnDatabase, call, clock, tokenFor } from "./helpers.js";

const [API_DIR, TSX] = [fileURLToPath(new URL("..", import.meta.url)), fileURLToPath(new URL("../node_modules/.bin/tsx", import.meta.url))];
let database: TestDatabase;
beforeAll(async () => { database = await createTestDatabase(); }, 60_000);
afterAll(async () => { await database?.close(); });

async function tenantCreate(argv: string[]) {
  const child = spawn(TSX, ["src/scripts/tenant-create.ts", ...argv], {
    cwd: API_DIR, stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", DATABASE_URL: database.url },
  });
  let output = "";
  for (const s of [child.stdout, child.stderr]) s.on("data", (c: Buffer) => { output += c.toString(); });
  return { code: (await once(child, "exit"))[0] as number | null, output };
}
const args = (k: string, n: string, e: string, z?: string) =>
  ["--key", k, "--name", n, "--owner-email", e, ...(z ? ["--time-zone", z] : [])];
const advisoryLocks = async () => Number((await database.pool.query(
  "SELECT count(*)::int AS n FROM pg_locks WHERE locktype='advisory' "
  + "AND database=(SELECT oid FROM pg_database WHERE datname=current_database())")).rows[0].n);
const rowsOf = (tid: string) => asService(database.servicePool, async (tx) => ({
  tenants: (await tx.query("SELECT name FROM tenants WHERE tenant_id=$1", [tid])).rows,
  profile: (await tx.query("SELECT display_name, time_zone, revision FROM business_profiles WHERE tenant_id=$1", [tid])).rows,
  members: (await tx.query("SELECT email, user_id, role::text AS role FROM tenant_members WHERE tenant_id=$1 ORDER BY email", [tid])).rows,
}));

describe("tenant:create & createTenant (IT-9, D2, D3)", () => {
  it("CLI dry-runs, creates, replays, refuses mismatched/bad args, binds user, applies agency", async () => {
    const [key, email] = ["zero-sum", "owner@zerosum.example"];
    const tenantId = tenantIdForKey(key);
    const dry = await tenantCreate([...args(key, "Zero Sum Solutions", email, "America/Los_Angeles"), "--dry-run"]);
    expect([dry.code, JSON.parse(dry.output), await rowsOf(tenantId)]).toEqual([0, expect.objectContaining({
      mode: "dry-run", result: "nothing written",
      plan: expect.objectContaining({
        tenantId, key, name: "Zero Sum Solutions", tenant: "would-create", timeZoneStep: "would-set",
        owner: expect.objectContaining({ kind: "would-provision", email, userExists: false }),
      }),
    }), { tenants: [], profile: [], members: [] }]);
    const created = await tenantCreate(args(key, "Zero Sum Solutions", email, "America/Los_Angeles"));
    const after = await rowsOf(tenantId);
    expect([created.code, JSON.parse(created.output), after]).toEqual([0, expect.objectContaining({
      result: "done", tenant: "created", timeZoneStep: "set",
      owner: expect.objectContaining({
        kind: "provisioned",
        summary: expect.objectContaining({ action: "created", role: "owner", userId: null, tenantClaim: "no-user" }),
      }),
    }), {
      tenants: [{ name: "Zero Sum Solutions" }],
      profile: [{ display_name: "Zero Sum Solutions", time_zone: "America/Los_Angeles", revision: 2 }],
      members: [{ email, user_id: null, role: "owner" }],
    }]);
    const rerun = await tenantCreate(args(key, "Zero Sum Solutions", email, "America/Los_Angeles"));
    const rerunNoTz = await tenantCreate(args(key, "Zero Sum Solutions", email));
    expect([rerun.code, JSON.parse(rerun.output), rerunNoTz.code, await rowsOf(tenantId)]).toEqual([0, expect.objectContaining({
      tenant: "unchanged", timeZoneStep: "unchanged",
      owner: expect.objectContaining({ kind: "provisioned", summary: expect.objectContaining({ action: "unchanged" }) }),
    }), 0, after]);
    for (const [argv, pat] of [
      [args(key, "Zero Sum Solutions", "someone@else.example", "America/Los_Angeles"), /another owner email/],
      [args(key, "Zero Sum LLC", email, "America/Los_Angeles"), /another name/],
      [args(key, "Zero Sum Solutions", email, "Europe/Paris"), /another time zone/],
      [args(key, "Zero Sum Solutions", email, "Mars/Olympus_Mons"), /IANA time zone/],
      [args("Zero_Sum", "Zero Sum Solutions", email), /--key must match/], [args("zs", "Zero Sum Solutions", email), /--key must match/],
      [args(`z${"a".repeat(40)}`, "Zero Sum Solutions", email), /--key must match/],
      [["--key=-zero", "--name", "Zero Sum Solutions", "--owner-email", email], /--key must match/],
    ] as [string[], RegExp][]) { const b = await tenantCreate(argv); expect([b.code, b.output]).toEqual([1, expect.stringMatching(pat)]); }
    expect([await rowsOf(tenantId), (await rowsOf(tenantIdForKey("zs"))).tenants]).toEqual([after, []]);
    const userId = await upsertAuthUser(database.pool, { email, appMetadata: { provider: "email" } });
    const bound = await tenantCreate(args(key, "Zero Sum Solutions", email, "America/Los_Angeles"));
    expect([bound.code, JSON.parse(bound.output), await readAuthUserTenant(database.pool, userId)]).toEqual([0, expect.objectContaining({
      owner: expect.objectContaining({ summary: expect.objectContaining({ action: "bound", userId, tenantClaim: "set" }) }),
    }), tenantId]);
    const token = await tokenFor({ tenantId, actorId: userId, sessionId: await startAuthSession(database.pool, userId) });
    const app = appOnDatabase(database.db, { activepieces: false });
    const applied = await call(app, "POST", "/v1/setup/apply", { token, body: { templateId: "agency", timeZone: "America/Los_Angeles" } });
    const setup = (await call(app, "GET", "/v1/setup", { token })).body.applied;
    expect([applied.status, applyTemplateResponseSchema.parse(applied.body).result, setup]).toEqual([
      201,
      expect.objectContaining({ templateId: "agency", timeZone: "America/Los_Angeles" }),
      expect.objectContaining({ templateId: "agency", published: false }),
    ]);
  });

  type ClaimMap = Map<string, { id: string; tenantId: string | null }>;
  const deps = (claims: ClaimMap = new Map()) => ({
    service: database.servicePool, clock, generateId: randomUUID, auth: {
      findUser: async (e: string) => claims.get(e) ?? null,
      setTenantClaim: async (uid: string, tid: string) => {
        for (const [e, u] of claims) if (u.id === uid) claims.set(e, { id: uid, tenantId: tid });
      },
    },
  });
  const inp = (over: Partial<TenantCreateInput> = {}): TenantCreateInput =>
    ({ key: `t-${randomUUID().slice(0, 8)}`, name: "Halden & Rowe", ownerEmail: "owner@halden.example", dryRun: false, ...over });
  const ct = (over: Partial<TenantCreateInput> = {}, c?: ClaimMap) => createTenant(deps(c), inp(over));

  it("enforces single-tenant owner, serializes races, resumes safely, leaks no locks, checks claim", async () => {
    const [claims, uid] = [new Map<string, { id: string; tenantId: string | null }>(), randomUUID()];
    const first = await ct({ ownerEmail: "shared@owner.example" }, claims);
    claims.set("shared@owner.example", { id: uid, tenantId: first.tenantId });
    const sec = inp({ ownerEmail: "shared@owner.example", name: "Rowe Studio" });
    for (const dryRun of [true, false]) {
      await expect(createTenant(deps(claims), { ...sec, dryRun })).rejects.toThrow(/already holds the tenant claim of tenant/);
    }
    expect([(await rowsOf(tenantIdForKey(sec.key))).tenants, claims.get("shared@owner.example")])
      .toEqual([[], { id: uid, tenantId: first.tenantId }]);
    const p1 = await ct({ ownerEmail: "pending@owner.example" });
    const p2 = inp({ ownerEmail: "pending@owner.example", name: "Rowe Studio" });
    await expect(createTenant(deps(), p2)).rejects.toThrow(/already a owner of tenant/);
    const staffTid = tenantIdForKey("staff-elsewhere");
    await asService(database.servicePool, async (tx) => {
      await tx.query("INSERT INTO tenants (tenant_id,name) VALUES ($1,'Elsewhere')", [staffTid]);
      await tx.query(
        "INSERT INTO tenant_members (tenant_id,id,email,user_id,role,created_at,updated_at) "
        + "VALUES ($1,$2,'crew@owner.example',NULL,'staff',now(),now())", [staffTid, randomUUID()]);
    });
    await expect(ct({ ownerEmail: "crew@owner.example" })).rejects.toThrow(/already a staff of tenant/);
    expect((await rowsOf(tenantIdForKey(p2.key))).tenants).toEqual([]);
    await expect(ct({ key: p1.key, ownerEmail: "pending@owner.example" })).resolves.toMatchObject({ tenant: "unchanged" });

    for (const exists of [false, true]) {
      const [email, c] = [`race-${randomUUID().slice(0, 8)}@owner.example`, new Map<string, { id: string; tenantId: string | null }>()];
      if (exists) c.set(email, { id: randomUUID(), tenantId: null });
      const [a, b] = [inp({ ownerEmail: email, name: "Race A" }), inp({ ownerEmail: email, name: "Race B" })];
      const res = await Promise.allSettled([createTenant(deps(c), a), createTenant(deps(c), b)]);
      expect([res.filter((r) => r.status === "fulfilled").length,
        String((res.find((r) => r.status === "rejected") as PromiseRejectedResult).reason)])
        .toEqual([1, expect.stringMatching(/one tenant claim per user/)]);
      const made = (await Promise.all([a, b].map((x) => rowsOf(tenantIdForKey(x.key))))).filter((r) => r.tenants.length > 0);
      expect([made.length, made[0]!.members]).toEqual([1, [{ email, user_id: exists ? c.get(email)!.id : null, role: "owner" }]]);
    }
    const base = inp({ name: "Same Key" });
    const sameKey = await Promise.allSettled([createTenant(deps(), { ...base, ownerEmail: "first@owner.example" }),
      createTenant(deps(), { ...base, ownerEmail: "second@owner.example" })]);
    const winner = (sameKey.find((r) => r.status === "fulfilled") as PromiseFulfilledResult<TenantCreateSummary>).value;
    expect([sameKey.filter((r) => r.status === "fulfilled").length,
      String((sameKey.find((r) => r.status === "rejected") as PromiseRejectedResult).reason), (await rowsOf(winner.tenantId)).members])
      .toEqual([1, expect.stringMatching(/another owner email/), [{ email: winner.ownerEmail, user_id: null, role: "owner" }]]);

    const inter = inp({ ownerEmail: "intended@owner.example", name: "Interrupted" });
    const crash = () => { throw new Error("simulated crash"); };
    await expect(createTenant({ ...deps(), generateId: crash }, inter)).rejects.toThrow(/simulated crash/);
    await expect(createTenant(deps(), { ...inter, ownerEmail: "someone-else@owner.example" })).rejects.toThrow(/another owner email/);
    expect((await rowsOf(tenantIdForKey(inter.key))).members).toEqual([]);
    await expect(createTenant(deps(), inter)).resolves
      .toMatchObject({ tenant: "unchanged", owner: { kind: "provisioned", summary: { action: "created" } } });
    await expect(ct({ name: " bad " })).rejects.toThrow(/no outer spaces/);
    await expect(ct({ name: "x".repeat(121) })).rejects.toThrow(/1 to 120/);
    for (const tz of ["", "Mars"]) await expect(ct({ timeZone: tz })).rejects.toThrow(/IANA time zone/);
    const authDown = { findUser: async () => { throw new Error("auth down"); }, setTenantClaim: async () => undefined };
    await expect(createTenant({ ...deps(), auth: authDown }, inp())).rejects.toThrow(/auth down/);
    await expect(advisoryLocks()).resolves.toBe(0);
    const client = await database.servicePool.connect();
    try { expect((await client.query("SHOW lock_timeout")).rows[0].lock_timeout).toBe("0"); } finally { client.release(); }

    const [bEmail, bc] = ["bound@owner.example", new Map<string, { id: string; tenantId: string | null }>()];
    bc.set(bEmail, { id: randomUUID(), tenantId: null });
    const body = inp({ ownerEmail: bEmail, name: "Claim Check" });
    const run = (readTenantClaim: (id: string) => Promise<string | null>) => runTenantCreate({ mode: "apply" }, {
      input: { key: body.key, name: body.name, ownerEmail: bEmail }, target: {}, create: (r) => createTenant(deps(bc), r),
      readState: (id, addr) => readTenantState(database.servicePool, id, addr),
      readTenantClaim, clock, log: () => undefined, logError: () => undefined,
    });
    await expect(run(async () => null)).rejects.toThrow(/tenant claim read back/);
    await expect(run(async () => tenantIdForKey(body.key))).resolves
      .toMatchObject({ tenant: "unchanged", owner: { summary: { action: "unchanged", tenantClaim: "present" } } });
  });
});

describe("db:hosted-tenant-create", () => {
  const SERVICE_URL = `postgres://postgres.${FAKE_REF}:fake-password@aws-0-us-east-1.pooler.supabase.com:5432/postgres`;
  const ENV = { ZS_TARGET_REF: FAKE_REF, SERVICE_DATABASE_URL: SERVICE_URL, SUPABASE_SERVICE_ROLE_KEY: FAKE_SERVICE_KEY };
  const base = ["--key", "hosted-one", "--name", "Hosted One", "--owner-email", "owner@hosted.example", "--time-zone", "UTC"];
  it("validates args/target before connecting, applies with receipt, hides secret, rejects overwrite", async () => {
    const bad: [string[], Record<string, string | undefined>, RegExp][] = [
      [["--key", "hosted-one", "--dry-run"], ENV, /--owner-email/],
      [base, ENV, /exactly one of --dry-run or --apply/],
      [[...base, "--apply", "--receipt", "r.json"], ENV, /--backup/],
      [[...base, "--dry-run", "--receipt", "r.json"], ENV, /with --apply only/],
      [[...base, "--dry-run"], { ...ENV, ZS_TARGET_REF: undefined }, /.+/],
      [[...base, "--dry-run"], { ...ENV, SERVICE_DATABASE_URL: database.url }, /.+/],
      [[...base, "--dry-run"], { ...ENV, SUPABASE_SERVICE_ROLE_KEY: undefined }, /is required/],
    ];
    for (const [argv, env, pat] of bad) expect(() => parseHostedTenantCreateArgs(argv, env)).toThrow(pat);
    expect([parseHostedTenantCreateArgs([...base, "--dry-run"], ENV),
      parseHostedTenantCreateArgs([...base.slice(0, -2), "--time-zone", "", "--dry-run"], ENV).timeZone])
      .toEqual([expect.objectContaining({ key: "hosted-one", timeZone: "UTC", mode: { mode: "dry-run" } }), ""]);
    const dir = await mkdtemp(join(tmpdir(), "zs-tenant-create-"));
    try {
      const receiptPath = join(dir, "receipt.json");
      const cfg = parseHostedTenantCreateArgs([...base, "--apply", "--backup", join(dir, "backup.dump"), "--receipt", receiptPath], ENV);
      const checked: string[] = [];
      const run = () => runHostedTenantCreate(cfg, { service: database.servicePool,
        auth: createSupabaseAuthAdmin({ projectRef: FAKE_REF, serviceKey: cfg.serviceKey, fetch: fakeGoTrue().fetch }),
        checkBackup: async (p) => { checked.push(p); return { sha256: "0".repeat(64) }; },
        clock, generateId: randomUUID, log: () => undefined, logError: () => undefined });
      expect([await run(), checked]).toEqual([expect.objectContaining({
        tenant: "created", timeZoneStep: "set", owner: expect.objectContaining({ kind: "provisioned" }),
      }), [join(dir, "backup.dump")]]);
      const receipt = JSON.parse(await readFile(receiptPath, "utf8"));
      expect([receipt, JSON.stringify(receipt).includes(FAKE_SERVICE_KEY)]).toEqual([expect.objectContaining({
        mode: "apply", key: "hosted-one", result: "done", plan: expect.objectContaining({ tenant: "would-create" }),
        applied: expect.objectContaining({ tenant: "created" }), after: expect.objectContaining({ name: "Hosted One", timeZone: "UTC",
          owner: expect.objectContaining({ role: "owner", user_id: null }) }) }), false]);
      await expect(run()).rejects.toThrow(/EEXIST/);
      expect((await rowsOf(tenantIdForKey("hosted-one"))).members).toHaveLength(1);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});
