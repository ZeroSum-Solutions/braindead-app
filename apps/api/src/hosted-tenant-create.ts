import { parseArgs } from "node:util";
import type { HostedDatabaseTarget } from "./hosted.js";
import {
  HOSTED_MODE_OPTIONS, hostedAuthTarget, parseHostedAuth, parseHostedModeFlags, type ApplyMode, type BaseHostedDeps,
} from "./script-utils.js";
import type { SupabaseAuthAdmin } from "./supabase-auth-admin.js";
import { createTenant, readTenantState, runTenantCreate } from "./tenant-create.js";

export interface HostedTenantCreateConfig {
  readonly key: string; readonly name: string; readonly ownerEmail: string; readonly timeZone?: string;
  readonly mode: ApplyMode; readonly target: HostedDatabaseTarget; readonly serviceKey: string;
}
export interface HostedTenantCreateDeps extends BaseHostedDeps { readonly auth: SupabaseAuthAdmin; readonly generateId: () => string }

export function parseHostedTenantCreateArgs(argv: readonly string[], env: Readonly<Record<string, string | undefined>>): HostedTenantCreateConfig {
  const { values: v } = parseArgs({
    args: [...argv],
    options: { key: { type: "string" }, name: { type: "string" }, "owner-email": { type: "string" }, "time-zone": { type: "string" }, ...HOSTED_MODE_OPTIONS },
  });
  if (!v.key || !v.name || !v["owner-email"]) throw new Error("Pass --key <slug>, --name <name> and --owner-email <addr>");
  return {
    key: v.key, name: v.name, ownerEmail: v["owner-email"],
    ...(v["time-zone"] !== undefined ? { timeZone: v["time-zone"] } : {}),
    mode: parseHostedModeFlags(v), ...parseHostedAuth(env),
  };
}
export const runHostedTenantCreate = (config: HostedTenantCreateConfig, deps: HostedTenantCreateDeps) => runTenantCreate(config.mode, {
  input: { key: config.key, name: config.name, ownerEmail: config.ownerEmail, timeZone: config.timeZone },
  target: hostedAuthTarget(config.target), create: (input) => createTenant(deps, input),
  readState: (t, e) => readTenantState(deps.service, t, e), readTenantClaim: (id) => deps.auth.readTenantClaim(id),
  checkBackup: deps.checkBackup, clock: deps.clock, log: deps.log, logError: deps.logError,
});
