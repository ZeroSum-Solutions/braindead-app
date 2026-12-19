// Owner-run Hub plan grant writer (plans.md PL-21..PL-24); service_role only.
import { parseArgs } from "node:util";
import type { Pool } from "pg";
import { hubPlanSchema, uuidSchema, type HubPlan } from "@zs/contracts";
import { clearPlanGrant, PLAN_GRANT_BY_MAX, PLAN_GRANT_NOTE_MAX, readPlanGrant, setPlanGrant, type PlanGrantState } from "@zs/core";
import { asService } from "@zs/db";
import { describeError, refuser } from "./hosted.js";
import { DryRunRollback, HOSTED_MODE_OPTIONS, runDryRollback, runManagedFlow } from "./script-utils.js";

export type PlanGrantRequest =
  | { readonly kind: "set"; readonly plan: HubPlan; readonly until: Date | null; readonly note: string; readonly by: string }
  | { readonly kind: "clear"; readonly by: string };
export interface PlanGrantFacts {
  readonly plan: HubPlan; readonly until: string | null; readonly note: string;
  readonly grantedAt: string; readonly grantedBy: string;
}
export interface PlanGrantSummary {
  readonly tenantId: string; readonly tenantName: string;
  readonly action: "granted" | "replaced" | "cleared" | "unchanged"; readonly by: string;
  readonly before: PlanGrantFacts | null; readonly after: PlanGrantFacts | null;
  readonly dryRun: boolean; readonly notes: readonly string[];
}
export interface PlanGrantFlags {
  readonly tenantId: string; readonly request: PlanGrantRequest;
  readonly mode: { readonly mode: "dry-run" } | { readonly mode: "apply"; readonly receiptPath: string; readonly backupPath?: string };
}
export interface PlanGrantRunDeps {
  readonly input: { readonly tenantId: string; readonly request: PlanGrantRequest };
  readonly target: Record<string, string>;
  readonly grant: (input: { readonly tenantId: string; readonly request: PlanGrantRequest; readonly dryRun: boolean }) => Promise<PlanGrantSummary>;
  readonly readGrant: (tenantId: string) => Promise<PlanGrantFacts | null>;
  readonly checkBackup?: (path: string) => Promise<object>;
  readonly clock: { now(): Date }; readonly log: (line: string) => void; readonly logError: (line: string) => void;
}

const refuse: (reason: string) => never = refuser("change a plan grant");
const facts = (s: PlanGrantState | null): PlanGrantFacts | null =>
  s === null ? null : {
    plan: s.plan, until: s.until?.toISOString() ?? null, note: s.note,
    grantedAt: s.grantedAt.toISOString(), grantedBy: s.grantedBy,
  };
const sameGrant = (a: PlanGrantFacts | null, b: PlanGrantFacts | null) =>
  a === null || b === null ? a === b : a.plan === b.plan && a.until === b.until && a.note === b.note && a.grantedBy === b.grantedBy;
const BODY_FLAGS = {
  tenant: { type: "string" }, plan: { type: "string" }, until: { type: "string" },
  note: { type: "string" }, by: { type: "string" }, clear: { type: "boolean", default: false }, ...HOSTED_MODE_OPTIONS,
} as const;

/** PL-24: date-only ends at 23:59:59.999Z; rejects rolled-over calendar dates like 2027-02-30. */
export function parseGrantUntil(value: string): Date {
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  const instant = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/.test(value);
  if (!dateOnly && !instant) refuse("--until must be a date (2027-01-31) or an instant with its offset (2027-01-31T17:00:00Z)");
  const day = value.slice(0, 10), midnight = new Date(`${day}T00:00:00.000Z`);
  if (Number.isNaN(midnight.getTime()) || midnight.toISOString().slice(0, 10) !== day) refuse("--until is not a real date");
  const date = new Date(dateOnly ? `${value}T23:59:59.999Z` : value);
  return Number.isNaN(date.getTime()) ? refuse("--until is not a real date") : date;
}

export function parsePlanGrantFlags(
  argv: readonly string[], options: { readonly hosted: boolean; readonly resolve: (path: string) => string },
): PlanGrantFlags {
  const { values: v } = parseArgs({ args: [...argv], options: BODY_FLAGS });
  const tenant = uuidSchema.safeParse(v.tenant);
  if (!tenant.success) refuse("pass --tenant <uuid>");
  const by = v.by?.trim() ?? "";
  if (!by) refuse("pass --by <name>, who is granting");
  if (by.length > PLAN_GRANT_BY_MAX) refuse(`--by is at most ${PLAN_GRANT_BY_MAX} characters`);
  let request: PlanGrantRequest;
  if (v.clear) {
    if (v.plan !== undefined || v.until !== undefined || v.note !== undefined) refuse("--clear goes with --tenant and --by only");
    request = { kind: "clear", by };
  } else {
    const plan = hubPlanSchema.safeParse(v.plan);
    if (!plan.success) refuse("pass --plan solo, studio or pro");
    const note = v.note?.trim() ?? "";
    if (note.length < 1 || note.length > PLAN_GRANT_NOTE_MAX) refuse(`pass --note <text>, 1 to ${PLAN_GRANT_NOTE_MAX} characters`);
    request = { kind: "set", plan: plan.data, until: v.until === undefined ? null : parseGrantUntil(v.until), note, by };
  }
  if (v["dry-run"] === v.apply) refuse("pass exactly one of --dry-run or --apply");
  if (v["dry-run"] && (v.backup !== undefined || v.receipt !== undefined)) refuse("--backup and --receipt go with --apply only");
  if (v.apply) {
    if (!v.receipt || (options.hosted && !v.backup))
      refuse(options.hosted ? "--apply needs --backup <file> and --receipt <file>" : "--apply needs --receipt <file>");
    if (!options.hosted && v.backup !== undefined) refuse("--backup goes with the hosted script only");
  }
  return {
    tenantId: tenant.data, request,
    mode: v.apply
      ? { mode: "apply", receiptPath: options.resolve(v.receipt!), ...(options.hosted ? { backupPath: options.resolve(v.backup!) } : {}) }
      : { mode: "dry-run" },
  };
}

export const readGrantFacts = async (service: Pool, tenantId: string): Promise<PlanGrantFacts | null> =>
  facts(await asService(service, (tx) => readPlanGrant(tx, tenantId)));

export async function planGrant(
  deps: { readonly service: Pool; readonly clock: { now(): Date } },
  input: { readonly tenantId: string; readonly request: PlanGrantRequest; readonly dryRun: boolean },
): Promise<PlanGrantSummary> {
  const tenant = uuidSchema.safeParse(input.tenantId);
  if (!tenant.success) refuse("the tenant id must be a UUID");
  const tenantId = tenant.data;
  return runDryRollback(() => asService(deps.service, async (tx) => {
    const row = (await tx.query<{ name: string }>("SELECT name FROM tenants WHERE tenant_id=$1", [tenantId])).rows[0];
    if (!row) refuse(`tenant ${tenantId} does not exist`);
    const now = deps.clock.now();
    const change = input.request.kind === "clear"
      ? await clearPlanGrant(tx, { tenantId, now })
      : await setPlanGrant(tx, { tenantId, plan: input.request.plan, until: input.request.until, note: input.request.note, by: input.request.by, now });
    const action = input.request.kind === "clear"
      ? (change.before === null ? "unchanged" : "cleared") : (change.before === null ? "granted" : "replaced");
    const summary: PlanGrantSummary = {
      tenantId, tenantName: row.name, action, by: input.request.by, before: facts(change.before), after: facts(change.after),
      dryRun: input.dryRun, notes: action === "unchanged" ? ["The tenant has no grant; nothing changed."] : [],
    };
    if (input.dryRun) throw new DryRunRollback(summary);
    return summary;
  }));
}

export const runPlanGrant = (mode: PlanGrantFlags["mode"], deps: PlanGrantRunDeps): Promise<PlanGrantSummary> =>
  runManagedFlow(mode, {
    target: deps.target, initial: { tenantId: deps.input.tenantId, by: deps.input.request.by }, dryRunResult: "rolled back",
    checkBackup: deps.checkBackup, clock: deps.clock, log: deps.log, logError: deps.logError,
    execute: (dryRun) => deps.grant({ ...deps.input, dryRun }),
    verify: async (applied, receipt) => {
      const after = await deps.readGrant(applied.tenantId);
      receipt.after = after;
      if (!sameGrant(after, applied.after)) throw new Error("The grant read back does not match what was applied");
    },
    finalize: async ({ receipt, phase, failure, plan, result: applied }) => {
      let committed: boolean | "unknown" = false;
      if (phase === "apply" && plan && plan.action !== "unchanged") {
        try {
          const after = await deps.readGrant(plan.tenantId); receipt.after = after;
          committed = JSON.stringify(after) === JSON.stringify(plan.before) ? false : sameGrant(after, plan.after) ? true : "unknown";
        } catch (error) { receipt.after = `unreadable: ${describeError(error)}`; committed = "unknown"; }
      } else if (phase === "verify" && applied) committed = applied.action !== "unchanged";
      return { committed, result: failure ? "failed" : applied!.action === "unchanged" ? "unchanged" : "committed" };
    },
  });
