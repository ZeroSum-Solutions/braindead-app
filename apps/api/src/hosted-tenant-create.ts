import { parseArgs } from "node:util";
import { describeHosted, type HostedDatabaseTarget } from "./hosted.js";
import {
  HOSTED_MODE_OPTIONS, hostedAuthAdminUrl, parseHostedAuth, parseHostedModeFlags, type ApplyMode, type BaseHostedDeps,
} from "./script-utils.js";
import type { SupabaseAuthAdmin } from "./supabase-auth-admin.js";
import { createTenant, readTenantState, runTenantCreate } from "./tenant-create.js";

export interface HostedTenantCreateConfig {
  readonly key: string; readonly name: string; readonly ownerEmail: string; readonly timeZone?: string;
  readonly mode: ApplyMode; readonly target: HostedDatabaseTarget; readonly serviceKey: string;
}
export interface HostedTenantCreateDeps extends BaseHostedDeps {
  readonly auth: SupabaseAuthAdmin; readonly generateId: () => string;
}

export function parseHostedTenantCreateArgs(argv: readonly string[], env: Readonly<Record<string, string | undefined>>): HostedTenantCreateConfig {
  const { values } = parseArgs({
    args: [...argv],
    options: { key: { type: "string" }, name: { type: "string" }, "owner-email": { type: "string" }, "time-zone": { type: "string" }, ...HOSTED_MODE_OPTIONS },
  });
  if (!values.key || !values.name || !values["owner-email"]) throw new Error("Pass --key <slug>, --name <name> and --owner-email <addr>");
  return {
    key: values.key, name: values.name, ownerEmail: values["owner-email"],
    ...(values["time-zone"] !== undefined ? { timeZone: values["time-zone"] } : {}),
    mode: parseHostedModeFlags(values), ...parseHostedAuth(env),
  };
}

export const runHostedTenantCreate = (config: HostedTenantCreateConfig, deps: HostedTenantCreateDeps) =>
  runTenantCreate(config.mode, {
    input: { key: config.key, name: config.name, ownerEmail: config.ownerEmail, timeZone: config.timeZone },
    target: { ...describeHosted(config.target), authAdmin: hostedAuthAdminUrl(config.target) },
    create: (input) => createTenant(deps, input),
    readState: (tenantId, email) => readTenantState(deps.service, tenantId, email),
    readTenantClaim: (userId) => deps.auth.readTenantClaim(userId),
    checkBackup: deps.checkBackup, clock: deps.clock, log: deps.log, logError: deps.logError,
  });
