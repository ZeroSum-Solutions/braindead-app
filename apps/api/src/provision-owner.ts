// Owner-run provisioning of a tenant's first owner; serializes per user advisory lock then tenant membership lock.
import type { Pool } from "pg";
import { memberEmailSchema, uuidSchema, type MemberRole } from "@zs/contracts";
import { lockMembership } from "@zs/core";
import { asService, type Transaction } from "@zs/db";
import { describeError, refuser } from "./hosted.js";
import { DryRunRollback, runDryRollback, runManagedFlow, verifyClaim } from "./script-utils.js";

export interface ProvisionOwnerDeps {
  readonly service: Pool; readonly clock: { now(): Date }; readonly generateId: () => string; readonly auth: AuthAdmin;
}
export interface AuthAdmin {
  findUser(email: string): Promise<{ id: string; tenantId: string | null } | null>;
  setTenantClaim(userId: string, tenantId: string): Promise<void>;
}
export interface ProvisionOwnerInput { readonly tenantId: string; readonly email: string; readonly dryRun: boolean }
export interface MemberState { readonly memberId: string; readonly role: MemberRole; readonly userId: string | null }
export interface ProvisionOwnerSummary {
  readonly tenantId: string; readonly tenantName: string; readonly memberId: string; readonly email: string;
  readonly role: MemberRole; readonly userId: string | null;
  readonly action: "created" | "bound" | "promoted" | "claimed" | "unchanged";
  readonly tenantClaim: "present" | "set" | "would-set" | "no-user"; readonly boundUser: boolean;
  readonly before: MemberState | null; readonly activeOwnersBefore: number;
  readonly dryRun: boolean; readonly notes: readonly string[];
}
export interface ProvisionOwnerRunDeps {
  readonly input: { readonly tenantId: string; readonly email: string }; readonly target: Record<string, string>;
  readonly provision: (input: ProvisionOwnerInput) => Promise<ProvisionOwnerSummary>;
  readonly readMember: (tenantId: string, email: string) => Promise<MemberState | null>;
  readonly readTenantClaim: (userId: string) => Promise<string | null>;
  readonly checkBackup?: (path: string) => Promise<object>;
  readonly clock: { now(): Date }; readonly log: (line: string) => void; readonly logError: (line: string) => void;
}

const refuse: (reason: string) => never = refuser("provision");
const RESIGN_NOTE = "The user's tenant claim was just set: tokens issued before this run lack it, so they must sign in again (or refresh).";
const PENDING_NOTE =
  "No Supabase Auth user has this email yet: the owner is a pending member. Create the user "
  + "(Supabase dashboard > Authentication > Add user, or let them sign up), then re-run this step to bind it.";
const memberByEmail = async (tx: Transaction, tenantId: string, email: string) =>
  (await tx.query<{ id: string; user_id: string | null; role: MemberRole }>(
    "SELECT id, user_id, role::text AS role FROM tenant_members WHERE tenant_id=$1 AND email=$2", [tenantId, email])).rows[0];
const refuseOtherTenant = (found: { tenantId: string | null } | null, tenantId: string) => {
  if (found?.tenantId && found.tenantId !== tenantId)
    refuse(`that Supabase user's tenant claim already names another tenant (${found.tenantId})`);
};
const sameState = (a: MemberState | null, b: MemberState | null) =>
  a !== null && b !== null && a.memberId === b.memberId && a.role === b.role && a.userId === b.userId;

export async function readMemberByEmail(service: Pool, tenantId: string, email: string): Promise<MemberState | null> {
  const row = await asService(service, (tx) => memberByEmail(tx, tenantId, email));
  return row ? { memberId: row.id, role: row.role, userId: row.user_id } : null;
}

export async function provisionOwner(deps: ProvisionOwnerDeps, input: ProvisionOwnerInput): Promise<ProvisionOwnerSummary> {
  const tenant = uuidSchema.safeParse(input.tenantId);
  if (!tenant.success) refuse("the tenant id must be a UUID");
  const parsedEmail = memberEmailSchema.safeParse(input.email);
  if (!parsedEmail.success) refuse("the email is not a valid address");
  const [tenantId, email] = [tenant.data, parsedEmail.data];
  const found = await deps.auth.findUser(email);
  const userId = found === null ? null : uuidSchema.parse(found.id);
  refuseOtherTenant(found, tenantId);

  return runDryRollback(() => asService(deps.service, async (tx) => {
    let claimMissing = false;
    if (userId !== null) {
      await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`provision-owner:user:${userId}`]);
      const current = await deps.auth.findUser(email);
      if (current === null || current.id !== userId) refuse("the Supabase user with this email changed while provisioning; run it again");
      refuseOtherTenant(current, tenantId);
      claimMissing = current.tenantId !== tenantId;
    }
    await lockMembership(tx, tenantId, "exclusive");
    const tenantRow = (await tx.query<{ name: string }>("SELECT name FROM tenants WHERE tenant_id=$1", [tenantId])).rows[0];
    if (!tenantRow) refuse(`tenant ${tenantId} does not exist`);
    const activeOwnersBefore = Number((await tx.query<{ n: string }>(
      "SELECT count(*) AS n FROM tenant_members WHERE tenant_id=$1 AND role='owner' AND user_id IS NOT NULL", [tenantId],
    )).rows[0]!.n);
    const existing = await memberByEmail(tx, tenantId, email);
    if (userId !== null) {
      const other = (await tx.query<{ id: string }>(
        "SELECT id FROM tenant_members WHERE tenant_id=$1 AND user_id=$2 AND id IS DISTINCT FROM $3::uuid",
        [tenantId, userId, existing?.id ?? null],
      )).rows[0];
      if (other) refuse(`that Supabase user is already bound to member ${other.id} of this tenant under another email`);
    }

    const now = deps.clock.now().toISOString(), notes: string[] = [];
    let memberId: string, role: MemberRole = "owner", boundUserId = userId;
    let action: ProvisionOwnerSummary["action"], boundUser = false;
    if (!existing) {
      memberId = deps.generateId();
      await tx.query("INSERT INTO tenant_members (tenant_id,id,email,user_id,role,created_at,updated_at) VALUES ($1,$2,$3,$4,'owner',$5,$5)",
        [tenantId, memberId, email, userId, now]);
      action = "created"; boundUser = userId !== null;
      if (activeOwnersBefore > 0) notes.push(`The tenant already had ${activeOwnersBefore} active owner(s); this adds another.`);
    } else {
      memberId = existing.id;
      if (existing.user_id !== null && userId !== null && existing.user_id !== userId)
        refuse(`member ${existing.id} is bound to a different Supabase user than the one with this email`);
      if (existing.user_id !== null && userId === null)
        refuse(`member ${existing.id} is bound to user ${existing.user_id}, but no Supabase user has this email now`);
      boundUser = existing.user_id === null && userId !== null;
      boundUserId = existing.user_id ?? userId;
      let promote = false;
      if (existing.role !== "owner") {
        if (activeOwnersBefore > 0)
          refuse(`member ${existing.id} is ${existing.role} and the tenant has an active owner; an owner can change the role in the app`);
        promote = true; notes.push("The tenant had no active owner, so this member was promoted to owner.");
      }
      role = promote ? "owner" : existing.role;
      if (promote || boundUser)
        await tx.query("UPDATE tenant_members SET role=$3::public.member_role, user_id=$4, updated_at=$5 WHERE tenant_id=$1 AND id=$2",
          [tenantId, memberId, role, boundUserId, now]);
      action = promote ? "promoted" : boundUser ? "bound" : claimMissing ? "claimed" : "unchanged";
    }
    if (boundUserId === null) notes.push(PENDING_NOTE); else if (claimMissing) notes.push(RESIGN_NOTE);
    const tenantClaim = boundUserId === null ? "no-user" : !claimMissing ? "present" : input.dryRun ? "would-set" : "set";
    const result: ProvisionOwnerSummary = {
      tenantId, tenantName: tenantRow.name, memberId, email, role, userId: boundUserId, action, tenantClaim, boundUser,
      before: existing ? { memberId: existing.id, role: existing.role, userId: existing.user_id } : null,
      activeOwnersBefore, dryRun: input.dryRun, notes,
    };
    if (input.dryRun) throw new DryRunRollback(result);
    if (tenantClaim === "set") await deps.auth.setTenantClaim(boundUserId!, tenantId);
    return result;
  }));
}

export const runProvisionOwner = (
  mode: { mode: "dry-run" } | { mode: "apply"; receiptPath: string; backupPath?: string }, deps: ProvisionOwnerRunDeps,
): Promise<ProvisionOwnerSummary> =>
  runManagedFlow(mode, {
    target: deps.target, initial: { tenantId: deps.input.tenantId }, dryRunResult: "rolled back",
    checkBackup: deps.checkBackup, clock: deps.clock, log: deps.log, logError: deps.logError,
    execute: (dryRun) => deps.provision({ ...deps.input, dryRun }),
    verify: async (applied, receipt) => {
      const after = await deps.readMember(applied.tenantId, applied.email); receipt.after = after;
      if (!sameState(after, { memberId: applied.memberId, role: applied.role, userId: applied.userId }))
        throw new Error("The member row read back does not match what was applied");
      await verifyClaim(applied.userId, applied.tenantId, deps.readTenantClaim, receipt,
        "The user's tenant claim read back does not name this tenant");
    },
    finalize: async ({ receipt, phase, failure, plan, result: applied }) => {
      let committed: boolean | "unknown" = false;
      if (phase === "apply" && plan) {
        if (plan.userId !== null) {
          try { receipt.tenantClaimAfter = await deps.readTenantClaim(plan.userId); }
          catch (error) { receipt.tenantClaimAfter = `unreadable: ${describeError(error)}`; }
        }
        if (plan.action !== "unchanged" && plan.action !== "claimed") {
          try {
            const after = await deps.readMember(plan.tenantId, plan.email); receipt.after = after;
            const unchanged = plan.before === null ? after === null : sameState(after, plan.before);
            const landed = after !== null && after.role === plan.role && after.userId === plan.userId
              && (plan.action === "created" || after.memberId === plan.memberId);
            committed = unchanged ? false : landed ? true : "unknown";
          } catch (error) { receipt.after = `unreadable: ${describeError(error)}`; committed = "unknown"; }
        }
      } else if (phase === "verify" && applied) committed = applied.action !== "unchanged" && applied.action !== "claimed";
      return {
        committed,
        result: failure ? "failed" : applied!.action === "unchanged" || applied!.action === "claimed" ? applied!.action : "committed",
      };
    },
  });
