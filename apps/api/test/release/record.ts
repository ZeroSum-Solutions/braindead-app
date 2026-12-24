// The release record (docs/requirements/release-checks.md RC-3, RC-4): how it is made from the test reports, and when it lets a commit go.
import { z } from "zod";
import type { ReleaseCase } from "./cases.js";

/** The part of vitest's JSON report that is read here. */
export const reportSchema = z.object({ success: z.boolean(), testResults: z.array(z.object({ assertionResults: z.array(z.object({
  ancestorTitles: z.array(z.string()), title: z.string(), status: z.string(), failureMessages: z.array(z.string()).nullish(),
})) })) });
export type Report = z.infer<typeof reportSchema>;

export const releaseRecordSchema = z.strictObject({
  suite: z.literal("agent-path"), format: z.literal(1), commit: z.string().regex(/^[0-9a-f]{40}$/), cleanTree: z.boolean(),
  startedAt: z.iso.datetime(), finishedAt: z.iso.datetime(), node: z.string(), postgres: z.string(),
  suitePassed: z.boolean(), criticalFailures: z.int().min(0),
  cases: z.array(z.strictObject({
    id: z.string(), title: z.string(), passed: z.boolean(), tests: z.array(z.strictObject({ name: z.string(), status: z.string() })),
    guards: z.array(z.strictObject({ id: z.string(), what: z.string(), failsWithoutIt: z.array(z.strictObject({ name: z.string(), error: z.string() })) })),
  })),
});
export type ReleaseRecord = z.infer<typeof releaseRecordSchema>;

const testsOf = (report: Report | undefined, id: string) =>
  (report?.testResults ?? []).flatMap((f) => f.assertionResults).filter((t) => t.ancestorTitles[0]?.startsWith(`${id}: `));

/** Only a broken expectation proves a guard: a timeout or a lost connection fails a test too, and says nothing about it. */
const BROKEN_EXPECTATION = /^(AssertionError|Error: promise resolved)/;
/** A case passes when it has tests, all of them pass, and at least one fails without each of its guards. */
export function buildRecord(
  about: Pick<ReleaseRecord, "commit" | "cleanTree" | "startedAt" | "finishedAt" | "node" | "postgres">,
  catalog: readonly ReleaseCase[], suite: Report | undefined, withoutGuard: ReadonlyMap<string, Report>,
): ReleaseRecord {
  const cases = catalog.map((c) => {
    const tests = testsOf(suite, c.id).map((t) => ({ name: t.title, status: t.status }));
    const guards = c.guards.map(({ id, what }) => ({ id, what, failsWithoutIt: testsOf(withoutGuard.get(id), c.id).filter((t) => t.status === "failed" && BROKEN_EXPECTATION.test(t.failureMessages?.[0] ?? ""))
      .map((t) => ({ name: t.title, error: (t.failureMessages?.[0] ?? "").split("\n")[0]!.slice(0, 200) })) }));
    const passed = tests.length > 0 && tests.every((t) => t.status === "passed") && guards.length > 0 && guards.every((g) => g.failsWithoutIt.length > 0);
    return { id: c.id, title: c.title, passed, tests, guards };
  });
  return { suite: "agent-path", format: 1, ...about, suitePassed: suite?.success ?? false, criticalFailures: cases.filter((c) => !c.passed).length, cases };
}
/** Why this record does not let `commit` be promoted; empty when it does. */
export function recordProblems(input: unknown, commit: string, catalog: readonly ReleaseCase[]): string[] {
  const parsed = releaseRecordSchema.safeParse(input);
  if (!parsed.success) return ["This is not a release record of the agent path"];
  const r = parsed.data, missing = catalog.filter((c) => !r.cases.some((x) => x.id === c.id));
  return [
    ...(r.commit === commit ? [] : [`The record is of commit ${r.commit}, not of ${commit}`]),
    ...(r.cleanTree ? [] : ["The checks ran on files that were not committed"]),
    ...(r.suitePassed ? [] : ["The suite did not pass"]),
    ...(r.criticalFailures === 0 ? [] : [`Critical failures: ${r.criticalFailures}`]),
    ...r.cases.filter((c) => !c.passed).map((c) => `Failed: ${c.id}`), ...missing.map((c) => `Not checked: ${c.id}`),
  ];
}
