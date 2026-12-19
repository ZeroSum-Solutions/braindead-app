import { parseArgs } from "node:util";
import { describeHosted, type HostedDatabaseTarget } from "./hosted.js";
import { provisionOwner, readMemberByEmail, runProvisionOwner } from "./provision-owner.js";
import {
  HOSTED_MODE_OPTIONS, hostedAuthAdminUrl, parseHostedAuth, parseHostedModeFlags, type ApplyMode, type BaseHostedDeps,
} from "./script-utils.js";
import type { SupabaseAuthAdmin } from "./supabase-auth-admin.js";

export interface HostedProvisionConfig {
  readonly tenantId: string; readonly email: string; readonly mode: ApplyMode;
  readonly target: HostedDatabaseTarget; readonly serviceKey: string;
}
export interface HostedProvisionDeps extends BaseHostedDeps {
  readonly auth: SupabaseAuthAdmin; readonly generateId: () => string;
}

export function parseHostedProvisionArgs(argv: readonly string[], env: Readonly<Record<string, string | undefined>>): HostedProvisionConfig {
  const { values } = parseArgs({ args: [...argv], options: { tenant: { type: "string" }, email: { type: "string" }, ...HOSTED_MODE_OPTIONS } });
  if (!values.tenant || !values.email) throw new Error("Pass --tenant <uuid> and --email <addr>");
  return { tenantId: values.tenant, email: values.email, mode: parseHostedModeFlags(values), ...parseHostedAuth(env) };
}

export const runHostedProvisionOwner = (config: HostedProvisionConfig, deps: HostedProvisionDeps) =>
  runProvisionOwner(config.mode, {
    input: { tenantId: config.tenantId, email: config.email },
    target: { ...describeHosted(config.target), authAdmin: hostedAuthAdminUrl(config.target) },
    provision: (input) => provisionOwner(deps, input),
    readMember: (tenantId, email) => readMemberByEmail(deps.service, tenantId, email),
    readTenantClaim: (userId) => deps.auth.readTenantClaim(userId),
    checkBackup: deps.checkBackup, clock: deps.clock, log: deps.log, logError: deps.logError,
  });
