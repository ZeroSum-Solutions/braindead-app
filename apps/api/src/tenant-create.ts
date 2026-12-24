// Owner-run tenant creation (IT-9): serialized on session advisory locks (email then key) across both phases.
import type { Pool } from "pg";
import { bookingTimeZoneSchema, memberEmailSchema } from "@zs/contracts";
import { derivedId } from "@zs/core";
import { asService, type Transaction } from "@zs/db";
import { pgCode, refuser } from "./hosted.js";
import { provisionOwner, type ProvisionOwnerDeps, type ProvisionOwnerSummary } from "./provision-owner.js";
import { qOne, qRows, readMemberRow, readProfileZone, readTenantName, refuseAll, runManagedFlow, verifyClaim } from "./script-utils.js";

export const TENANT_KEY_PATTERN = /^[a-z0-9][a-z0-9-]{2,39}$/;
export const tenantIdForKey = (key: string): string => derivedId("tenant", key);

export interface TenantCreateInput {
  readonly key: string; readonly name: string; readonly ownerEmail: string;
  readonly timeZone?: string | undefined; readonly dryRun: boolean;
}
export interface TenantCreateSummary {
  readonly tenantId: string; readonly key: string; readonly name: string; readonly ownerEmail: string;
  readonly timeZone: string | null; readonly tenant: "created" | "unchanged" | "would-create";
  readonly timeZoneStep: "set" | "unchanged" | "would-set" | "none";
  readonly owner: { readonly kind: "provisioned"; readonly summary: ProvisionOwnerSummary }
    | { readonly kind: "would-provision"; readonly email: string; readonly userExists: boolean };
  readonly dryRun: boolean; readonly notes: readonly string[];
}
export interface TenantCreateRunDeps {
  readonly input: Omit<TenantCreateInput, "dryRun">; readonly target: Record<string, string>;
  readonly create: (input: TenantCreateInput) => Promise<TenantCreateSummary>;
  readonly readState: (tenantId: string, email: string) => Promise<Awaited<ReturnType<typeof readTenantState>>>;
  readonly readTenantClaim: (userId: string) => Promise<string | null>;
  readonly checkBackup?: (path: string) => Promise<object>;
  readonly clock: { now(): Date }; readonly log: (line: string) => void; readonly logError: (line: string) => void;
}

const refuse: (reason: string) => never = refuser("create the tenant");
interface Checked { readonly tenantId: string; readonly key: string; readonly name: string; readonly email: string; readonly timeZone: string | null }
interface Existing {
  readonly tenantName: string | null; readonly intendedOwner: string | null; readonly zone: string | null;
  readonly ownerEmails: readonly string[]; readonly elsewhere: readonly { tenantId: string; role: string }[];
}

export function checkTenantCreateInput(input: TenantCreateInput): Checked {
  if (!TENANT_KEY_PATTERN.test(input.key)) refuse("--key must match ^[a-z0-9][a-z0-9-]{2,39}$");
  const name = input.name.trim();
  if (name.length < 1 || [...name].length > 120 || name !== input.name) refuse("--name must be 1 to 120 characters with no outer spaces");
  const email = memberEmailSchema.safeParse(input.ownerEmail);
  if (!email.success) refuse("--owner-email is not a valid address");
  const timeZone = input.timeZone ?? null;
  if (timeZone !== null && !bookingTimeZoneSchema.safeParse(timeZone).success) refuse("--time-zone is not an IANA time zone name");
  return { tenantId: tenantIdForKey(input.key), key: input.key, name, email: email.data, timeZone };
}

async function readExisting(tx: Transaction, input: Checked): Promise<Existing> {
  if (input.timeZone !== null && (await tx.query("SELECT 1 FROM pg_catalog.pg_timezone_names WHERE name=$1", [input.timeZone])).rowCount !== 1)
    refuse(`${input.timeZone} is not a time zone PostgreSQL knows`);
  const tenant = await qOne<{ name: string; owner: string | null }>(
    tx, "SELECT name, provisioning_owner_email AS owner FROM tenants WHERE tenant_id=$1", [input.tenantId]);
  const zone = await readProfileZone(tx, input.tenantId);
  const owners = await qRows<{ email: string }>(
    tx, "SELECT email FROM tenant_members WHERE tenant_id=$1 AND role='owner' ORDER BY email", [input.tenantId]);
  const elsewhere = await qRows<{ tenant_id: string; role: string }>(
    tx, "SELECT tenant_id, role::text AS role FROM tenant_members WHERE email=$1 AND tenant_id<>$2 ORDER BY tenant_id",
    [input.email, input.tenantId]);
  return {
    tenantName: tenant?.name ?? null, intendedOwner: tenant?.owner ?? null, zone,
    ownerEmails: owners.map((r) => r.email), elsewhere: elsewhere.map((r) => ({ tenantId: r.tenant_id, role: r.role })),
  };
}

function refuseUnsafe(input: Checked, existing: Existing, found: { tenantId: string | null } | null): void {
  const other = existing.elsewhere[0], has = existing.tenantName !== null;
  refuseAll(refuse, [
    [Boolean(found?.tenantId && found.tenantId !== input.tenantId),
      `the owner's user already holds the tenant claim of tenant ${found?.tenantId}; `
      + "one tenant claim per user, so use another owner email"],
    [Boolean(other),
      `${input.email} is already a ${other?.role} of tenant ${other?.tenantId}; one tenant claim per user, so use another owner email`],
    [has && existing.tenantName !== input.name,
      `tenant ${input.key} exists with another name (${existing.tenantName})`],
    [has && existing.intendedOwner !== null && existing.intendedOwner !== input.email,
      `tenant ${input.key} was started for another owner email`],
    [has && existing.ownerEmails.length > 0 && !existing.ownerEmails.includes(input.email),
      `tenant ${input.key} already has another owner email`],
    [has && input.timeZone !== null && existing.zone !== null && existing.zone !== input.timeZone,
      `tenant ${input.key} has another time zone (${existing.zone})`],
  ]);
}

const LOCKS_ANSWER_MS = 2000;
/** A connection that says nothing counts as lost. Without a limit a dead one would hold up the transaction that asked. */
async function answered(query: Promise<unknown>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("The lock connection does not answer")), LOCKS_ANSWER_MS);
  });
  try { await Promise.race([query, late]); } finally { clearTimeout(timer); }
}

/**
 * Holds session advisory locks on one dedicated connection, and destroys it when it is lost or cannot be unlocked.
 * `work` gets a check to call before each write: it throws once the locks are gone. It asks the connection itself,
 * because the driver may hear of the loss only later.
 */
export async function withSessionLocks<T>(
  pool: Pool, names: readonly string[], work: (checkLocks: () => Promise<void>) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let clean = false, lost: Error | undefined;
  // The connection idles while the work runs. pg-pool does not listen on it then, and an unheard error ends the process.
  const onLost = (error: Error) => { lost ??= error; };
  client.on("error", onLost);
  try {
    await client.query("SELECT set_config('lock_timeout', $1, false)", ["30s"]);
    for (const name of names) {
      try { await client.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [name]); } catch (error) {
        if (pgCode(error) === "55P03") refuse("another tenant:create for this key or owner email is still running; try again in a minute");
        throw error;
      }
    }
    const result = await work(async () => {
      if (lost === undefined) try { await answered(client.query("SELECT 1")); } catch (error) { lost ??= error as Error; }
      if (lost) throw lost;
    });
    // Without the locks nothing stopped another run, so the caller must look again.
    if (lost) throw lost;
    return result;
  } finally {
    if (lost === undefined) try {
      await answered(client.query("SELECT pg_advisory_unlock_all(); RESET lock_timeout")); clean = true;
    } catch { /* destroy client so session locks are dropped */ }
    client.off("error", onLost);
    client.release(!clean || lost !== undefined);
  }
}

export interface TenantCreateHooks {
  readonly createOwnerUser?: () => Promise<void>;
  /** Runs in the transaction that inserts the tenant, and only when it is inserted (sign-up.md SU-6). */
  readonly onCreated?: (tx: Transaction, tenantId: string) => Promise<void>;
}
export async function createTenant(
  deps: ProvisionOwnerDeps, raw: TenantCreateInput, hooks: TenantCreateHooks = {},
): Promise<TenantCreateSummary> {
  const input = checkTenantCreateInput(raw);
  return raw.dryRun ? execute(deps, input, true)
    : withSessionLocks(deps.service, [`tenant-create:email:${input.email}`, `tenant-create:key:${input.tenantId}`],
      (checkLocks) => execute({ ...deps, checkLocks }, input, false, hooks));
}

async function execute(
  deps: ProvisionOwnerDeps, input: Checked, dryRun: boolean, hooks: TenantCreateHooks = {},
): Promise<TenantCreateSummary> {
  let found = await deps.auth.findUser(input.email);
  if (!dryRun && hooks.createOwnerUser) {
    await asService(deps.service, async (tx) => refuseUnsafe(input, await readExisting(tx, input), found));
    if (found === null) { await hooks.createOwnerUser(); found = await deps.auth.findUser(input.email); }
  }
  const phase1 = await asService(deps.service, async (tx) => {
    const existing = await readExisting(tx, input);
    refuseUnsafe(input, existing, found);
    const tenant: TenantCreateSummary["tenant"] = existing.tenantName !== null ? "unchanged" : dryRun ? "would-create" : "created";
    const timeZoneStep: TenantCreateSummary["timeZoneStep"] = input.timeZone === null
      ? "none" : existing.zone === input.timeZone ? "unchanged" : dryRun ? "would-set" : "set";
    if (!dryRun) {
      await deps.checkLocks?.();
      if (tenant === "created") {
        await tx.query("INSERT INTO tenants (tenant_id,name,provisioning_owner_email) VALUES ($1,$2,$3)", [input.tenantId, input.name, input.email]);
        await hooks.onCreated?.(tx, input.tenantId);
      } else if (existing.intendedOwner === null)
        await tx.query("UPDATE tenants SET provisioning_owner_email=$2 WHERE tenant_id=$1 AND provisioning_owner_email IS NULL",
          [input.tenantId, input.email]);
      if (timeZoneStep === "set") {
        const updated = await tx.query("UPDATE business_profiles SET time_zone=$2, revision=revision+1, updated_at=$3 WHERE tenant_id=$1",
          [input.tenantId, input.timeZone, deps.clock.now().toISOString()]);
        if (updated.rowCount !== 1) refuse(`tenant ${input.key} has no business profile to set the time zone on`);
      }
    }
    return { existing, tenant, timeZoneStep };
  });
  const owner: TenantCreateSummary["owner"] = phase1.tenant === "would-create"
    ? { kind: "would-provision", email: input.email, userExists: found !== null }
    : { kind: "provisioned", summary: await provisionOwner(deps, { tenantId: input.tenantId, email: input.email, dryRun }) };
  return {
    tenantId: input.tenantId, key: input.key, name: input.name, ownerEmail: input.email,
    timeZone: input.timeZone ?? phase1.existing.zone, tenant: phase1.tenant, timeZoneStep: phase1.timeZoneStep, owner, dryRun, notes: [],
  };
}

export const readTenantState = (service: Pool, tenantId: string, email: string) => asService(service, async (tx) => ({
  name: (await readTenantName(tx, tenantId))?.name ?? null,
  timeZone: await readProfileZone(tx, tenantId),
  owner: (await readMemberRow(tx, tenantId, email)) ?? null,
}));

export const runTenantCreate = (
  mode: { mode: "dry-run" } | { mode: "apply"; receiptPath?: string; backupPath?: string }, deps: TenantCreateRunDeps,
): Promise<TenantCreateSummary> =>
  runManagedFlow(mode, {
    target: deps.target, initial: { key: deps.input.key }, dryRunResult: "nothing written",
    checkBackup: deps.checkBackup, clock: deps.clock, log: deps.log, logError: deps.logError,
    execute: (dryRun) => deps.create({ ...deps.input, dryRun }),
    verify: async (applied, receipt) => {
      const after = await deps.readState(applied.tenantId, applied.ownerEmail); receipt.after = after;
      if (after.name !== applied.name || after.owner === null || after.owner.role !== "owner"
        || (applied.timeZone !== null && after.timeZone !== applied.timeZone))
        throw new Error("The tenant read back does not match what was applied");
      const userId = applied.owner.kind === "provisioned" ? applied.owner.summary.userId : null;
      await verifyClaim(userId, applied.tenantId, deps.readTenantClaim, receipt,
        "The owner's tenant claim read back does not name this tenant");
    },
    finalize: async ({ phase, failure }) => {
      let committed: boolean | "unknown" = false;
      if (phase === "apply" || phase === "verify") {
        try { committed = (await deps.readState(deps.input.key ? tenantIdForKey(deps.input.key) : "", deps.input.ownerEmail)).name !== null; }
        catch { committed = "unknown"; }
      }
      return { committed, result: failure ? "failed" : "done" };
    },
    onDone: (applied) => deps.log(JSON.stringify({
      result: "done", ...applied, ...(mode.mode === "apply" && mode.receiptPath ? { receipt: mode.receiptPath } : {}),
    }, null, 2)),
  });
