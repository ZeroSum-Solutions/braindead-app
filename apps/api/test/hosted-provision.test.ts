import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { asService } from "@zs/db";
import { redactSecrets } from "../src/hosted.js";
import { parseHostedProvisionArgs, runHostedProvisionOwner, type HostedProvisionConfig } from "../src/hosted-provision.js";
import { assertServiceKey, createSupabaseAuthAdmin } from "../src/supabase-auth-admin.js";
import { FAKE_REF, FAKE_SERVICE_KEY, fakeGoTrue } from "./fake-gotrue.js";
import { clock } from "./helpers.js";
import { makeTempDir, useDb } from "./helpers-t09.js";

const SERVICE_URL = `postgres://postgres.${FAKE_REF}:fake-password@aws-0-us-east-1.pooler.supabase.com:5432/postgres`;
const ENV = { ZS_TARGET_REF: FAKE_REF, SERVICE_DATABASE_URL: SERVICE_URL, SUPABASE_SERVICE_ROLE_KEY: FAKE_SERVICE_KEY };
const jwtWith = (c: Record<string, unknown>) =>
  ["eyJhbGciOiJIUzI1NiJ9", Buffer.from(JSON.stringify(c)).toString("base64url"), "c2lnbmF0dXJl"].join(".");
const mkAdmin = (g: ReturnType<typeof fakeGoTrue>, extra = {}) =>
  createSupabaseAuthAdmin({ projectRef: FAKE_REF, serviceKey: FAKE_SERVICE_KEY, fetch: g.fetch, ...extra });
describe("assertServiceKey, redactSecrets, Auth admin, and CLI parsing", () => {
  it("validates service keys, redacts secrets, handles Auth admin paging/claims/errors, and parses args", async () => {
    const jwt = jwtWith({ role: "service_role", ref: FAKE_REF });
    expect([assertServiceKey(jwt, FAKE_REF), assertServiceKey(FAKE_SERVICE_KEY, FAKE_REF),
      redactSecrets(`key ${jwt} and ${FAKE_SERVICE_KEY} at ${SERVICE_URL}`)]).toEqual([
      jwt, FAKE_SERVICE_KEY, "key [redacted-jwt] and sb_secret_[redacted] at postgres://[redacted]"]);
    for (const [key, re] of [[undefined, /is required/],
      [jwtWith({ role: "service_role", ref: "zyxwvutsrqponmlkjihg" }), /not the service_role key of project/],
      [jwtWith({ role: "anon", ref: FAKE_REF }), /not the service_role key of project/],
      ["sb_publishable_abcdefghijklmnopqrstuvwxyz", /not a Supabase service_role JWT/],
      ["hunter2-not-a-key", /not a Supabase service_role JWT/]] as const) {
      let msg = ""; try { assertServiceKey(key, FAKE_REF); } catch (e) { msg = (e as Error).message; }
      expect(msg).toMatch(re); if (key) expect(msg).not.toContain(key);
    }
    const g = fakeGoTrue();
    for (const e of ["aowner@example.com", "owner@example.com.test", "x-owner@example.com"]) g.addUser(e);
    const id = g.addUser("owner@example.com", { tenant_id: "t-1" }); g.addUser("gone-owner@example.com");
    const a1 = mkAdmin(g, { perPage: 2 });
    expect([await a1.findUser("  Owner@Example.com "), await a1.findUser("nobody@example.com"),
      g.requests.filter((r) => r.method === "GET" && r.url.includes("filter=owner%40example.com"))
        .map((r) => new URL(r.url).searchParams.get("page"))]).toEqual([{ id, tenantId: "t-1" }, null, ["1", "2", "3"]]);
    for (const r of g.requests) {
      expect(new URL(r.url).origin).toBe(`https://${FAKE_REF}.supabase.co`);
      expect(r.headers).toMatchObject({ apikey: FAKE_SERVICE_KEY, authorization: `Bearer ${FAKE_SERVICE_KEY}` });
    }
    const g2 = fakeGoTrue(); g2.addUser("twin@example.com"); g2.addUser("twin@example.com");
    const [odd, a2] = [g2.addUser("odd@example.com", { tenant_id: 42 }), mkAdmin(g2)];
    await expect(a2.findUser("twin@example.com")).rejects.toThrow(/more than one user has this email/);
    await expect(a2.findUser("odd@example.com")).rejects.toThrow(/tenant_id is not a string/);
    await expect(a2.readTenantClaim(odd)).rejects.toThrow(/tenant_id is not a string/);
    await expect(mkAdmin(g2, { perPage: 1, maxPages: 2 }).findUser("example.com")).rejects.toThrow(/more than 2 pages/);
    const cid = g2.addUser("claim@example.com"); expect(await a2.readTenantClaim(cid)).toBeNull();
    await a2.setTenantClaim(cid, "tenant-a");
    expect(g2.requests.at(-1)).toMatchObject({ method: "PUT", body: { app_metadata: { tenant_id: "tenant-a" } } });
    expect([g2.users.get(cid)!.app_metadata, await a2.readTenantClaim(cid), await a2.readTenantClaim(randomUUID())])
      .toEqual([{ provider: "email", providers: ["email"], tenant_id: "tenant-a" }, "tenant-a", null]);
    const created = await a2.createUser({ email: "temp@example.com", password: "p".repeat(40), appMetadata: { tenant_id: "tenant-b" } });
    expect([g2.requests.at(-1)!.body, await a2.readTenantClaim(created)]).toMatchObject([
      { email: "temp@example.com", email_confirm: true, app_metadata: { tenant_id: "tenant-b" } }, "tenant-b"]);
    await a2.deleteUser(created); expect(g2.users.has(created)).toBe(false);
    await expect(a2.deleteUser(created)).rejects.toThrow(/delete user failed: HTTP 404 \(user_not_found\)/);
    const g3 = fakeGoTrue(); const fid = g3.addUser("fail@example.com"); g3.failAll(500); const a3 = mkAdmin(g3);
    for (const fn of [() => a3.findUser("fail@example.com"), () => a3.setTenantClaim(fid, "t"), () => a3.readTenantClaim(fid)]) {
      const err = await fn().then(() => null, (t: Error) => t);
      expect([/failed: HTTP 500 \(unexpected_failure\)$/.test(err?.message ?? ""), err?.message.includes(FAKE_SERVICE_KEY)])
        .toEqual([true, false]);
    }
    await expect(mkAdmin(g3, { fetch: (async () => { throw new Error(`socket closed ${FAKE_SERVICE_KEY}`); }) as typeof fetch })
      .findUser("fail@example.com")).rejects.toThrow(/^Supabase Auth admin find user failed: no answer from Supabase Auth$/);
    const [tenant, base] = [randomUUID(), ["--tenant", "", "--email", "owner@example.com"]]; base[1] = tenant;
    expect([parseHostedProvisionArgs([...base, "--dry-run"], ENV),
      parseHostedProvisionArgs([...base, "--apply", "--backup", "/tmp/b.dump", "--receipt", "/tmp/r.json"], ENV).mode]).toMatchObject([
      { tenantId: tenant, email: "owner@example.com", mode: { mode: "dry-run" },
        target: { projectRef: FAKE_REF, role: "postgres" }, serviceKey: FAKE_SERVICE_KEY },
      { mode: "apply", backupPath: "/tmp/b.dump", receiptPath: "/tmp/r.json" }]);
    for (const [argv, re] of [[[...base], /exactly one of --dry-run or --apply/],
      [[...base, "--dry-run", "--apply"], /exactly one of --dry-run or --apply/],
      [[...base, "--apply", "--receipt", "/tmp/r.json"], /--apply needs --backup <file> and --receipt <file>/],
      [[...base, "--apply", "--backup", "/tmp/b.dump"], /--apply needs --backup <file> and --receipt <file>/],
      [[...base, "--dry-run", "--receipt", "/tmp/r.json"], /go with --apply only/],
      [["--email", "owner@example.com", "--dry-run"], /Pass --tenant/]] as const)
      expect(() => parseHostedProvisionArgs([...argv], ENV)).toThrow(re);
    for (const [env, re] of [[{ SERVICE_DATABASE_URL: "postgres://postgres@127.0.0.1:55432/zs_dev" }, /Supabase pooler host/],
      [{ SERVICE_DATABASE_URL: SERVICE_URL.replace(FAKE_REF, "zyxwvutsrqponmlkjihg") }, /must log in as postgres on project/],
      [{ SERVICE_DATABASE_URL: `${SERVICE_URL}?sslmode=disable` }, /query parameters/], [{ ZS_TARGET_REF: "" }, /ZS_TARGET_REF/],
      [{ SUPABASE_SERVICE_ROLE_KEY: jwtWith({ role: "service_role", ref: "zyxwvutsrqponmlkjihg" }) },
        /not the service_role key of project/]] as const)
      expect(() => parseHostedProvisionArgs([...base, "--dry-run"], { ...ENV, ...env })).toThrow(re);
  });
});
describe("runHostedProvisionOwner", () => {
  const sdb = useDb(false); let tmp: Awaited<ReturnType<typeof makeTempDir>>;
  const backupPath = join(tmpdir(), "zs-fake-backup.dump");
  beforeAll(async () => { tmp = await makeTempDir("zs-hosted-provision-"); });
  afterAll(async () => { await tmp?.close(); });
  const newTenant = async () => { const id = randomUUID();
    await asService(sdb.db.servicePool, (tx) => tx.query("INSERT INTO tenants (tenant_id,name) VALUES ($1,'Pilot Tenant')", [id]));
    return id; };
  const members = (tid: string) => asService(sdb.db.servicePool, async (tx) =>
    (await tx.query("SELECT email, user_id, role::text AS role FROM tenant_members WHERE tenant_id=$1", [tid])).rows);
  const rc = (n: string) => join(tmp.dir, n);
  const setup = (tid: string, mode: HostedProvisionConfig["mode"], backupFails = false) => {
    const [gotrue, calls, logs] = [fakeGoTrue(), [] as string[], [] as string[]];
    const cfg = parseHostedProvisionArgs(["--tenant", tid, "--email", "Owner@Example.com",
      ...(mode.mode === "dry-run" ? ["--dry-run"] : ["--apply", "--backup", mode.backupPath, "--receipt", mode.receiptPath])], ENV);
    const run = () => runHostedProvisionOwner(cfg, { service: sdb.db.servicePool, clock, generateId: randomUUID,
      auth: createSupabaseAuthAdmin({ projectRef: FAKE_REF, serviceKey: cfg.serviceKey, fetch: gotrue.fetch }),
      checkBackup: async (p) => { calls.push(`backup ${p}`);
        if (backupFails) throw new Error("Refusing to apply: taken from project zyxwvutsrqponmlkjihg, not ZS_TARGET_REF");
        return { sha256: "0".repeat(64), manifest: { projectRef: FAKE_REF } }; },
      log: (l) => logs.push(l), logError: (l) => logs.push(l) });
    return { gotrue, calls, logs, run };
  };
  it("covers dry-run, apply/idempotency, pending-to-bound, EEXIST, backup failure, and conflicting claim (c104ff0)", async () => {
    const t1 = await newTenant(); const dry = setup(t1, { mode: "dry-run" }); const u1 = dry.gotrue.addUser("owner@example.com");
    expect([await dry.run(), JSON.parse(dry.logs[0]!), await members(t1), dry.gotrue.claimOf(u1),
      dry.gotrue.requests.every((r) => r.method === "GET"), dry.calls]).toMatchObject([
      { action: "created", userId: u1, tenantClaim: "would-set", dryRun: true, email: "owner@example.com" },
      { mode: "dry-run", result: "rolled back", target: { projectRef: FAKE_REF, role: "postgres" } }, [], undefined, true, []]);
    const app = setup(t1, { mode: "apply", receiptPath: rc("applied.json"), backupPath });
    const ua = app.gotrue.addUser("owner@example.com");
    expect(await app.run()).toMatchObject({ action: "created", userId: ua, tenantClaim: "set", role: "owner" });
    const text = await readFile(rc("applied.json"), "utf8");
    expect([app.calls, await members(t1), app.gotrue.claimOf(ua), JSON.parse(text)]).toMatchObject([
      [`backup ${backupPath}`], [{ email: "owner@example.com", user_id: ua, role: "owner" }], t1,
      { result: "committed", committed: true, tenantClaimAfter: t1, after: { userId: ua, role: "owner" },
        backup: { file: backupPath, sha256: "0".repeat(64) }, target: { projectRef: FAKE_REF } }]);
    for (const s of [FAKE_SERVICE_KEY, "fake-password"]) { expect(text).not.toContain(s); expect(app.logs.join("\n")).not.toContain(s); }
    const again = setup(t1, { mode: "apply", receiptPath: rc("again.json"), backupPath });
    again.gotrue.users.set(ua, app.gotrue.users.get(ua)!);
    expect([await again.run(), JSON.parse(await readFile(rc("again.json"), "utf8"))])
      .toMatchObject([{ action: "unchanged", tenantClaim: "present" }, { result: "unchanged", committed: false }]);
    const t2 = await newTenant(); const p = setup(t2, { mode: "apply", receiptPath: rc("pending.json"), backupPath });
    expect([await p.run(), await members(t2)])
      .toMatchObject([{ action: "created", userId: null, tenantClaim: "no-user" },
        [{ email: "owner@example.com", user_id: null, role: "owner" }]]);
    const bind = setup(t2, { mode: "apply", receiptPath: rc("bind.json"), backupPath });
    const ub = bind.gotrue.addUser("owner@example.com");
    expect([await bind.run(), bind.gotrue.claimOf(ub)]).toMatchObject([{ action: "bound", userId: ub, tenantClaim: "set" }, t2]);
    const [t3, taken] = [await newTenant(), rc("taken.json")]; await writeFile(taken, "earlier\n");
    const e1 = setup(t3, { mode: "apply", receiptPath: taken, backupPath }); e1.gotrue.addUser("owner@example.com");
    await expect(e1.run()).rejects.toThrow(/EEXIST/);
    expect([e1.gotrue.requests, e1.calls, await members(t3), await readFile(taken, "utf8")]).toEqual([[], [], [], "earlier\n"]);
    const [t4, badP] = [await newTenant(), rc("bad.json")];
    const e2 = setup(t4, { mode: "apply", receiptPath: badP, backupPath }, true); const u2 = e2.gotrue.addUser("owner@example.com");
    await expect(e2.run()).rejects.toThrow(/taken from project/);
    expect([await members(t4), e2.gotrue.claimOf(u2), JSON.parse(await readFile(badP, "utf8"))])
      .toMatchObject([[], undefined, { result: "failed", failedPhase: "backup-check", committed: false }]);
    const [t5, other, cPath] = [await newTenant(), randomUUID(), rc("conflict.json")];
    const e3 = setup(t5, { mode: "apply", receiptPath: cPath, backupPath });
    const u3 = e3.gotrue.addUser("owner@example.com", { tenant_id: other });
    await expect(e3.run()).rejects.toThrow(/tenant claim already names another tenant/);
    expect([await members(t5), e3.gotrue.claimOf(u3), e3.gotrue.requests.some((r) => r.method === "PUT"),
      JSON.parse(await readFile(cPath, "utf8"))]).toMatchObject([[], other, false,
      { result: "failed", failedPhase: "dry-run", committed: false }]);
  });
});
