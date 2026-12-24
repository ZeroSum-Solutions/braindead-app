// What one run of the release checks showed, for the release record (docs/requirements/release-checks.md RC-3): no text of a failure, only its kind.
import { writeFileSync } from "node:fs";
import type { Reporter, TestCase, TestModule } from "vitest/node";
import type { Run } from "./record.js";

export const REPORT = "RELEASE_REPORT";
/** Only a broken expectation says something about a guard. A timeout or a lost connection fails a test too. */
const outcome = (test: TestCase): Run["tests"][number]["outcome"] => {
  const { state, errors } = test.result();
  if (state !== "failed") return state === "passed" ? "passed" : "skipped";
  return errors.length > 0 && errors.every((e) => e.name === "AssertionError") ? "broken" : "failed";
};
export default class ReleaseReporter implements Reporter {
  onTestRunEnd(modules: readonly TestModule[], unhandled: readonly unknown[], reason: string): void {
    const errorsOf = (m: TestModule) => m.errors().length + [...m.children.allSuites()].reduce((n, suite) => n + suite.errors().length, 0);
    const run: Omit<Run, "exitCode"> = {
      interrupted: reason === "interrupted", strayErrors: modules.reduce((n, m) => n + errorsOf(m), unhandled.length),
      tests: modules.flatMap((m) => [...m.children.allTests()]).map((t) => ({
        case: t.parent.type === "suite" ? t.parent.name.split(": ")[0]! : "", name: t.name, outcome: outcome(t) })),
    };
    writeFileSync(process.env[REPORT]!, JSON.stringify(run));
  }
}
