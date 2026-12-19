// db:hosted-plan-grant and db:plan-grant (plans.md PL-24): flag/URL guards and local Postgres runs.
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { asService } from "@zs/db";
import { createTestDatabase, type TestDatabase } from "@zs/db/testing";
import { parseHostedPlanGrantArgs, runHostedPlanGrant } from "../src/hosted-plan-grant.js";
import { parseGrantUntil, parsePlanGrantFlags, planGrant, readGrantFacts, runPlanGrant } from "../src/plan-grant.js";
import { FAKE_REF } from "./fake-gotrue.js";
import { clock } from "./helpers.js";

const SVC_URL = `postgres://postgres.${FAKE_REF}:fake-password@aws-0-us-east-1.pooler.supabase.com:5432/postgres`;
const ENV = { ZS_TARGET_REF: FAKE_REF, SERVICE_DATABASE_URL: SVC_URL };
const tenant = randomUUID(), grantArgs = ["--plan", "pro", "--note", "Retainer, Q1", "--by", "Dana"];
const set = ["--tenant", tenant, ...grantArgs];
const local = { hosted: false, resolve: (p: string) => p }, hosted = { hosted: true, resolve: (p: string) => p };

describe("parseGrantUntil, flags & hosted args", () => {
  it("parses valid dates/instants, set/clear/local/hosted modes, and target URLs", () => {
    expect(parseGrantUntil("2027-01-31").toISOString()).toBe("2027-01-31T23:59:59.999Z");
    expect(parseGrantUntil("2027-01-31T17:00:00Z").toISOString()).toBe("2027-01-31T17:00:00.000Z");
    expect(parseGrantUntil("2027-01-31T17:00:00+02:00").toISOString()).toBe("2027-01-31T15:00:00.000Z");
    expect(parsePlanGrantFlags([...set, "--until", "2027-01-31", "--dry-run"], local)).toEqual({
      tenantId: tenant, mode: { mode: "dry-run" },
      request: { kind: "set", plan: "pro", until: new Date("2027-01-31T23:59:59.999Z"), note: "Retainer, Q1", by: "Dana" },
    });
    expect(parsePlanGrantFlags([...set, "--dry-run"], local).request).toMatchObject({ kind: "set", until: null });
    expect(parsePlanGrantFlags(["--tenant", tenant, "--clear", "--by", " Dana ", "--dry-run"], local).request)
      .toEqual({ kind: "clear", by: "Dana" });
    expect(parsePlanGrantFlags([...set, "--apply", "--backup", "b.dump", "--receipt", "r.json"], hosted).mode)
      .toEqual({ mode: "apply", receiptPath: "r.json", backupPath: "b.dump" });
    expect(parsePlanGrantFlags([...set, "--apply", "--receipt", "r.json"], local).mode)
      .toEqual({ mode: "apply", receiptPath: "r.json" });
    expect(parseHostedPlanGrantArgs([...set, "--dry-run"], ENV))
      .toMatchObject({ tenantId: tenant, mode: { mode: "dry-run" }, target: { projectRef: FAKE_REF, role: "postgres" } });
  });

  it.each([
    "2027-02-30", "2027-13-01", "2027-02-30T17:00:00Z", "2027-04-31T09:00:00+02:00",
    "2027-01-31T25:00:00Z", "31/01/2027", "2027-01-31T17:00:00", "soon", "",
  ])("refuses --until %j", (v) => { expect(() => parseGrantUntil(v)).toThrow(/--until/); });

  it.each([
    [local, ["--plan", "pro", "--note", "n", "--by", "d", "--dry-run"], /--tenant <uuid>/],
    [local, ["--tenant", "not-a-uuid", "--plan", "pro", "--note", "n", "--by", "d", "--dry-run"], /--tenant <uuid>/],
    [local, ["--tenant", tenant, "--plan", "pro", "--note", "n", "--dry-run"], /--by/],
    [local, ["--tenant", tenant, "--plan", "enterprise", "--note", "n", "--by", "d", "--dry-run"], /solo, studio or pro/],
    [local, ["--tenant", tenant, "--note", "n", "--by", "d", "--dry-run"], /solo, studio or pro/],
    [local, ["--tenant", tenant, "--plan", "pro", "--by", "d", "--dry-run"], /--note/],
    [local, ["--tenant", tenant, "--plan", "pro", "--note", " ", "--by", "d", "--dry-run"], /--note/],
    [local, ["--tenant", tenant, "--plan", "pro", "--note", "x".repeat(201), "--by", "d", "--dry-run"], /--note/],
    [local, ["--tenant", tenant, "--plan", "pro", "--note", "n", "--by", "d".repeat(81), "--dry-run"], /at most 80/],
    [local, [...set, "--until", "someday", "--dry-run"], /--until/],
    [local, [...set], /exactly one of --dry-run or --apply/],
    [local, [...set, "--dry-run", "--apply", "--receipt", "r.json"], /exactly one of --dry-run or --apply/],
    [local, [...set, "--dry-run", "--receipt", "r.json"], /go with --apply only/],
    [local, [...set, "--apply"], /--apply needs --receipt/],
    [local, ["--tenant", tenant, "--clear", "--plan", "pro", "--by", "d", "--dry-run"], /--clear goes with/],
    [local, ["--tenant", tenant, "--clear", "--note", "n", "--by", "d", "--dry-run"], /--clear goes with/],
    [local, ["--tenant", tenant, "--clear", "--dry-run"], /--by/],
    [hosted, [...set, "--apply", "--receipt", "r.json"], /--backup <file> and --receipt <file>/],
    [hosted, [...set, "--apply", "--backup", "b.dump"], /--backup <file> and --receipt <file>/],
    [local, [...set, "--apply", "--backup", "b.dump", "--receipt", "r.json"], /hosted script only/],
  ] as const)("refuses invalid flags %#", (opts, argv, re) => { expect(() => parsePlanGrantFlags(argv, opts)).toThrow(re); });

  it.each([
    [{ ...ENV, SERVICE_DATABASE_URL: "postgres://postgres@127.0.0.1:55432/zs_dev" }, /Supabase pooler host/],
    [{ ...ENV, SERVICE_DATABASE_URL: SVC_URL.replace(FAKE_REF, "zyxwvutsrqponmlkjihg") }, /postgres on project/],
    [{ ...ENV, SERVICE_DATABASE_URL: `${SVC_URL}?sslmode=disable` }, /query parameters/],
    [{ ...ENV, ZS_TARGET_REF: "" }, /ZS_TARGET_REF/],
    [{}, /ZS_TARGET_REF|SERVICE_DATABASE_URL/],
  ] as const)("refuses bad hosted target %#", (env, re) => {
    expect(() => parseHostedPlanGrantArgs([...set, "--dry-run"], env)).toThrow(re);
  });
});

describe("planGrant and runPlanGrant on local Postgres", () => {
  let db: TestDatabase, dir: string;
  const bak = join(tmpdir(), "zs-fake-backup.dump");
  beforeAll(async () => { db = await createTestDatabase(); dir = await mkdtemp(join(tmpdir(), "zs-plan-grant-")); });
  afterAll(async () => { await db?.close(); await rm(dir, { recursive: true, force: true }); });

  const newTenant = async () => {
    const id = randomUUID();
    await asService(db.servicePool, (tx) => tx.query("INSERT INTO tenants (tenant_id,name) VALUES ($1,'Retainer Client')", [id]));
    return id;
  };
  const row = (id: string) => asService(db.servicePool, async (tx) =>
    (await tx.query<Record<string, unknown>>("SELECT * FROM tenant_plans WHERE tenant_id=$1", [id])).rows[0]);
  const rJson = async (p: string) => JSON.parse(await readFile(p, "utf8"));
  const deps = () => ({ service: db.servicePool, clock });
  const rPath = (n: string) => join(dir, n);
  const setup = (tId: string, argv: string[], backupFails = false) => {
    const calls: string[] = [], logs: string[] = [];
    const cfg = parseHostedPlanGrantArgs(["--tenant", tId, ...argv], ENV);
    const run = () => runHostedPlanGrant(cfg, {
      service: db.servicePool, clock, log: (l) => logs.push(l), logError: (l) => logs.push(l),
      checkBackup: async (p) => {
        calls.push(`backup ${p}`);
        if (backupFails) throw new Error("Refusing to apply: backup was taken from project zyxwvutsrqponmlkjihg");
        return { sha256: "0".repeat(64), manifest: { projectRef: FAKE_REF } };
      },
    });
    return { calls, logs, run };
  };
  const apply = (id: string, argv: string[], file: string, fail = false) =>
    setup(id, [...argv, "--apply", "--backup", bak, "--receipt", rPath(file)], fail);

  it("handles dry-run, apply, replace, clear, idempotent repeat clear, and secret hygiene", async () => {
    const id = await newTenant(), dry = setup(id, [...grantArgs, "--until", "2027-01-31", "--dry-run"]);
    expect(await dry.run()).toMatchObject({
      action: "granted", dryRun: true, tenantName: "Retainer Client", by: "Dana", before: null,
      after: { plan: "pro", until: "2027-01-31T23:59:59.999Z", note: "Retainer, Q1", grantedBy: "Dana" },
    });
    expect(JSON.parse(dry.logs[0]!)).toMatchObject({ mode: "dry-run", result: "rolled back", target: { projectRef: FAKE_REF } });
    expect([await row(id), dry.calls]).toEqual([undefined, []]);

    const s1 = apply(id, grantArgs, "r1.json");
    expect(await s1.run()).toMatchObject({ action: "granted", dryRun: false, before: null });
    expect(s1.calls).toEqual([`backup ${bak}`]);
    expect(await row(id)).toMatchObject({
      status: "none", plan: null, granted_plan: "pro", granted_until: null, grant_note: "Retainer, Q1", granted_by: "Dana",
    });
    const txt1 = await readFile(rPath("r1.json"), "utf8");
    expect(JSON.parse(txt1)).toMatchObject({
      result: "committed", committed: true, by: "Dana", tenantId: id,
      after: { plan: "pro", until: null, note: "Retainer, Q1", grantedBy: "Dana" },
      backup: { file: bak, sha256: "0".repeat(64) }, target: { projectRef: FAKE_REF },
    });
    expect(txt1 + s1.logs.join("\n")).not.toContain("fake-password");

    expect(await setup(id, ["--clear", "--by", "Dana", "--dry-run"]).run()).toMatchObject({ action: "cleared", dryRun: true, after: null });
    expect(await row(id)).toMatchObject({ granted_plan: "pro" });

    const repArgs = ["--plan", "studio", "--until", "2027-06-30T12:00:00Z", "--note", "Downgraded", "--by", "Sam"];
    expect(await apply(id, repArgs, "r2.json").run()).toMatchObject({
      action: "replaced", before: { plan: "pro", grantedBy: "Dana" },
      after: { plan: "studio", until: "2027-06-30T12:00:00.000Z", grantedBy: "Sam" },
    });
    expect(await row(id)).toMatchObject({ granted_plan: "studio", grant_note: "Downgraded", granted_by: "Sam" });

    expect(await apply(id, ["--clear", "--by", "Sam"], "r3.json").run())
      .toMatchObject({ action: "cleared", before: { plan: "studio" }, after: null });
    expect(await row(id)).toMatchObject({
      granted_plan: null, granted_until: null, grant_note: null, granted_at: null, granted_by: null,
    });
    expect(await rJson(rPath("r3.json"))).toMatchObject({ result: "committed", committed: true, after: null });
    expect(await apply(id, ["--clear", "--by", "Sam"], "r4.json").run())
      .toMatchObject({ action: "unchanged", before: null, after: null });
    expect(await rJson(rPath("r4.json"))).toMatchObject({ result: "unchanged", committed: false });
  });

  it("preserves Stripe columns, refuses bad requests, and records receipt/backup/verify failures", async () => {
    const id = await newTenant();
    await asService(db.servicePool, (tx) => tx.query(
      `INSERT INTO tenant_plans (tenant_id, plan, plan_interval, status, stripe_customer_id, stripe_subscription_id,
         trial_end, read_only_after, payment_failed_at, created_at, updated_at)
       VALUES ($1,'solo','month','past_due','cus_plan_grant_1','sub_plan_grant_1',
         '2026-12-01T00:00:00Z','2026-11-01T00:00:00Z','2026-10-20T00:00:00Z',now(),now())`, [id]));
    const strip = (r: Record<string, unknown>) => {
      const { granted_plan, granted_until, grant_note, granted_at, granted_by, updated_at, ...rest } = r;
      return rest;
    };
    const before = strip((await row(id))!);
    await apply(id, grantArgs, "provider.json").run();
    expect(await row(id)).toMatchObject({ granted_plan: "pro", status: "past_due", plan: "solo" });
    expect(strip((await row(id))!)).toEqual(before);

    const unknown = randomUUID(), clean = await newTenant();
    const setReq = (plan: string, until: Date | null = null) => ({ kind: "set" as const, plan: plan as never, until, note: "n", by: "d" });
    await expect(planGrant(deps(), { tenantId: unknown, dryRun: false, request: setReq("pro") })).rejects.toThrow(/does not exist/);
    await expect(planGrant(deps(), { tenantId: unknown, dryRun: false, request: { kind: "clear", by: "d" } }))
      .rejects.toThrow(/does not exist/);
    await expect(planGrant(deps(), { tenantId: clean, dryRun: false, request: setReq("pro", new Date("2026-10-19T08:00:00.000Z")) }))
      .rejects.toThrow(/in the future/);
    await expect(planGrant(deps(), { tenantId: clean, dryRun: false, request: setReq("enterprise") }))
      .rejects.toThrow(/solo, studio or pro/);
    expect([await row(clean), await readGrantFacts(db.servicePool, clean)]).toEqual([undefined, null]);

    const taken = rPath("taken.json"); await writeFile(taken, "earlier\n");
    const sTaken = apply(clean, grantArgs, "taken.json");
    await expect(sTaken.run()).rejects.toThrow(/EEXIST/);
    expect([sTaken.calls, await row(clean), await readFile(taken, "utf8")]).toEqual([[], undefined, "earlier\n"]);

    await expect(apply(clean, grantArgs, "bad-backup.json", true).run()).rejects.toThrow(/taken from project/);
    expect([await row(clean), await rJson(rPath("bad-backup.json"))])
      .toEqual([undefined, expect.objectContaining({ result: "failed", failedPhase: "backup-check", committed: false })]);

    const verify = rPath("verify.json");
    await expect(runPlanGrant({ mode: "apply", receiptPath: verify }, {
      input: { tenantId: clean, request: setReq("solo") }, target: { projectRef: FAKE_REF },
      grant: (inp) => planGrant(deps(), inp), readGrant: async () => null, clock, log: () => undefined, logError: () => undefined,
    })).rejects.toThrow(/read back does not match/);
    expect(await rJson(verify)).toMatchObject({ result: "failed", failedPhase: "verify", committed: true });
    expect(await row(clean)).toMatchObject({ granted_plan: "solo" });
  });
});
