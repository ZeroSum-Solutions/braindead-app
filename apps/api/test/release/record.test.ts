// The release record (docs/requirements/release-checks.md RC-2..RC-4): what counts as a critical failure, and what a promotion refuses.
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { RELEASE_CASES, removedGuard, type ReleaseCase } from "./cases.js";
import { buildRecord, recordProblems, type Report } from "./record.js";

const COMMIT = "a".repeat(40), AT = "2026-12-24T08:00:00.000Z";
const CATALOG: ReleaseCase[] = ["one", "two"].map((id) => ({ id, title: `case ${id}`, guards: [{ id: `${id}-guard`, what: "a guard" }] }));
const report = (...tests: [id: string, status: string][]): Report => ({ success: tests.every(([, s]) => s === "passed"), testResults: [{ assertionResults:
  tests.map(([id, status]) => ({ ancestorTitles: [`${id}: case ${id}`], title: `test of ${id}`, status, failureMessages: status === "failed" ? ["AssertionError: sent twice\n  at line 1"] : [] })) }] });
const timedOut = report(["two", "failed"]); timedOut.testResults[0]!.assertionResults[0]!.failureMessages = ["Error: Test timed out in 15000ms."];
const green = report(["one", "passed"], ["two", "passed"]);
const proofs = (two = report(["two", "failed"])) => new Map([["one-guard", report(["one", "failed"])], ["two-guard", two]]);
const build = (suite: Report | undefined = green, withoutGuard = proofs(), over: { cleanTree?: boolean } = {}) =>
  buildRecord({ commit: COMMIT, cleanTree: true, startedAt: AT, finishedAt: AT, node: "v24", postgres: "16", ...over }, CATALOG, suite, withoutGuard);
const problems = (record: unknown, commit = COMMIT) => recordProblems(record, commit, CATALOG);

it("lets a commit go when every case passes and fails without each of its guards", () => {
  const record = build();
  expect(record).toMatchObject({ suitePassed: true, criticalFailures: 0,
    cases: [{ id: "one", passed: true, guards: [{ failsWithoutIt: [{ name: "test of one", error: "AssertionError: sent twice" }] }] }, { id: "two", passed: true }] });
  expect(problems(JSON.parse(JSON.stringify(record)))).toEqual([]);
});
it.each<[string, Report | undefined, Map<string, Report>]>([
  ["a test failed", report(["one", "passed"], ["two", "passed"], ["two", "failed"]), proofs()],
  ["a test was skipped", report(["one", "passed"], ["two", "skipped"]), proofs()],
  ["the case has no test", report(["one", "passed"]), proofs()],
  ["no test fails without the guard", green, proofs(report(["two", "passed"]))],
  ["the run without the guard never started", green, new Map([...proofs()].slice(0, 1))],
  ["the test only ran out of time without the guard", green, proofs(timedOut)],
  ["only another case failed without the guard", green, proofs(report(["two", "passed"], ["one", "failed"]))],
])("counts a case as a critical failure when %s", (_, suite, withoutGuard) => {
  const record = build(suite, withoutGuard);
  expect(record).toMatchObject({ criticalFailures: 1, cases: [{ passed: true }, { passed: false }] });
  expect(problems(record)).toEqual(expect.arrayContaining(["Critical failures: 1", "Failed: two"]));
});
it("refuses a record of another commit, of uncommitted files, of an older catalog, of a failed suite, and anything else", () => {
  expect(problems(build(), "b".repeat(40))).toEqual([`The record is of commit ${COMMIT}, not of ${"b".repeat(40)}`]);
  expect(problems(build(green, proofs(), { cleanTree: false }))).toEqual(["The checks ran on files that were not committed"]);
  expect(recordProblems(build(), COMMIT, [...CATALOG, { ...CATALOG[0]!, id: "new" }])).toEqual(["Not checked: new"]);
  expect(problems(build({ ...green, success: false }))).toEqual(["The suite did not pass"]);
  expect(build({ success: false, testResults: [] })).toMatchObject({ suitePassed: false, criticalFailures: 2 });
  for (const other of [null, {}, { ...build(), format: 2 }]) expect(problems(other)).toEqual(["This is not a release record of the agent path"]);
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
