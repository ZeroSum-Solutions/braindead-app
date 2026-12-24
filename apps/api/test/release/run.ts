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
import { buildRecord, recordProblems, reportSchema, type Report } from "./record.js";

const API = fileURLToPath(new URL("../../", import.meta.url)), ROOT = resolve(API, "../.."), RECORD = join(ROOT, "release-record/agent-path.json");
const AT_ONCE = 3;
const git = (...args: string[]) => execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).trim();
const checkout = () => ({ commit: git("rev-parse", "HEAD"), clean: git("status", "--porcelain") === "" });
const answer = (problems: string[], commit: string) => {
  for (const p of problems) console.error(`- ${p}`);
  console.log(problems.length ? `Commit ${commit} may not be promoted on this record.` : `Zero critical failures on ${commit}.`);
  process.exitCode = problems.length ? 1 : 0;
};

/** One run of the suite; without a report when vitest could not start. */
async function runSuite(dir: string, guard?: { id: string; caseId: string }): Promise<Report | undefined> {
  const out = join(dir, `${guard?.id ?? "suite"}.json`), { [REMOVE_GUARD]: _, ...env } = process.env;
  const args = ["exec", "vitest", "run", "--config", "vitest.release.config.ts", "--reporter=json", `--outputFile=${out}`, ...(guard ? ["-t", `^${guard.caseId}: `] : ["--reporter=default"])];
  const code = await new Promise<number | null>((done, fail) => spawn("pnpm", args, { cwd: API, stdio: guard ? "ignore" : "inherit", env: guard ? { ...env, [REMOVE_GUARD]: guard.id } : env })
    .on("error", fail).on("close", done));
  try {
    const report = reportSchema.parse(JSON.parse(readFileSync(out, "utf8")));
    return { ...report, success: report.success && code === 0 }; // An error outside every test shows only in the exit code.
  } catch { return undefined; }
}
async function check(): Promise<void> {
  const startedAt = new Date().toISOString(), before = checkout(), { commit } = before;
  const pool = new Pool({ connectionString: testAdminUrl().href, max: 1 });
  const postgres = await pool.query<{ server_version: string }>("SHOW server_version").then((r) => r.rows[0]!.server_version).finally(() => pool.end());
  const dir = mkdtempSync(join(tmpdir(), "release-checks-")), withoutGuard = new Map<string, Report>();
  try {
    const suite = await runSuite(dir), queue = RELEASE_CASES.flatMap((c) => c.guards.map((g) => ({ id: g.id, caseId: c.id })));
    await Promise.all(Array.from({ length: AT_ONCE }, async () => {
      for (let g = queue.shift(); g; g = queue.shift()) { const report = await runSuite(dir, g); if (report) withoutGuard.set(g.id, report); }
    }));
    const after = checkout(), cleanTree = before.clean && after.clean && after.commit === commit; // Nothing changed under the checks.
    const record = buildRecord({ commit, cleanTree, startedAt, finishedAt: new Date().toISOString(), node: process.version, postgres }, RELEASE_CASES, suite, withoutGuard);
    mkdirSync(dirname(RECORD), { recursive: true }); writeFileSync(RECORD, `${JSON.stringify(record, null, 2)}\n`);
    for (const c of record.cases) {
      console.log(`${c.passed ? "pass" : "FAIL"} ${c.id}: ${c.tests.length} tests`);
      for (const g of c.guards) console.log(`     ${g.failsWithoutIt.length ? "proven" : "NOT PROVEN"} ${g.id}: ${g.what}`);
    }
    console.log(`Record: ${RECORD}`); answer(recordProblems(record, commit, RELEASE_CASES), commit);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
const [mode, file, commit] = process.argv.slice(2);
if (mode === undefined) await check();
else if (mode === "read" && file && commit) answer(recordProblems(JSON.parse(readFileSync(resolve(ROOT, file), "utf8")), commit, RELEASE_CASES), commit);
else { console.error("usage: pnpm release:checks [read <record file> <full commit>]"); process.exitCode = 2; }
