import { resolve } from "node:path";
import { describeHosted, type HostedDatabaseTarget } from "./hosted.js";
import { parsePlanGrantFlags, planGrant, readGrantFacts, runPlanGrant, type PlanGrantFlags } from "./plan-grant.js";
import { parseHostedTarget, type BaseHostedDeps } from "./script-utils.js";

export interface HostedPlanGrantConfig extends PlanGrantFlags { readonly target: HostedDatabaseTarget }
export type HostedPlanGrantDeps = BaseHostedDeps;

export const parseHostedPlanGrantArgs = (argv: readonly string[], env: Readonly<Record<string, string | undefined>>): HostedPlanGrantConfig => ({
  ...parsePlanGrantFlags(argv, { hosted: true, resolve }), target: parseHostedTarget(env),
});
export const runHostedPlanGrant = (config: HostedPlanGrantConfig, deps: HostedPlanGrantDeps) =>
  runPlanGrant(config.mode, {
    input: { tenantId: config.tenantId, request: config.request }, target: describeHosted(config.target),
    grant: (input) => planGrant({ service: deps.service, clock: deps.clock }, input),
    readGrant: (tenantId) => readGrantFacts(deps.service, tenantId),
    checkBackup: deps.checkBackup, clock: deps.clock, log: deps.log, logError: deps.logError,
  });
