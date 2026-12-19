import type { Pool } from "pg";
import type { MigrationRecord } from "@zs/db";
import { currentTables, readLedger, type BackupFacts, type LedgerEntry } from "./hosted-backup.js";
import { describeError, refuser } from "./hosted.js";
import { runWithReceipt } from "./script-utils.js";

export type MigratePhase = "login-check" | "dry-run" | "backup-check" | "apply" | "ledger-check";
export type HostedMigrateMode = { mode: "dry-run" } | { mode: "apply"; backupPath: string; receiptPath: string };
export interface HostedMigrateDeps {
  readonly pool: Pick<Pool, "query">; readonly target: Record<string, string>;
  readonly migrate: (options: { dryRun: true } | { expect: readonly MigrationRecord[] }) => Promise<MigrationRecord[]>;
  readonly checkBackup: (path: string, ledger: readonly LedgerEntry[], tables: string[]) => Promise<BackupFacts>;
  readonly clock: { now(): Date }; readonly log: (line: string) => void; readonly logError: (line: string) => void;
}
interface Login {
  session_user: string; rolsuper: boolean; rolbypassrls: boolean; rolcreaterole: boolean; member_of: string[]; server_version: string;
}
const refuse: (reason: string) => never = refuser("run");
const names = (rows: readonly { name: string }[]) => rows.map((row) => row.name);
const ALLOWED_ROLES = new Set(["zs_dispatcher", "zs_function_owner", "zs_rate_limiter"]);

async function checkLogin(pool: HostedMigrateDeps["pool"]): Promise<Login> {
  const login = (await pool.query<Login>(
    `SELECT session_user::text, r.rolsuper, r.rolbypassrls, r.rolcreaterole,
            coalesce((SELECT array_agg(g.rolname::text ORDER BY g.rolname) FROM pg_auth_members m
              JOIN pg_roles g ON g.oid = m.roleid WHERE m.member = r.oid), '{}') AS member_of,
            current_setting('server_version') AS server_version
       FROM pg_roles r WHERE r.rolname = session_user`,
  )).rows[0];
  if (!login || login.session_user !== "zs_migrator" || login.rolsuper || login.rolbypassrls)
    refuse("the migrator login must be zs_migrator without superuser or BYPASSRLS");
  if (login.member_of.some((role) => !ALLOWED_ROLES.has(role))) refuse("zs_migrator belongs to an unexpected role");
  return login;
}

export async function runHostedMigrate(mode: HostedMigrateMode, deps: HostedMigrateDeps): Promise<void> {
  const startedAt = deps.clock.now().toISOString();
  const runDry = async (before: LedgerEntry[]) => {
    const pending = await deps.migrate({ dryRun: true });
    if ((await readLedger(deps.pool)).length !== before.length) throw new Error("Dry run changed schema_migrations; stopping");
    return pending;
  };
  if (mode.mode === "dry-run") {
    const login = await checkLogin(deps.pool);
    const before = await readLedger(deps.pool);
    const pending = await runDry(before);
    deps.log(JSON.stringify({ mode: "dry-run", startedAt, target: deps.target, login, before: names(before), pending, result: "rolled back" }, null, 2));
    return;
  }
  let before: LedgerEntry[] = [], pending: MigrationRecord[] = [];
  await runWithReceipt<MigratePhase, void>({
    receiptPath: mode.receiptPath, initial: { mode: "apply", startedAt, target: deps.target },
    initialPhase: "login-check", clock: deps.clock, logError: deps.logError,
    run: async ({ receipt, setPhase }) => {
      receipt.login = await checkLogin(deps.pool);
      before = await readLedger(deps.pool);
      receipt.kind = before.length === 0 ? "fresh-install" : "upgrade";
      receipt.before = names(before);
      setPhase("dry-run");
      pending = await runDry(before);
      receipt.pending = pending;
      receipt.dryRun = { result: "rolled back", migrations: names(pending) };
      setPhase("backup-check");
      receipt.backup = { file: mode.backupPath, ...(await deps.checkBackup(mode.backupPath, before, await currentTables(deps.pool))) };
      setPhase("apply");
      receipt.applied = names(await deps.migrate({ expect: pending }));
      setPhase("ledger-check");
    },
    finalize: async ({ receipt, phase, failure }) => {
      let committed: boolean | "unknown" = false, nextPhase = phase, nextFailure = failure;
      if (phase === "apply" || phase === "ledger-check") {
        const expected = [...names(before), ...names(pending)].sort();
        try {
          const after = names(await readLedger(deps.pool));
          receipt.after = after;
          const eq = (list: string[]) => JSON.stringify(after) === JSON.stringify(list);
          committed = eq(names(before)) ? false : eq(expected) ? true : "unknown";
        } catch (error) {
          receipt.after = `unreadable: ${describeError(error)}`;
          committed = failure ? "unknown" : true;
          if (!failure) { nextFailure = error; nextPhase = "ledger-check"; }
        }
      }
      return { committed, result: nextFailure ? "failed" : "committed", phase: nextPhase, failure: nextFailure };
    },
    onDone: (_r, receipt) => deps.log(JSON.stringify({ kind: receipt.kind, applied: receipt.applied, receipt: mode.receiptPath }, null, 2)),
  });
}
