// `pnpm release:checks` runs the release checks and writes release-record/agent-path.json (docs/requirements/release-checks.md RC-3).
// `pnpm release:checks read <file> <commit>` says whether a record lets that commit be promoted (RC-4). Both exit 1 when the answer is no.
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { testAdminUrl } from "@zs/db/testing";
import { Pool } from "pg";
import { RELEASE_CASES, REMOVE_GUARD } from "./cases.js";
import { caseVerdicts, criticalFailures, recordProblems, runSchema, type ReleaseRecord, type Run } from "./record.js";
import { REPORT } from "./reporter.js";

const API = fileURLToPath(new URL("../../", import.meta.url)), ROOT = resolve(API, "../.."), RECORD = join(ROOT, "release-record/agent-path.json");
const AT_ONCE = 3;
const git = (...args: string[]) => execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).trim();
const checkout = () => ({ commit: git("rev-parse", "HEAD"), clean: git("status", "--porcelain") === "" });
const answer = (problems: string[], commit: string) => {
  for (const p of problems) console.error(`- ${p}`);
  console.log(problems.length ? `Commit ${commit} may not be promoted on this record.` : `Zero critical failures on ${commit}.`);
  process.exitCode = problems.length ? 1 : 0;
};

/** One run of the suite. A run that leaves no report counts as cut short. */
async function runSuite(dir: string, guard?: { id: string; caseId: string }): Promise<Run> {
  const out = join(dir, `${guard?.id ?? "suite"}.json`), { [REMOVE_GUARD]: _, ...env } = process.env;
  const args = ["exec", "vitest", "run", "--config", "vitest.release.config.ts", "--reporter=./test/release/reporter.ts", ...(guard ? ["-t", `^${guard.caseId}: `] : ["--reporter=default"])];
  const exitCode = await new Promise<number | null>((done, fail) => spawn("pnpm", args, { cwd: API, stdio: guard ? "ignore" : "inherit",
    env: { ...env, [REPORT]: out, ...(guard ? { [REMOVE_GUARD]: guard.id } : {}) } }).on("error", fail).on("close", done));
  try { return runSchema.parse({ ...JSON.parse(readFileSync(out, "utf8")), exitCode }); } catch { return { exitCode, interrupted: true, strayErrors: 0, tests: [] }; }
}
async function check(): Promise<void> {
  rmSync(RECORD, { force: true }); // A run that ends early leaves no record, not the one before it.
  const startedAt = new Date().toISOString(), before = checkout(), { commit } = before;
  const pool = new Pool({ connectionString: testAdminUrl().href, max: 1 });
  const postgres = await pool.query<{ server_version: string }>("SHOW server_version").then((r) => r.rows[0]!.server_version).finally(() => pool.end());
  const dir = mkdtempSync(join(tmpdir(), "release-checks-")), withoutGuard: Record<string, Run> = {};
  try {
    const baseline = await runSuite(dir), queue = RELEASE_CASES.flatMap((c) => c.guards.map((g) => ({ id: g.id, caseId: c.id })));
    await Promise.all(Array.from({ length: AT_ONCE }, async () => {
      for (let g = queue.shift(); g; g = queue.shift()) {
        const run = await runSuite(dir, g); withoutGuard[g.id] = { ...run, tests: run.tests.filter((t) => t.outcome !== "skipped") };
      }
    }));
    const after = checkout(), cleanTree = before.clean && after.clean && after.commit === commit; // Nothing changed under the checks.
    const record: ReleaseRecord = { suite: "agent-path", format: 2, commit, cleanTree, startedAt, finishedAt: new Date().toISOString(), node: process.version, postgres,
      criticalFailures: criticalFailures({ baseline, withoutGuard }, RELEASE_CASES), baseline, withoutGuard };
    mkdirSync(dirname(RECORD), { recursive: true }); writeFileSync(RECORD, `${JSON.stringify(record, null, 2)}\n`);
    for (const v of caseVerdicts(record, RELEASE_CASES)) {
      console.log(`${v.baseline.length ? "FAIL" : "pass"} ${v.id}`);
      for (const { guard, problems } of v.guards) console.log(`     ${problems.length ? "NOT PROVEN" : "proven"} ${guard.id}: ${guard.what}`);
    }
    console.log(`Record: ${RECORD}`); answer(recordProblems(record, commit, RELEASE_CASES), commit);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
const [mode, file, commit] = process.argv.slice(2);
if (mode === undefined) await check();
else if (mode === "read" && file && commit) answer(recordProblems(JSON.parse(readFileSync(resolve(ROOT, file), "utf8")), commit, RELEASE_CASES), commit);
else { console.error("usage: pnpm release:checks [read <record file> <full commit>]"); process.exitCode = 2; }
