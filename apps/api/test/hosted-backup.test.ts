import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkBackup, manifestPathFor, readLedger, takeBackup, verifyBackupManifest, type LedgerEntry } from "../src/hosted-backup.js";
import { makeTempDir, useDb } from "./helpers-t09.js";

const [PROD, PREVIEW, NOW] = ["prodprodprodprodprod", "previewpreviewprevie", new Date("2026-10-18T12:00:00.000Z")];
const hasPgDump = (() => {
  try { execFileSync("pg_dump", ["--version"]); execFileSync("pg_restore", ["--version"]); return true; } catch { return false; }
})();
let tmp: Awaited<ReturnType<typeof makeTempDir>>;
beforeAll(async () => { tmp = await makeTempDir("zs-backup-test-"); });
afterAll(async () => { await tmp?.close(); });
describe("verifyBackupManifest", () => {
  const ledger: LedgerEntry[] = [{ name: "20261001000000_init.sql", checksum: "a".repeat(64) }];
  const [archive, expected] = [Buffer.from("PGDMP fake archive bytes"), { projectRef: PROD, ledger, now: NOW }];
  const write = async (name: string, m: Record<string, unknown>) => {
    const p = join(tmp.dir, name); await writeFile(p, archive);
    await writeFile(manifestPathFor(p), JSON.stringify({ format: "zs-backup-manifest/1", projectRef: PROD, archive: name,
      bytes: archive.length, sha256: createHash("sha256").update(archive).digest("hex"), createdAt: NOW.toISOString(), ledger, ...m }));
    return p;
  };
  it("accepts valid manifest and refuses bare or invalid archives", async () => {
    expect(await verifyBackupManifest(await write("ok.dump", {}), archive, expected)).toMatchObject({ projectRef: PROD });
    const bare = join(tmp.dir, "bare.dump"); await writeFile(bare, archive);
    await expect(verifyBackupManifest(bare, archive, expected)).rejects.toThrow(/no manifest/);
    for (const [name, m, over, re] of [
      ["preview.dump", { projectRef: PREVIEW }, {}, new RegExp(`taken from project ${PREVIEW}, not ZS_TARGET_REF ${PROD}`)],
      ["swapped.dump", { sha256: "4b0d6e6e3c0c1ba2bd0b7a0e1d1b6cc6d0d5d3a8f1a4d0c6a52d3d4b6c1f7f6d" }, {}, /sha256/],
      ["renamed.dump", { archive: "other.dump" }, {}, /another archive/],
      ["ledger1.dump", {}, { ledger: [{ ...ledger[0]!, checksum: "b".repeat(64) }] }, /ledger does not match/],
      ["ledger2.dump", {}, { ledger: [] }, /ledger does not match/],
      ["old.dump", {}, { now: new Date(NOW.getTime() + 2 * 3600_000 + 1) }, /last two hours/],
      ["future.dump", {}, { now: new Date(NOW.getTime() - 120_000) }, /last two hours/],
      ["bad.dump", { extra: true }, {}, /malformed/],
    ] as const) await expect(verifyBackupManifest(await write(name, m), archive, { ...expected, ...over }), name).rejects.toThrow(re);
  });
});
describe.skipIf(!hasPgDump)("takeBackup with pg_dump", () => {
  const sdb = useDb(false);
  it("binds manifest to project, rejects foreign/bare/overwrite, passes password via env only", async () => {
    const [u, out, clk] = [new URL(sdb.db.url), join(tmp.dir, "local.dump"), { now: () => new Date() }];
    const conn = { host: u.hostname, port: u.port, user: decodeURIComponent(u.username), password: "", database: u.pathname.slice(1) };
    const manifest = await takeBackup({ pool: sdb.db.pool, connection: conn, rootCertFile: null, projectRef: PROD, out, clock: clk,
      searchPath: process.env.PATH });
    const ledger = await readLedger(sdb.db.pool);
    expect([ledger.length > 0, JSON.parse(await readFile(manifestPathFor(out), "utf8")), manifest])
      .toMatchObject([true, manifest, { projectRef: PROD, archive: "local.dump", ledger }]);
    const tables = (await sdb.db.pool.query<{ table: string }>("SELECT n.nspname||' '||c.relname AS table FROM pg_class c JOIN "
      + "pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN ('public','zs_internal') AND c.relkind='r' ORDER BY 1"))
      .rows.map((r) => r.table);
    expect(await checkBackup(out, { projectRef: PROD, ledger, tables, now: clk.now() }))
      .toMatchObject({ sha256: manifest.sha256, manifest: { projectRef: PROD, ledger: ledger.length } });
    await expect(checkBackup(out, { projectRef: PREVIEW, ledger, tables, now: clk.now() })).rejects.toThrow(/taken from project/);
    const copy = join(tmp.dir, "copy.dump"); await copyFile(out, copy);
    await expect(checkBackup(copy, { projectRef: PROD, ledger, tables, now: clk.now() })).rejects.toThrow(/no manifest/);
    await expect(takeBackup({ pool: sdb.db.pool, connection: { ...conn, user: "postgres" }, rootCertFile: null, projectRef: PROD, out,
      clock: clk })).rejects.toThrow(/already exists/);
    const [calls, envOut] = [[] as { args: string[]; env?: Record<string, string> }[], join(tmp.dir, "env.dump")];
    await takeBackup({ pool: sdb.db.pool, connection: { host: "127.0.0.1", port: "55432", user: "postgres", password: "s3cret-value",
      database: "x" }, rootCertFile: "/ca.crt", projectRef: PROD, out: envOut, clock: { now: () => NOW },
    run: async (_f, args, opts) => { calls.push({ args, ...(opts.env ? { env: opts.env } : {}) });
      await writeFile(envOut, "PGDMP"); return { stdout: "" }; } });
    expect([calls[0]!.args.join(" ").includes("s3cret-value"), calls[0]!.env]).toEqual([false, { PGHOST: "127.0.0.1", PGPORT: "55432",
      PGUSER: "postgres", PGPASSWORD: "s3cret-value", PGDATABASE: "x", PGSSLMODE: "verify-full", PGSSLROOTCERT: "/ca.crt" }]);
  });
});
