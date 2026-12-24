// db:hosted-tester-codes and db:tester-codes (plans.md PL-29): flag guards and local Postgres runs.
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { testerCodeSchema } from "@zs/contracts";
import { eraseExpiredTesterEmails, testerCodeHash } from "@zs/core";
import { asService } from "@zs/db";
import { createTestDatabase, type TestDatabase } from "@zs/db/testing";
import { parseBillingEnv } from "../src/billing/config.js";
import { startBillingRunner } from "../src/billing/start.js";
import { parseHostedTesterCodesArgs, parseTesterCodesFlags, parseTesterEmails, runHostedTesterCodes } from "../src/tester-codes.js";
import { FAKE_REF } from "./fake-gotrue.js";
import { NOW } from "./helpers.js";

const ENV = {
  ZS_TARGET_REF: FAKE_REF, SERVICE_DATABASE_URL: `postgres://postgres.${FAKE_REF}:fake-password@aws-0-us-east-1.pooler.supabase.com:5432/postgres`,
};
const START = new Date(NOW), DAY = 86_400_000, digest = "a".repeat(64), day = (n: number) => new Date(START.getTime() + n * DAY).toISOString();
const batchArgs = (over: Record<string, string> = {}) => ["--issue", ...Object.entries({
  batch: "friends-1", emails: "/tmp/people.txt", expires: day(30), "approved-by": "Dana", by: "Sam", ...over,
}).flatMap(([k, v]) => [`--${k}`, v])];

describe("flags and the file of addresses", () => {
  const local = { hosted: false, resolve }, hosted = { hosted: true, resolve }, apply = ["--apply", "--approve", digest, "--codes", "/tmp/c.csv"];
  it("parses the three commands", () => {
    expect(parseTesterCodesFlags([...batchArgs({ by: " Sam " }), "--dry-run"], local)).toEqual({
      mode: { mode: "dry-run" },
      request: { kind: "issue", batch: "friends-1", expiresAt: new Date(day(30)), emailsPath: "/tmp/people.txt", approvedBy: "Dana", by: "Sam" },
    });
    expect(parseTesterCodesFlags([...batchArgs(), ...apply, "--receipt", "/tmp/r.json", "--backup", "/tmp/b.dump"], hosted).mode).toEqual({
      mode: "apply", receiptPath: "/tmp/r.json", backupPath: "/tmp/b.dump", issue: { digest, codesPath: "/tmp/c.csv" },
    });
    const id = randomUUID();
    expect(parseTesterCodesFlags(["--revoke", "--id", id, "--by", "Sam", "--dry-run"], local).request).toEqual({ kind: "revoke", which: { ids: [id] }, by: "Sam" });
    expect(parseTesterCodesFlags(["--list", "--batch", "friends-1"], local).request).toEqual({ kind: "list", batch: "friends-1" });
    expect(parseHostedTesterCodesArgs(["--list"], ENV)).toMatchObject({ request: { kind: "list" }, target: { projectRef: FAKE_REF, role: "postgres" } });
    expect(() => parseHostedTesterCodesArgs(["--list"], { ...ENV, SERVICE_DATABASE_URL: "postgres://postgres@127.0.0.1:55432/zs_dev" })).toThrow(/pooler host/);
  });
  it("refuses a file in this public repository, in another checkout of it and behind a link", async () => {
    const dir = await mkdtemp(join(tmpdir(), "zs-tester-paths-"));
    try {
      await symlink(resolve(import.meta.dirname, ".."), join(dir, "link"));
      await mkdir(join(dir, "worktree/notes"), { recursive: true }); await writeFile(join(dir, "worktree/.git"), "gitdir: elsewhere\n");
      await symlink(resolve(import.meta.dirname, "../package.json"), join(dir, "file-link"));
      const root = resolve(import.meta.dirname, "../../..");
      for (const path of [join(root, "people.txt"), join(root, "..people.txt"), join(root, "new/folder/people.txt"), join(dir, "link/people.txt"),
        join(dir, "file-link"), join(dir, "worktree/people.txt"), join(dir, "worktree/notes/people.txt")])
        expect(() => parseTesterCodesFlags([...batchArgs({ emails: path }), "--dry-run"], local), path).toThrow(/--emails must be a file outside every git repository/);
      for (const path of [join(dir, "people.txt"), join(dir, "new/people.txt")])
        expect(parseTesterCodesFlags([...batchArgs({ emails: path }), "--dry-run"], local).request).toMatchObject({ emailsPath: path });
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it("refuses what it cannot run safely", () => {
    const inRepo = resolve(import.meta.dirname, "../people.txt");
    for (const [opts, argv, re] of [
      [local, ["--dry-run"], /exactly one of --issue, --revoke or --list/], [local, ["--issue", "--list"], /exactly one of --issue/],
      [local, ["--list", "--by", "Sam"], /--by does not go with --list/], [local, ["--revoke", "--emails", "/tmp/a"], /--emails does not go with --revoke/],
      [local, [...batchArgs({ batch: "Friends 1" }), "--dry-run"], /--batch is/], [local, [...batchArgs({ emails: inRepo }), "--dry-run"], /outside every git/],
      [local, [...batchArgs({ expires: "soon" }), "--dry-run"], /--expires must be a date/], [local, [...batchArgs({ by: " " }), "--dry-run"], /--by <name>/],
      [local, [...batchArgs({ "approved-by": "d".repeat(81) }), "--dry-run"], /--approved-by <name>/],
      [local, batchArgs(), /exactly one of --dry-run or --apply/], [local, [...batchArgs(), "--dry-run", "--approve", digest], /--approve goes with --apply/],
      [local, [...batchArgs(), "--apply", "--receipt", "/tmp/r", "--codes", "/tmp/c"], /--approve <digest>/],
      [local, [...batchArgs(), "--apply", "--receipt", "/tmp/r", "--approve", digest], /--codes <file>/],
      [local, [...batchArgs(), "--apply", "--receipt", "/tmp/r", "--approve", digest, "--codes", inRepo], /outside every git/],
      [local, [...batchArgs(), ...apply], /--apply needs --receipt/], [hosted, [...batchArgs(), ...apply, "--receipt", "/tmp/r"], /--backup <file>/],
      [local, [...batchArgs(), ...apply, "--receipt", "/tmp/r", "--backup", "/tmp/b"], /hosted script only/],
      [local, ["--revoke", "--by", "Sam", "--dry-run"], /--batch <name> or one or more --id/],
      [local, ["--revoke", "--batch", "b", "--id", randomUUID(), "--by", "Sam", "--dry-run"], /--batch <name> or one or more --id/],
      [local, ["--revoke", "--id", "7", "--by", "Sam", "--dry-run"], /row id/],
    ] as const) expect(() => parseTesterCodesFlags(argv, opts), argv.join(" ")).toThrow(re);
  });
  it("reads one address on a line and names a bad line without its text", () => {
    expect(parseTesterEmails("# friends\n B@Example.test\r\n\na@example.test\n")).toEqual(["a@example.test", "b@example.test"]);
    for (const [text, re] of [["", /empty/], ["a@example.test\nsecret person", /line 2 .* is not an email/], ["a@example.test\nA@example.test", /line 2 .* repeats/]] as const) {
      expect(() => parseTesterEmails(text)).toThrow(re); expect(() => parseTesterEmails(text)).not.toThrow(/secret|example/);
    }
  });
});

describe("a batch on local Postgres", () => {
  let db: TestDatabase, dir: string, now: Date, n = 0;
  const clock = { now: () => now }, at = (name: string) => join(dir, name), bak = "/tmp/zs-fake-backup.dump";
  beforeAll(async () => { db = await createTestDatabase(); dir = await mkdtemp(join(tmpdir(), "zs-tester-codes-")); });
  beforeEach(() => { now = START; });
  afterAll(async () => { await db?.close(); await rm(dir, { recursive: true, force: true }); });
  const rows = (batch: string) => asService(db.servicePool, async (tx) =>
    (await tx.query<Record<string, unknown>>("SELECT * FROM tester_codes WHERE batch=$1 ORDER BY bound_email, id", [batch])).rows);
  const run = async (argv: readonly string[], checkBackup: () => Promise<object> = async () => ({ sha256: "0" }), service: Pool = db.servicePool, env = ENV) => {
    const logs: string[] = [], log = (l: string) => { logs[logs.length] = l; };
    const result = await runHostedTesterCodes(parseHostedTesterCodesArgs(argv, env), { service, clock, checkBackup, log, logError: log });
    return { result, out: logs.join("\n") };
  };
  /** The service pool with something done to each connection it hands out. */
  const connecting = (then: (client: PoolClient) => Promise<void> | void): Pool => new Proxy(db.servicePool, {
    get: (pool, key) => (key !== "connect" ? Reflect.get(pool, key) as unknown
      : async () => { const client = await pool.connect(); await then(client); return client; }),
  });
  /** A new batch of `emails`, dry run first; the digest is what the owner would approve. */
  const batch = async (name: string, emails: readonly string[], expires = day(30)) => {
    const file = at(`people-${n += 1}.txt`); await writeFile(file, emails.join("\n"));
    const args = batchArgs({ batch: name, emails: file, expires }), dry = await run([...args, "--dry-run"]);
    const applied = (over: { approve?: string; codes?: string; args?: string[]; service?: Pool; env?: typeof ENV } = {}, checkBackup?: () => Promise<object>) =>
      run([...(over.args ?? args), "--apply", "--approve", over.approve ?? dry.result!.digest!, "--codes", over.codes ?? at(`codes-${name}.csv`),
        "--backup", bak, "--receipt", at(`receipt-${n += 1}.json`)], checkBackup, over.service, over.env);
    const receipt = async () => JSON.parse(await readFile(at(`receipt-${n}.json`), "utf8")) as Record<string, unknown>;
    return { args, dry, applied, receipt, codes: () => readFile(at(`codes-${name}.csv`), "utf8") };
  };

  it("shows the batch, its digest and its cost, then writes the approved one and hands the codes to a private file", async () => {
    const b = await batch("friends-1", ["Bo@Example.test", "ana@example.test"]);
    expect(b.dry.result).toEqual({
      action: "issued", by: "Sam", batch: "friends-1", expiresAt: day(30), approvedBy: "Dana", codes: 2, mostModelCostUsd: 28,
      digest: expect.stringMatching(/^[0-9a-f]{64}$/), expiredEmailsErased: 0, dryRun: true,
    });
    expect(b.dry.out).toContain("ana@example.test"); expect(b.dry.out).toContain('"result": "rolled back"');
    expect(await rows("friends-1")).toEqual([]);

    const { result, out } = await b.applied(), text = await b.codes(), stored = await rows("friends-1");
    const lines = text.trim().split("\n").map((l) => l.split(","));
    expect(lines[0]).toEqual(["email", "code", "expires_at", "id"]);
    expect(lines.slice(1).map((l) => l[0])).toEqual(["ana@example.test", "bo@example.test"]);
    expect(stored).toHaveLength(2);
    for (const [i, row] of stored.entries()) {
      const [email, code, expires, id] = lines[i + 1]!;
      expect(code).toMatch(/^([A-Z2-9]{4}-){3}[A-Z2-9]{4}$/);
      expect(row).toMatchObject({ id, bound_email: email, code_hash: testerCodeHash(testerCodeSchema.parse(code)), batch: "friends-1",
        expires_at: new Date(expires!), approved_by: "Dana", created_by: "Sam", created_at: START });
    }
    expect((await stat(at("codes-friends-1.csv"))).mode & 0o777).toBe(0o600);
    const receipt = await b.receipt(), seen = JSON.stringify(receipt) + out;
    expect(receipt).toMatchObject({ result: "committed", committed: true, by: "Sam", target: { projectRef: FAKE_REF }, backup: { file: bak },
      applied: { ids: result!.ids, codes: 2, digest: b.dry.result!.digest } });
    for (const secret of ["example.test", "Example", ...lines.slice(1).map((l) => l[1]!), ...stored.map((r) => r.code_hash as string)])
      expect(seen).not.toContain(secret);

    // The same approval makes no second batch, and its first codes stay.
    await expect(b.applied({ codes: at("again.csv") })).rejects.toThrow(/batch name was already used/);
    expect([await rows("friends-1"), await b.receipt()]).toEqual([stored, expect.objectContaining({ result: "failed", failedPhase: "dry-run", committed: false })]);
  });

  it("refuses a batch that is not the approved one", async () => {
    const b = await batch("friends-2", ["cy@example.test"]), other = await batch("friends-2", ["cy@example.test", "di@example.test"]);
    const later = await batch("friends-2", ["cy@example.test"], day(31));
    for (const approve of [other.dry.result!.digest!, later.dry.result!.digest!, digest])
      await expect(b.applied({ approve })).rejects.toThrow(/not the one that was approved/);
    for (const args of [b.args.map((a) => (a === "Dana" ? "Sam" : a)), b.args.map((a) => (a === "friends-2" ? "friends-2b" : a))])
      await expect(b.applied({ args })).rejects.toThrow(/not the one that was approved/);
    // The same batch, approved for another project's database.
    const elsewhere = FAKE_REF.replace(/^./, (c) => (c === "z" ? "y" : "z"));
    await expect(b.applied({ env: { ZS_TARGET_REF: elsewhere, SERVICE_DATABASE_URL: ENV.SERVICE_DATABASE_URL.replace(FAKE_REF, elsewhere) } }))
      .rejects.toThrow(/not the one that was approved/);
    const many = (n: number) => Array.from({ length: n }, (_, i) => `many-${i}@example.test`);
    await expect(batch("friends-many", many(51))).rejects.toThrow(/1 to 50 addresses/);
    await expect(batch("friends-many", many(50))).resolves.toBeDefined();
    expect(await rows("friends-2")).toEqual([]);
    await expect(b.codes()).rejects.toThrow(/ENOENT/);
  });

  it("stores nothing when the codes cannot be written, and keeps no file of codes that were not stored", async () => {
    const b = await batch("friends-3", ["ed@example.test"]), taken = at("taken.csv"); await writeFile(taken, "earlier\n");
    await expect(b.applied({ codes: taken })).rejects.toThrow(/EEXIST/);
    expect([await rows("friends-3"), await readFile(taken, "utf8"), await b.receipt()])
      .toEqual([[], "earlier\n", expect.objectContaining({ failedPhase: "apply", committed: false })]);
    await expect(b.applied({}, async () => { throw new Error("backup is two days old"); })).rejects.toThrow(/two days old/);
    expect(await b.receipt()).toMatchObject({ failedPhase: "backup-check", committed: false });
    // The commit itself fails: a deferred trigger refuses after the file was written.
    await db.pool.query(`CREATE FUNCTION fail_commit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'commit refused'; END $$;
      CREATE CONSTRAINT TRIGGER fail_commit AFTER INSERT ON tester_codes DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION fail_commit()`);
    try {
      await expect(b.applied()).rejects.toThrow(/commit refused/);
      expect([await rows("friends-3"), await b.receipt()]).toEqual([[], expect.objectContaining({ failedPhase: "apply", committed: false, codesFileRemoved: true })]);
      await expect(b.codes()).rejects.toThrow(/ENOENT/);
      // A file that cannot be deleted (here a folder took its place) hides neither the first error nor the receipt.
      const stuck = at("stuck.csv"), swap = connecting(async () => { if (existsSync(stuck)) { await rm(stuck); await mkdir(stuck); } });
      await expect(b.applied({ codes: stuck, service: swap })).rejects.toThrow(/commit refused/);
      expect(await b.receipt()).toMatchObject({ failedPhase: "apply", committed: false, codesFileRemoved: expect.stringMatching(/^failed: /) });
    } finally { await db.pool.query("DROP TRIGGER fail_commit ON tester_codes; DROP FUNCTION fail_commit()"); }
    await b.applied(); expect(await rows("friends-3")).toHaveLength(1);
  });

  it("keeps the file of codes when the answer to the commit is lost, and claims nothing about the codes", async () => {
    const b = await batch("friends-9", ["lee@example.test"]); let lost = false;
    const lossy = connecting((client) => {
      const query = client.query.bind(client) as (...a: unknown[]) => Promise<unknown>;
      Object.assign(client, { query: (...a: unknown[]) => {
        if (a[0] !== "COMMIT" || lost || !existsSync(at("codes-friends-9.csv"))) return query(...a);
        lost = true; client.emit("error", new Error("connection lost")); return Promise.reject(new Error("connection lost"));
      } });
    });
    await expect(b.applied({ service: lossy })).rejects.toThrow(/commit_unknown/);
    expect(await b.receipt()).toMatchObject({ failedPhase: "apply", committed: "unknown" });
    expect(await b.codes()).toContain("lee@example.test");
  });
  it("does not claim a revocation that someone else made between the dry run and the apply", async () => {
    for (const by of ["--batch", "--id"]) {
      const name = `friends-10${by}`, b = await batch(name, [`max${by}@example.test`]); await b.applied();
      const which = [by, by === "--id" ? (await rows(name))[0]!.id as string : name];
      const revoke = (who: string) => ["--revoke", ...which, "--by", who, "--apply", "--backup", bak, "--receipt", at(`${who}${by}.json`)];
      await expect(run(revoke("Sam"), async () => { await run(revoke("Dana")); return {}; })).rejects.toThrow(/no unused code|not unused codes/);
      expect(JSON.parse(await readFile(at(`Sam${by}.json`), "utf8"))).toMatchObject({ result: "failed", failedPhase: "apply", committed: false });
      expect(await rows(name)).toMatchObject([{ revoked_by: "Dana" }]);
    }
  });

  it("gives an address one open code at a time, and a new one when the old one expired", async () => {
    const first = await batch("friends-4", ["fay@example.test"], day(2)); await first.applied();
    const [open] = await rows("friends-4"), blocked = batch("friends-5", ["fay@example.test"]);
    await expect(blocked).rejects.toThrow(new RegExp(`already hold an address of this batch: ${open!.id as string}`));
    await expect(blocked).rejects.not.toThrow(/fay/);
    now = new Date(START.getTime() + 2 * DAY);
    const second = await batch("friends-5", ["fay@example.test"]); await second.applied();
    expect([(await rows("friends-4"))[0], (await rows("friends-5"))[0], (await second.receipt()).applied]).toMatchObject([
      { bound_email: null, revoked_at: null }, { bound_email: "fay@example.test" }, { expiredEmailsErased: 1 },
    ]);
    for (const expires of [day(1), day(93)]) await expect(batch("friends-6", ["gus@example.test"], expires)).rejects.toThrow(/within 90 days/);
  });

  it("lists codes without their hashes, and revokes only unused ones", async () => {
    const b = await batch("friends-7", ["hal@example.test", "ida@example.test", "jo@example.test"]); await b.applied();
    const [hal, ida, jo] = (await rows("friends-7")).map((r) => r.id as string), tenant = randomUUID();
    await asService(db.servicePool, (tx) => tx.query("INSERT INTO tenants (tenant_id,name) VALUES ($1,'T')", [tenant]));
    await db.pool.query("UPDATE tester_codes SET redeemed_at=$2, redeemed_by_tenant=$3, bound_email=NULL WHERE id=$1", [jo, START, tenant]);
    const list = JSON.parse((await run(["--list", "--batch", "friends-7"])).out) as { codes: Record<string, unknown>[] };
    expect(list.codes.map((c) => [c.id, c.state, c.email]).sort()).toEqual(
      [[hal, "open", "hal@example.test"], [ida, "open", "ida@example.test"], [jo, "redeemed", null]].sort());
    expect(JSON.stringify(list)).not.toMatch(/hash/i);
    const revoke = (argv: string[], file: string) => run(["--revoke", ...argv, "--by", "Sam", "--apply", "--backup", bak, "--receipt", at(file)]);
    await expect(revoke(["--id", hal!, "--id", jo!], "v1.json")).rejects.toThrow(new RegExp(`not unused codes: ${jo}`));
    expect((await rows("friends-7")).filter((r) => r.revoked_at !== null)).toEqual([]);
    expect((await run(["--revoke", "--id", hal!, "--by", "Sam", "--dry-run"])).result).toEqual({ action: "revoked", by: "Sam", codes: 1, ids: [hal], expiredEmailsErased: 0, dryRun: true });
    expect((await rows("friends-7")).filter((r) => r.revoked_at !== null)).toEqual([]);
    await revoke(["--id", hal!], "v2.json");
    expect((await revoke(["--batch", "friends-7"], "v3.json")).result).toMatchObject({ ids: [ida], dryRun: false });
    expect((await rows("friends-7")).map((r) => [r.id, r.bound_email, r.revoked_by]).sort()).toEqual([[hal, null, "Sam"], [ida, null, "Sam"], [jo, null, null]].sort());
    expect(JSON.parse(await readFile(at("v3.json"), "utf8"))).toMatchObject({ result: "committed", committed: true, by: "Sam", backup: { file: bak } });
    await expect(revoke(["--batch", "friends-7"], "v4.json")).rejects.toThrow(/no unused code/);
  });

  it("erases an unused code's address 30 days after it expired, not before", async () => {
    const b = await batch("friends-8", ["kim@example.test"], day(1)); await b.applied();
    const sweep = (ms: number) => asService(db.servicePool, (tx) => eraseExpiredTesterEmails(tx, new Date(START.getTime() + ms)));
    await asService(db.servicePool, (tx) => eraseExpiredTesterEmails(tx, START));
    expect([await sweep(31 * DAY - 1), (await rows("friends-8"))[0]!.bound_email]).toEqual([0, "kim@example.test"]);
    expect([await sweep(31 * DAY), await sweep(31 * DAY), (await rows("friends-8"))[0]]).toMatchObject([1, 0, { bound_email: null, revoked_at: null, batch: "friends-8" }]);

    // No cron runs on preview, so the script erases them too; and the billing worker does it on its own.
    const old = async (name: string) => { now = START; await (await batch(name, [`${name}@example.test`], day(1))).applied(); };
    const email = async (name: string) => (await rows(name))[0]!.bound_email;
    await old("old-1"); now = new Date(START.getTime() + 31 * DAY);
    const next = await batch("next-1", ["nia@example.test"], day(40)); await next.applied();
    expect([await email("old-1"), (await next.receipt()).applied]).toMatchObject([null, { expiredEmailsErased: 1 }]);
    await old("old-2"); now = new Date(START.getTime() + 31 * DAY);
    expect((await run(["--revoke", "--batch", "next-1", "--by", "Sam", "--apply", "--backup", bak, "--receipt", at("sweep.json")])).result)
      .toMatchObject({ codes: 1, expiredEmailsErased: 1 });
    expect(await email("old-2")).toBeNull();
    await old("old-3");
    const env = parseBillingEnv({ BILLING_WORKER: "on", BILLING_DATABASE_URL: db.url, CRON_SECRET: "x".repeat(32) }).runner!;
    const billing = startBillingRunner(env, { clock: { now: () => new Date(START.getTime() + 31 * DAY) }, generateId: randomUUID });
    try { expect(await billing.runner.run()).toMatchObject({ testerEmailsErased: 1 }); } finally { await billing.pool.end(); }
    expect(await email("old-3")).toBeNull();
  });
});
