import { randomUUID } from "node:crypto";
import { copyFile, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { meResponseSchema, memberOutputSchema } from "@zs/contracts";
import { createLocalStubSessionCheck } from "@zs/core";
import { asService, migrate } from "@zs/db";
import {
  createTestDatabase, findAuthUserByEmail, installAuthStub, readAuthUserTenant, setAuthUserTenant,
  startAuthSession, upsertAuthUser, withTestDatabase, type TestDatabase,
} from "@zs/db/testing";
import { createApp, createHs256Verifier } from "../src/app.js";
import { signDevToken } from "../src/dev-token.js";
import {
  provisionOwner, readMemberByEmail, runProvisionOwner, type AuthAdmin, type MemberState,
  type ProvisionOwnerInput, type ProvisionOwnerRunDeps, type ProvisionOwnerSummary,
} from "../src/provision-owner.js";
import { call, clock, NOW, ORIGIN, SECRET, tokenFor } from "./helpers.js";

const migrations = new URL("../../../supabase/migrations/", import.meta.url);
const MEMBERS_MIGRATION = "20261019090000";

describe("provisioning first owner predating tenant_members", () => {
  it("upgrades populated DB under FORCE RLS as non-superuser migrator, provisions owner, and signs in", async () => {
    const partial = await mkdtemp(join(tmpdir(), "zs-migrations-pre-members-"));
    try {
      for (const name of await readdir(migrations))
        if (name.endsWith(".sql") && name < MEMBERS_MIGRATION) await copyFile(new URL(name, migrations), join(partial, name));
      await withTestDatabase(async (db) => {
        const tenantId = randomUUID(), contactId = randomUUID(), pipelineId = randomUUID();
        await asService(db.servicePool, async (tx) => {
          await tx.query("INSERT INTO tenants (tenant_id,name) VALUES ($1,'Pilot Tenant')", [tenantId]);
          await tx.query(
            `INSERT INTO booking_resources (tenant_id,id,time_zone,weekly,overrides,slot_length_minutes,slot_step_minutes,
               buffer_before_minutes,buffer_after_minutes,minimum_notice_minutes,booking_horizon_minutes)
             VALUES ($1,$2,'UTC',$3::jsonb,'[]'::jsonb,60,30,0,0,0,20160)`,
            [tenantId, randomUUID(), JSON.stringify([{ weekday: 1, windows: [{ startMinute: 540, endMinute: 1020 }] }])]);
          await tx.query("INSERT INTO crm_pipelines (tenant_id,id,name) VALUES ($1,$2,'Sales')", [tenantId, pipelineId]);
          await tx.query("INSERT INTO crm_stages (tenant_id,id,pipeline_id,name,position) VALUES ($1,$2,$3,'New',0)",
            [tenantId, randomUUID(), pipelineId]);
          await tx.query(
            `INSERT INTO crm_contacts (tenant_id,id,display_name,normalized_email,e164_phone,created_at,updated_at)
             VALUES ($1,$2,'Existing Customer','customer@example.com',NULL,$3,$3)`, [tenantId, contactId, NOW]);
        });
        const url = new URL(db.url); url.username = db.migrator!;
        const migrator = new Pool({ connectionString: url.href, max: 1 });
        try { await migrate(migrator); } finally { await migrator.end(); }
        const force = await db.pool.query<{ force: boolean }>(
          "SELECT relforcerowsecurity AS force FROM pg_class WHERE oid='public.tenant_members'::regclass");
        expect(force.rows[0]!.force).toBe(true);
        expect((await db.pool.query("SELECT 1 FROM tenant_members WHERE tenant_id=$1", [tenantId])).rowCount).toBe(0);

        await installAuthStub(db.pool);
        const email = "pilot.owner@example.com", actorId = await upsertAuthUser(db.pool, { email });
        const sessionId = await startAuthSession(db.pool, actorId);
        const issued = async () => signDevToken(SECRET, {
          tenantId: (await readAuthUserTenant(db.pool, actorId)) as string, actorId, sessionId,
        }, clock, 3600);
        const app = createApp({
          verifier: createHs256Verifier(SECRET, { clock }), sessionCheck: createLocalStubSessionCheck(db.db, clock),
          clock, db: db.db, generateId: randomUUID, config: { allowedOrigins: [ORIGIN] },
        });
        expect((await call(app, "GET", "/v1/me", { token: await issued() })).status).toBe(401);
        expect((await call(app, "GET", "/v1/me", { token: await tokenFor({ tenantId, actorId, sessionId }) })).status).toBe(403);

        const summary = await provisionOwner({
          service: db.servicePool, clock, generateId: randomUUID,
          auth: { findUser: (w) => findAuthUserByEmail(db.pool, w), setTenantClaim: (id, c) => setAuthUserTenant(db.pool, id, c) },
        }, { tenantId, email: "  Pilot.Owner@Example.com ", dryRun: false });
        expect(summary).toMatchObject({
          tenantId, tenantName: "Pilot Tenant", email, role: "owner", userId: actorId, action: "created",
          tenantClaim: "set", boundUser: true, before: null, activeOwnersBefore: 0, dryRun: false,
        });
        expect(summary.notes.join(" ")).toMatch(/sign in again/);
        expect(await readAuthUserTenant(db.pool, actorId)).toBe(tenantId);

        const token = await issued();
        expect(meResponseSchema.parse((await call(app, "GET", "/v1/me", { token })).body))
          .toMatchObject({ tenantId, userId: actorId, memberId: summary.memberId, role: "owner" });
        expect((await call(app, "GET", "/v1/crm/contacts", { token })).body.items.map((i: { id: string }) => i.id))
          .toEqual([contactId]);
        const inv = await call(app, "POST", "/v1/members", {
          token, key: randomUUID(), body: { email: "staff@example.com", role: "staff" },
        });
        expect(inv.status).toBe(201);
        expect(memberOutputSchema.parse(inv.body).result)
          .toMatchObject({ email: "staff@example.com", role: "staff", status: "invited" });
      }, undefined, { migrations: pathToFileURL(`${partial}/`), nonSuperuserMigrator: true, authStub: false });
    } finally { await rm(partial, { recursive: true, force: true }); }
  }, 60_000);
});

describe("provisionOwner", () => {
  let db: TestDatabase;
  const users = new Map<string, string>(), claims = new Map<string, string>();
  const lookups: string[] = [], claimWrites: [string, string][] = [];
  beforeAll(async () => { db = await createTestDatabase(); });
  afterAll(async () => { await db?.close(); });

  const prov = (input: Omit<ProvisionOwnerInput, "dryRun"> & { dryRun?: boolean }) => provisionOwner({
    service: db.servicePool, clock, generateId: randomUUID,
    auth: {
      findUser: async (e) => { lookups.push(e); const id = users.get(e); return id ? { id, tenantId: claims.get(id) ?? null } : null; },
      setTenantClaim: async (u, t) => { claimWrites.push([u, t]); claims.set(u, t); },
    },
  }, { dryRun: false, ...input });
  const newTenant = async () => {
    const id = randomUUID();
    await asService(db.servicePool, (tx) => tx.query("INSERT INTO tenants (tenant_id,name) VALUES ($1,'Tenant')", [id]));
    return id;
  };
  const rows = (tId: string) => asService(db.servicePool, async (tx) => (await tx.query(
    "SELECT id, email, user_id, role::text AS role, updated_at FROM tenant_members WHERE tenant_id=$1 ORDER BY email", [tId])).rows);
  const addMember = (tId: string, email: string, role: "owner" | "staff", userId: string | null) =>
    asService(db.servicePool, (tx) => tx.query(
      "INSERT INTO tenant_members (tenant_id,id,email,user_id,role,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$6) RETURNING id",
      [tId, randomUUID(), email, userId, role, NOW])).then((r) => r.rows[0].id as string);
  const newEmail = () => `owner-${randomUUID().slice(0, 8)}@example.com`;

  it("covers pending->bind, claim lifecycle, idempotency, dry-run, and normalization", async () => {
    const tId = await newTenant(), email = newEmail(), userId = randomUUID();
    const pending = await prov({ tenantId: tId, email });
    expect(pending).toMatchObject({ action: "created", role: "owner", userId: null, boundUser: false, before: null });
    expect(pending.notes.join(" ")).toMatch(/re-run this step to bind/);
    users.set(email, userId);
    expect(await prov({ tenantId: tId, email, dryRun: true })).toMatchObject({ action: "bound", dryRun: true, userId });
    expect(await rows(tId)).toMatchObject([{ id: pending.memberId, user_id: null }]);
    expect(await prov({ tenantId: tId, email })).toMatchObject({
      action: "bound", memberId: pending.memberId, role: "owner", userId, boundUser: true,
      tenantClaim: "set", before: { memberId: pending.memberId, role: "owner", userId: null },
    });
    const writes = claimWrites.length;
    expect(await prov({ tenantId: tId, email: `  ${email.toUpperCase()}\t` }))
      .toMatchObject({ action: "unchanged", tenantClaim: "present", notes: [] });
    expect([lookups.at(-1), claimWrites.length]).toEqual([email, writes]);
    expect(await readMemberByEmail(db.servicePool, tId, email)).toEqual({ memberId: pending.memberId, role: "owner", userId });

    claims.delete(userId);
    expect(await prov({ tenantId: tId, email })).toMatchObject({ action: "claimed", tenantClaim: "set", boundUser: false });
    expect(claims.get(userId)).toBe(tId);
    const elsewhere = await newTenant();
    await expect(prov({ tenantId: elsewhere, email })).rejects.toThrow(/tenant claim already names another tenant/);
    expect([await rows(elsewhere), claims.get(userId)]).toEqual([[], tId]);

    const t2 = await newTenant(), e2 = newEmail(), u2 = randomUUID(); users.set(e2, u2);
    expect(await prov({ tenantId: t2, email: e2, dryRun: true }))
      .toMatchObject({ action: "created", tenantClaim: "would-set", dryRun: true });
    expect([claims.has(u2), await rows(t2)]).toEqual([false, []]);
    expect(await prov({ tenantId: t2, email: e2 })).toMatchObject({ action: "created", tenantClaim: "set" });
  });

  it("rolls back on failed auth claim, serializes concurrent binds, and rejects invalid states", async () => {
    await installAuthStub(db.pool);
    const tId = await newTenant(), email = newEmail();
    const userId = await upsertAuthUser(db.pool, { email, appMetadata: { provider: "email" } });
    const auth: AuthAdmin = {
      findUser: (w) => findAuthUserByEmail(db.pool, w),
      setTenantClaim: async () => { throw new Error("Supabase Auth admin API answered 503"); },
    };
    const deps = { service: db.servicePool, clock, generateId: randomUUID, auth };
    await expect(provisionOwner(deps, { tenantId: tId, email, dryRun: false })).rejects.toThrow(/503/);
    expect(await rows(tId)).toEqual([]);
    auth.setTenantClaim = (id, c) => setAuthUserTenant(db.pool, id, c);
    expect(await provisionOwner(deps, { tenantId: tId, email, dryRun: false })).toMatchObject({ action: "created", tenantClaim: "set" });
    const meta = (await db.pool.query("SELECT raw_app_meta_data AS meta FROM auth.users WHERE id=$1", [userId])).rows[0].meta;
    expect(meta).toEqual({ provider: "email", tenant_id: tId });

    const rEmail = newEmail(), rUser = randomUUID(), rClaims = new Map<string, string>();
    let waiting = 2, release!: () => void;
    const bothRead = new Promise<void>((r) => { release = r; });
    const rDeps = {
      service: db.servicePool, clock, generateId: randomUUID,
      auth: {
        findUser: async (w: string) => {
          expect(w).toBe(rEmail); const ans = { id: rUser, tenantId: rClaims.get(rUser) ?? null };
          if (waiting > 0 && --waiting === 0) release(); await bothRead; return ans;
        },
        setTenantClaim: async (id: string, t: string) => { await new Promise((r) => setTimeout(r, 50)); rClaims.set(id, t); },
      },
    };
    const [first, second] = [await newTenant(), await newTenant()];
    const results = await Promise.allSettled([
      provisionOwner(rDeps, { tenantId: first, email: rEmail, dryRun: false }),
      provisionOwner(rDeps, { tenantId: second, email: rEmail, dryRun: false }),
    ]);
    const lost = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect([results.filter((r) => r.status === "fulfilled").length, lost.length]).toEqual([1, 1]);
    expect(String(lost[0]!.reason)).toMatch(/tenant claim already names another tenant/);
    const winner = results[0]!.status === "fulfilled" ? first : second, loser = winner === first ? second : first;
    expect([rClaims.get(rUser), await rows(loser)]).toEqual([winner, []]);
    expect(await rows(winner)).toMatchObject([{ email: rEmail, user_id: rUser, role: "owner" }]);

    await expect(prov({ tenantId: randomUUID(), email: newEmail() })).rejects.toThrow(/tenant .* does not exist/);
    await expect(prov({ tenantId: "pilot", email: newEmail() })).rejects.toThrow(/tenant id must be a UUID/);
    const tBad = await newTenant(), lBefore = lookups.length;
    await expect(prov({ tenantId: tBad, email: "not an email" })).rejects.toThrow(/not a valid address/);
    expect([lookups.length, await rows(tBad)]).toEqual([lBefore, []]);

    const e1 = newEmail(), orig = randomUUID();
    await addMember(tBad, e1, "owner", orig); users.set(e1, randomUUID());
    await expect(prov({ tenantId: tBad, email: e1 })).rejects.toThrow(/bound to a different Supabase user/);
    users.delete(e1);
    await expect(prov({ tenantId: tBad, email: e1 })).rejects.toThrow(/no Supabase user has this email now/);
    expect(await rows(tBad)).toMatchObject([{ user_id: orig, role: "owner" }]);

    const tDup = await newTenant(), sharedU = randomUUID(), e2 = newEmail();
    await addMember(tDup, newEmail(), "staff", sharedU); users.set(e2, sharedU);
    await expect(prov({ tenantId: tDup, email: e2 })).rejects.toThrow(/already bound to member .* under another email/);

    const tPro = await newTenant(), sEmail = newEmail(), sUser = randomUUID(); users.set(sEmail, sUser);
    const staffId = await addMember(tPro, sEmail, "staff", sUser), ownerId = await addMember(tPro, newEmail(), "owner", randomUUID());
    await expect(prov({ tenantId: tPro, email: sEmail })).rejects.toThrow(/is staff and the tenant has an active owner/);
    await asService(db.servicePool, (tx) => tx.query(
      "UPDATE tenant_members SET user_id=NULL WHERE tenant_id=$1 AND id=$2", [tPro, ownerId]));
    expect(await prov({ tenantId: tPro, email: sEmail })).toMatchObject({
      action: "promoted", memberId: staffId, role: "owner", userId: sUser,
      activeOwnersBefore: 0, before: { memberId: staffId, role: "staff", userId: sUser },
    });
    expect(await prov({ tenantId: tPro, email: sEmail })).toMatchObject({ action: "unchanged" });
  });
});

describe("runProvisionOwner", () => {
  let dir: string;
  beforeAll(async () => { dir = await mkdtemp(join(tmpdir(), "zs-provision-receipts-")); });
  afterAll(async () => { await rm(dir, { recursive: true, force: true }); });
  const tenantId = randomUUID(), email = "owner@example.com";
  const sum = (over: Partial<ProvisionOwnerSummary> = {}): ProvisionOwnerSummary => ({
    tenantId, tenantName: "Pilot", memberId: "11111111-1111-4111-8111-111111111111", email, role: "owner",
    userId: "22222222-2222-4222-8222-222222222222", action: "created", tenantClaim: "set", boundUser: true,
    before: null, activeOwnersBefore: 0, dryRun: false, notes: [], ...over,
  });
  type StubOpt = {
    provision?: (i: ProvisionOwnerInput) => Promise<ProvisionOwnerSummary>;
    readMember?: () => Promise<MemberState | null>; readTenantClaim?: () => Promise<string | null>;
  };
  const stub = (opts: StubOpt = {}) => {
    const calls: string[] = [], logs: string[] = [];
    const deps: ProvisionOwnerRunDeps = {
      input: { tenantId, email }, target: { host: "127.0.0.1", port: "55432", database: "zs_dev" }, clock,
      provision: async (i) => {
        calls.push(i.dryRun ? "dry-run" : "apply");
        return opts.provision ? opts.provision(i) : sum({ dryRun: i.dryRun });
      },
      readMember: async () => {
        calls.push("read");
        return opts.readMember ? opts.readMember() : { memberId: sum().memberId, role: "owner", userId: sum().userId };
      },
      readTenantClaim: async () => { calls.push("claim"); return opts.readTenantClaim ? opts.readTenantClaim() : tenantId; },
      log: (l) => logs.push(l), logError: (l) => logs.push(l),
    };
    return { deps, calls, logs };
  };
  const at = (n: string) => join(dir, n);
  const runApply = (name: string, opts?: StubOpt) => {
    const s = stub(opts), path = at(name);
    return { s, path, run: () => runProvisionOwner({ mode: "apply", receiptPath: path }, s.deps) };
  };

  it("handles dry-run, receipt reservation, success, unchanged, claimed, redacted error, apply readback and verify", async () => {
    const dry = stub(); await runProvisionOwner({ mode: "dry-run" }, dry.deps);
    expect(dry.calls).toEqual(["dry-run"]);
    expect(JSON.parse(dry.logs[0]!)).toMatchObject({ mode: "dry-run", result: "rolled back", plan: { action: "created", dryRun: true } });

    const ex = runApply("existing.json"); await writeFile(ex.path, "earlier receipt\n");
    await expect(ex.run()).rejects.toThrow(/EEXIST/);
    expect([ex.s.calls, await readFile(ex.path, "utf8")]).toEqual([[], "earlier receipt\n"]);
    const miss = stub();
    await expect(runProvisionOwner({ mode: "apply", receiptPath: join(dir, "no-such-dir", "r.json") }, miss.deps))
      .rejects.toThrow(/ENOENT/);
    expect(miss.calls).toEqual([]);

    const url = "postgres://postgres.abcdefghijklmnopqrst:hunter2@aws-0-us-east-1.pooler.supabase.com:5432/postgres";
    const claimOnly = sum({
      action: "claimed", boundUser: false, before: { memberId: sum().memberId, role: "owner", userId: sum().userId },
    });
    const cases: [string, StubOpt, RegExp | null, string[], Record<string, unknown>, string?][] = [
      ["success.json", {}, null, ["dry-run", "apply", "read", "claim"], {
        mode: "apply", result: "committed", committed: true, tenantId, tenantClaimAfter: tenantId, startedAt: NOW, finishedAt: NOW,
      }],
      ["unchanged.json", {
        provision: async (i) => ({ ...sum({ action: "unchanged", boundUser: false }), dryRun: i.dryRun }),
      }, null, ["dry-run", "apply", "read", "claim"], { result: "unchanged", committed: false }],
      ["claimed.json", { provision: async (i) => ({ ...claimOnly, dryRun: i.dryRun }) }, null, ["dry-run", "apply", "read", "claim"],
        { result: "claimed", committed: false, tenantClaimAfter: tenantId }],
      ["redacted.json", { provision: async () => { throw new Error(`connect failed for ${url} password=hunter2`); } }, /hunter2/,
        ["dry-run"], {
          result: "failed", failedPhase: "dry-run", committed: false,
          error: "connect failed for postgres://[redacted] password=[redacted]",
        }, "hunter2|pooler\\.supabase\\.com"],
      ["lost.json", {
        provision: async (i) => {
          if (i.dryRun) return sum({ dryRun: true, memberId: randomUUID() });
          throw new Error("Connection terminated");
        },
      }, /terminated/, ["dry-run", "apply", "claim", "read"], { result: "failed", failedPhase: "apply", committed: true }],
      ["rb.json", {
        provision: async (i) => { if (i.dryRun) return sum({ dryRun: true }); throw new Error("duplicate key"); },
        readMember: async () => null,
      }, /duplicate key/, ["dry-run", "apply", "claim", "read"],
        { result: "failed", failedPhase: "apply", committed: false, after: null }],
      ["claim-missing.json", { readTenantClaim: async () => null }, /tenant claim read back/,
        ["dry-run", "apply", "read", "claim"], { result: "failed", failedPhase: "verify", committed: true, tenantClaimAfter: null }],
      ["verify.json", { readMember: async () => ({ memberId: sum().memberId, role: "staff", userId: null }) }, /does not match/,
        ["dry-run", "apply", "read"], { result: "failed", failedPhase: "verify", committed: true }],
    ];
    for (const [name, opts, errRe, calls, expected, forbid] of cases) {
      const c = runApply(name, opts);
      if (errRe) await expect(c.run(), name).rejects.toThrow(errRe); else await c.run();
      const raw = await readFile(c.path, "utf8");
      if (forbid) expect(raw, name).not.toMatch(new RegExp(forbid));
      expect([c.s.calls, JSON.parse(raw)], name).toEqual([calls, expect.objectContaining(expected)]);
    }
  });
});
