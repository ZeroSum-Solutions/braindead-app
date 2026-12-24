// The release record (docs/requirements/release-checks.md RC-3, RC-4): what the runs showed, and the verdict that is worked out from it each time.
import { z } from "zod";
import type { Guard, ReleaseCase } from "./cases.js";

/** One run of the suite. `broken` is a test that failed because an expectation did not hold; any other failure is `failed`. */
export const runSchema = z.strictObject({
  exitCode: z.int().nullable(), interrupted: z.boolean(), strayErrors: z.int().min(0),
  tests: z.array(z.strictObject({ case: z.string(), name: z.string(), outcome: z.enum(["passed", "broken", "failed", "skipped"]) })),
});
export type Run = z.infer<typeof runSchema>;
export const releaseRecordSchema = z.strictObject({
  suite: z.literal("agent-path"), format: z.literal(2), commit: z.string().regex(/^[0-9a-f]{40}$/), cleanTree: z.boolean(),
  startedAt: z.iso.datetime(), finishedAt: z.iso.datetime(), node: z.string(), postgres: z.string(),
  criticalFailures: z.int().min(0), baseline: runSchema, withoutGuard: z.record(z.string(), runSchema),
});
export type ReleaseRecord = z.infer<typeof releaseRecordSchema>;
type Evidence = Pick<ReleaseRecord, "baseline" | "withoutGuard">;

/** The named tests ran once each, and nothing else ran. */
const wrongTests = (c: ReleaseCase, ran: Run["tests"]): string[] => [
  ...Object.keys(c.tests).filter((name) => ran.filter((t) => t.case === c.id && t.name === name).length !== 1).map((name) => `did not run once: ${name}`),
  ...ran.filter((t) => t.case !== c.id || !Object.hasOwn(c.tests, t.name)).map((t) => `is not in cases.ts: ${t.name}`),
];
/** Without the guard its own tests broke, the other tests of the case passed, and nothing else went wrong. */
function guardProblems(c: ReleaseCase, guard: Guard, run: Run | undefined): string[] {
  if (!run || run.interrupted || run.strayErrors > 0 || run.exitCode !== 1) return ["the run was cut short, or failed outside its tests"];
  const ran = run.tests.filter((t) => t.outcome !== "skipped"); // The other cases are left out of this run.
  return [...wrongTests(c, ran), ...ran.flatMap((t) => {
    const mustBreak = c.tests[t.name]?.includes(guard.id) ?? false;
    return t.outcome === (mustBreak ? "broken" : "passed") ? [] : [`${mustBreak ? (t.outcome === "passed" ? "still passes" : "failed, but no expectation broke") : "failed too"}: ${t.name}`];
  })];
}
export interface CaseVerdict { readonly id: string; readonly baseline: readonly string[]; readonly guards: readonly { readonly guard: Guard; readonly problems: readonly string[] }[] }
export const caseVerdicts = ({ baseline, withoutGuard }: Evidence, catalog: readonly ReleaseCase[]): CaseVerdict[] => catalog.map((c) => {
  const ran = baseline.tests.filter((t) => t.case === c.id);
  return { id: c.id, baseline: [...wrongTests(c, ran), ...ran.filter((t) => t.outcome !== "passed").map((t) => `did not pass: ${t.name}`)],
    guards: c.guards.map((guard) => ({ guard, problems: guardProblems(c, guard, withoutGuard[guard.id]) })) };
});
/** A case is a critical failure when one of its tests did not pass or one of its guards is not proven. */
export const criticalFailures = (evidence: Evidence, catalog: readonly ReleaseCase[]): number =>
  caseVerdicts(evidence, catalog).filter((v) => v.baseline.length > 0 || v.guards.some((g) => g.problems.length > 0)).length;

/** Why this record does not let `commit` be promoted; empty when it does. The verdict comes from the runs, never from what the record says of itself. */
export function recordProblems(input: unknown, commit: string, catalog: readonly ReleaseCase[]): string[] {
  const parsed = releaseRecordSchema.safeParse(input);
  if (!parsed.success) return ["This is not a release record of the agent path"];
  const r = parsed.data, critical = criticalFailures(r, catalog), known = new Set(catalog.flatMap((c) => c.guards.map((g) => g.id)));
  return [
    ...(r.commit === commit ? [] : [`The record is of commit ${r.commit}, not of ${commit}`]),
    ...(r.cleanTree ? [] : ["The checks ran on files that were not committed"]),
    ...(r.baseline.exitCode === 0 && !r.baseline.interrupted && r.baseline.strayErrors === 0 ? [] : ["The suite did not pass"]),
    ...r.baseline.tests.filter((t) => !catalog.some((c) => c.id === t.case)).map((t) => `Not in cases.ts: ${t.name}`),
    ...Object.keys(r.withoutGuard).filter((id) => !known.has(id)).map((id) => `Not in cases.ts: guard ${id}`),
    ...(critical === 0 ? [] : [`Critical failures: ${critical}`]),
    ...(critical === r.criticalFailures ? [] : [`The record says ${r.criticalFailures} critical failures, its runs show ${critical}`]),
    ...caseVerdicts(r, catalog).flatMap((v) => [...v.baseline.map((p) => `${v.id}: ${p}`), ...v.guards.flatMap((g) => g.problems.map((p) => `${v.id}, without ${g.guard.id}: ${p}`))]),
  ];
}
