// The release record (docs/requirements/release-checks.md RC-2..RC-4): what counts as a critical failure, and what a promotion refuses.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { TestModule } from "vitest/node";
import { expect, it, vi } from "vitest";
import { RELEASE_CASES, removedGuard, type ReleaseCase } from "./cases.js";
import { criticalFailures, recordProblems, type ReleaseRecord, type Run } from "./record.js";
import ReleaseReporter, { REPORT } from "./reporter.js";

const COMMIT = "a".repeat(40), AT = "2026-12-24T08:00:00.000Z";
const CATALOG: ReleaseCase[] = [
  { id: "one", title: "case one", tests: { a: ["one-guard"] }, guards: [{ id: "one-guard", what: "a guard" }] },
  { id: "two", title: "case two", tests: { b: ["two-guard"], c: ["other-guard"] }, guards: [{ id: "two-guard", what: "a guard" }, { id: "other-guard", what: "a guard" }] },
];
type Outcome = Run["tests"][number]["outcome"];
const run = (exitCode: number | null, tests: [id: string, name: string, outcome: Outcome][], over: Partial<Run> = {}): Run =>
  ({ exitCode, interrupted: false, strayErrors: 0, tests: tests.map(([id, name, outcome]) => ({ case: id, name, outcome })), ...over });
const GREEN = run(0, [["one", "a", "passed"], ["two", "b", "passed"], ["two", "c", "passed"]]);
const withoutTwo = (b: Outcome = "broken", c: Outcome = "passed", over: Partial<Run> = {}) => run(1, [["two", "b", b], ["two", "c", c]], over);
const PROOFS = { "one-guard": run(1, [["one", "a", "broken"]]), "two-guard": withoutTwo(), "other-guard": withoutTwo("passed", "broken") };
const build = (baseline = GREEN, withoutGuard: Record<string, Run> = PROOFS, over: Partial<ReleaseRecord> = {}): ReleaseRecord => ({ suite: "agent-path", format: 2, commit: COMMIT,
  cleanTree: true, startedAt: AT, finishedAt: AT, node: "v24", postgres: "16", criticalFailures: criticalFailures({ baseline, withoutGuard }, CATALOG), baseline, withoutGuard, ...over });
const problems = (record: unknown, commit = COMMIT) => recordProblems(record, commit, CATALOG);

it("lets a commit go when every named test passes and breaks without its guard", () => {
  expect(build().criticalFailures).toBe(0); expect(problems(JSON.parse(JSON.stringify(build())))).toEqual([]);
});
it.each<[string, Run, string]>([
  ["a test failed", run(0, [["one", "a", "passed"], ["two", "b", "failed"], ["two", "c", "passed"]]), "two: did not pass: b"],
  ["a test was skipped", run(0, [["one", "a", "passed"], ["two", "b", "passed"], ["two", "c", "skipped"]]), "two: did not pass: c"],
  ["one of its tests is gone while another remains", run(0, [["one", "a", "passed"], ["two", "b", "passed"]]), "two: did not run once: c"],
  ["a test ran twice", run(0, [["one", "a", "passed"], ["two", "b", "passed"], ["two", "c", "passed"], ["two", "c", "passed"]]), "two: did not run once: c"],
  ["it has a test that cases.ts does not name", run(0, [["one", "a", "passed"], ["two", "b", "passed"], ["two", "c", "passed"], ["two", "d", "passed"]]), "two: is not in cases.ts: d"],
])("counts a case as a critical failure when %s", (_, baseline, problem) => {
  expect(build(baseline).criticalFailures).toBe(1); expect(problems(build(baseline))).toEqual(["Critical failures: 1", problem]);
});
const CUT = "the run was cut short, or failed outside its tests";
it.each<[string, Run | undefined, string]>([
  ["its own test still passes", withoutTwo("passed", "passed"), "still passes: b"],
  ["only another test of the case breaks", withoutTwo("passed", "broken"), "still passes: b"],
  ["another test breaks with its own", withoutTwo("broken", "broken"), "failed too: c"],
  ["its own test only ran out of time", withoutTwo("failed"), "failed, but no expectation broke: b"],
  ["its own test did not run", withoutTwo("skipped"), "did not run once: b"],
  ["the run was interrupted", withoutTwo("broken", "passed", { interrupted: true }), CUT],
  ["an error came from outside the tests", withoutTwo("broken", "passed", { strayErrors: 1 }), CUT],
  ["the run was killed", withoutTwo("broken", "passed", { exitCode: null }), CUT],
  ["there is no run without it", undefined, CUT],
])("counts a guard as not proven when %s", (_, without, problem) => {
  const { "two-guard": _own, ...others } = PROOFS, record = build(GREEN, without ? { ...others, "two-guard": without } : others);
  expect(record.criticalFailures).toBe(1); expect(problems(record)).toContain(`two, without two-guard: ${problem}`);
});
it("works the verdict out from the runs, whatever the record says of itself", () => {
  const empty = build(run(0, []), {}, { criticalFailures: 0 });
  expect(problems(empty)).toEqual(expect.arrayContaining(["Critical failures: 2", "The record says 0 critical failures, its runs show 2", "one: did not run once: a", `one, without one-guard: ${CUT}`]));
  expect(problems(build(GREEN, PROOFS, { criticalFailures: 1 }))).toEqual(["The record says 1 critical failures, its runs show 0"]);
});
it("refuses a record of another commit, of uncommitted files, of another catalog, of a failed suite, and anything else", () => {
  expect(problems(build(), "b".repeat(40))).toEqual([`The record is of commit ${COMMIT}, not of ${"b".repeat(40)}`]);
  expect(problems(build(GREEN, PROOFS, { cleanTree: false }))).toEqual(["The checks ran on files that were not committed"]);
  expect(recordProblems(build(), COMMIT, [...CATALOG, { ...CATALOG[0]!, id: "new" }])).toContain("new: did not run once: a");
  expect(problems(build({ ...GREEN, tests: [...GREEN.tests, { case: "old", name: "z", outcome: "passed" }] }, { ...PROOFS, gone: withoutTwo() }))).toEqual(["Not in cases.ts: z", "Not in cases.ts: guard gone"]);
  for (const over of [{ exitCode: 1 }, { interrupted: true }, { strayErrors: 1 }]) expect(problems(build({ ...GREEN, ...over }))).toEqual(["The suite did not pass"]);
  const withText = build({ ...GREEN, tests: GREEN.tests.map((t) => ({ ...t, error: "text of a failure" })) });
  for (const other of [null, {}, { ...build(), format: 1 }, withText]) expect(problems(other)).toEqual(["This is not a release record of the agent path"]);
});
it("reports the kind of each failure and never its text", () => {
  const dir = mkdtempSync(join(tmpdir(), "release-reporter-")), file = join(dir, "run.json"), error = (name: string) => ({ name, message: "Mia Muster, mia@example.test" });
  const test = (name: string, state: string, ...errors: object[]) => ({ name, parent: { type: "suite", name: "one: case one" }, result: () => ({ state, errors }) });
  const tests = [test("a", "passed"), test("b", "skipped"), test("c", "failed", error("AssertionError")), test("d", "failed", error("Error")), test("e", "failed", error("AssertionError"), error("Error")), test("f", "failed")];
  const module = { errors: () => [error("SyntaxError")], children: { allSuites: () => [{ errors: () => [error("Error")] }], allTests: () => tests } };
  vi.stubEnv(REPORT, file);
  try {
    new ReleaseReporter().onTestRunEnd([module as unknown as TestModule], [error("Error")], "interrupted");
    const outcomes = { a: "passed", b: "skipped", c: "broken", d: "failed", e: "failed", f: "failed" };
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ interrupted: true, strayErrors: 3, tests: Object.entries(outcomes).map(([name, outcome]) => ({ case: "one", name, outcome })) });
  } finally { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); }
});
it("gives every test of a case a guard, and every guard a test", () => {
  for (const c of RELEASE_CASES) expect(new Set(Object.values(c.tests).flat()), c.id).toEqual(new Set(c.guards.map((g) => g.id)));
  expect(RELEASE_CASES.flatMap((c) => Object.entries(c.tests)).filter(([, guards]) => guards.length === 0)).toEqual([]);
});
it("names every guard once and finds the text that each one removes exactly once in its file", () => {
  const guards = RELEASE_CASES.flatMap((c) => c.guards);
  expect(new Set(guards.map((g) => g.id)).size).toBe(guards.length); expect(() => removedGuard("no-such-guard")).toThrow("no-such-guard");
  for (const g of guards) {
    expect(g.sql ?? g.edits?.length, g.id).toBeTruthy();
    for (const e of g.edits ?? []) {
      const file = fileURLToPath(new URL(`../../../../${e.file}`, import.meta.url)); expect(existsSync(file), e.file).toBe(true);
      expect(readFileSync(file, "utf8").split(e.find), `${g.id}: correct test/release/cases.ts`).toHaveLength(2);
    }
  }
});
