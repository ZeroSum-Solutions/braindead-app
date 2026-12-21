import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { MigrationRecord } from "@zs/db";
import type { BackupFacts, LedgerEntry } from "../src/hosted-backup.js";
import { runHostedMigrate, type HostedMigrateDeps } from "../src/hosted-migrate-run.js";
import { makeTempDir } from "./helpers-t09.js";

const [OLD, NEW]: [LedgerEntry, MigrationRecord] = [
  { name: "20261001000000_init.sql", checksum: "a".repeat(64) }, { name: "20261015000000_next.sql", checksum: "b".repeat(64) },
];
const LOGIN = { session_user: "zs_migrator", rolsuper: false, rolbypassrls: false, rolcreaterole: true,
  member_of: ["zs_dispatcher"], server_version: "16.4" };
const FACTS: BackupFacts = { bytes: 10, sha256: "c".repeat(64), createdAt: "2026-10-18T11:00:00.000Z", tables: 1,
  manifest: { projectRef: "prodprodprodprodprod", createdAt: "2026-10-18T11:00:00.000Z", ledger: 1 } };
const LEAKY = "connect failed for postgres://zs_migrator.prodprodprodprodprod:hunter2-secret@"
  + "aws-0-us-east-1.pooler.supabase.com:5432/postgres";
interface Harness { ledger: LedgerEntry[]; calls: string[]; deps: HostedMigrateDeps; }
const harness = (over: { login?: Partial<typeof LOGIN>; dryRun?: () => Promise<MigrationRecord[]>;
  apply?: (h: Harness) => Promise<MigrationRecord[]>; backup?: () => Promise<BackupFacts>; ledgerFails?: boolean } = {}): Harness => {
  const h = { ledger: [OLD], calls: [] as string[] } as Harness; let applied = false;
  h.deps = {
    pool: { query: (async (sql: string) => {
      h.calls.push("query");
      if (sql.includes("FROM pg_roles r WHERE r.rolname = session_user")) return { rows: [{ ...LOGIN, ...over.login }] };
      if (applied && over.ledgerFails) throw new Error(LEAKY);
      if (sql.includes("to_regclass")) return { rows: [{ ok: h.ledger.length > 0 }] };
      if (sql.includes("FROM zs_internal.schema_migrations")) return { rows: h.ledger };
      if (sql.includes("pg_namespace")) return { rows: [{ table: "public tenants" }] };
      throw new Error(`unexpected query ${sql}`);
    }) as never },
    target: { projectRef: "prodprodprodprodprod", role: "zs_migrator", host: "aws-0-us-east-1.pooler.supabase.com", port: "5432" },
    migrate: async (opts) => {
      h.calls.push("dryRun" in opts ? "migrate:dry-run" : "migrate:apply");
      if ("dryRun" in opts) return (over.dryRun ?? (async () => [NEW]))();
      applied = true; return (over.apply ?? (async (s) => { s.ledger = [OLD, NEW]; return [NEW]; }))(h);
    },
    checkBackup: async () => { h.calls.push("checkBackup"); return (over.backup ?? (async () => FACTS))(); },
    clock: { now: () => new Date("2026-10-18T12:00:00.000Z") }, log: () => undefined, logError: () => undefined,
  };
  return h;
};
let [tmp, counter]: [Awaited<ReturnType<typeof makeTempDir>>, number] = [null as never, 0];
beforeAll(async () => { tmp = await makeTempDir("zs-receipt-test-"); });
afterAll(async () => { await tmp?.close(); });
const apply = () => ({ mode: "apply" as const, backupPath: "/backups/prod.dump", receiptPath: join(tmp.dir, `receipt-${++counter}.json`) });
describe("runHostedMigrate --apply receipts", () => {
  it.each<[string, Parameters<typeof harness>[0], RegExp, Record<string, unknown>, boolean, boolean]>([
    ["backup-check failure", { backup: async () => { throw new Error("Refusing to apply: taken from project previewpreviewprevie"); } },
      /taken from project/, { result: "failed", failedPhase: "backup-check", committed: false, kind: "upgrade",
        error: expect.stringContaining("taken from project"), dryRun: { result: "rolled back", migrations: [NEW.name] } }, false, false],
    ["dry-run failure redacted", { dryRun: async () => { throw new Error(LEAKY); } },
      /./, { result: "failed", failedPhase: "dry-run", committed: false, error: expect.stringContaining("postgres://[redacted]") },
      false, true],
    ["login-check failure", { login: { rolbypassrls: true } },
      /BYPASSRLS/, { result: "failed", failedPhase: "login-check", committed: false }, false, false],
    ["apply rollback failure", { apply: async () => { throw new Error("checksum changed since the dry run"); } },
      /checksum/, { result: "failed", failedPhase: "apply", committed: false, after: [OLD.name] }, true, false],
    ["lost COMMIT reads ledger", { apply: async (s) => { s.ledger = [OLD, NEW]; throw new Error("Connection terminated unexpectedly"); } },
      /terminated/, { result: "failed", failedPhase: "apply", committed: true, after: [OLD.name, NEW.name] }, true, false],
    ["ledger-check failure redacted", { ledgerFails: true },
      /./, { result: "failed", failedPhase: "ledger-check", committed: true, applied: [NEW.name] }, true, true],
  ])("records %s", async (_n, over, errRe, expected, ranApply, checkRedact) => {
    const [h, mode] = [harness(over), apply()];
    await expect(runHostedMigrate(mode, h.deps)).rejects.toThrow(errRe);
    const text = await readFile(mode.receiptPath, "utf8");
    if (checkRedact) expect(text).not.toContain("hunter2");
    expect(JSON.parse(text)).toMatchObject(expected);
    if (!ranApply) expect(h.calls).not.toContain("migrate:apply");
  });
  it("records success and refuses an existing receipt before touching DB", async () => {
    const [h, mode] = [harness(), apply()]; await runHostedMigrate(mode, h.deps);
    const rec = JSON.parse(await readFile(mode.receiptPath, "utf8"));
    expect(rec).toMatchObject({ result: "committed", committed: true, kind: "upgrade", applied: [NEW.name],
      after: [OLD.name, NEW.name], backup: { file: "/backups/prod.dump", sha256: FACTS.sha256 } });
    expect(rec).not.toHaveProperty("failedPhase");
    const [h2, existing] = [harness(), apply()]; await writeFile(existing.receiptPath, "earlier run\n");
    await expect(runHostedMigrate(existing, h2.deps)).rejects.toThrow(/EEXIST/);
    expect([h2.calls, await readFile(existing.receiptPath, "utf8")]).toEqual([[], "earlier run\n"]);
  });
});
