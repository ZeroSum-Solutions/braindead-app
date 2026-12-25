// The sign-up worker (sign-up.md SU-2..SU-7): the only code that creates a signed-up user or its tenant.
import { randomBytes, randomUUID } from "node:crypto";
import { idSchema, SIGN_UP_BUSINESS_NAME } from "@zs/contracts";
import { markSelfSignup, type SignUpPort } from "@zs/core";
import { asService, type Transaction } from "@zs/db";
import type { Pool } from "pg";
import { pgCode } from "../hosted.js";
import { provisionOwner } from "../provision-owner.js";
import { AuthAdminError, type SupabaseAuthAdmin } from "../supabase-auth-admin.js";
import { createTenant, tenantIdForKey } from "../tenant-create.js";

/** SU-7: at most this many creations at once; each pins one connection for its locks. */
export const SIGN_UP_MAX_CREATIONS = 2;
export const signUpTenantKey = (userId: string) => `su-${userId}`;

/** SU-10: names the step and a code. The cause is dropped, because a refusal's text holds the address. */
export class SignUpFailed extends Error {
  constructor(readonly step: string, cause?: unknown) {
    const code = cause instanceof AuthAdminError ? cause.message : pgCode(cause);
    super(`Sign-up failed at ${step}${code ? `: ${code}` : ""}`);
    this.name = "SignUpFailed";
  }
}

export interface SignUpWorker extends SignUpPort { takeNonce(jti: string, expiresAt: Date): Promise<boolean> }

export function createSignUpWorker(deps: {
  readonly pool: Pool; readonly auth: Pick<SupabaseAuthAdmin, "findUser" | "createUser" | "setTenantClaim">;
  readonly clock: { now(): Date }; readonly generateId?: () => string;
}): SignUpWorker {
  const { pool, auth, clock, generateId = randomUUID } = deps;
  let creating = 0;
  const at = <T>(step: string, work: Promise<T>): Promise<T> =>
    work.catch((e: unknown) => { throw e instanceof SignUpFailed ? e : new SignUpFailed(step, e); });

  /** `elsewhere` also counts a tenant that another run started for this address and has not given its owner yet. */
  const readState = async (tx: Transaction, tenantId: string, userId: string, email: string) => {
    const { rows } = await tx.query<{ elsewhere: boolean; name: string | null }>(
      `SELECT EXISTS (SELECT 1 FROM tenant_members WHERE tenant_id<>$1 AND (email=$3 OR user_id=$2))
        OR EXISTS (SELECT 1 FROM tenants t WHERE t.tenant_id<>$1 AND t.provisioning_owner_email=$3
          AND NOT EXISTS (SELECT 1 FROM tenant_members m WHERE m.tenant_id=t.tenant_id)) AS elsewhere,
        (SELECT name FROM tenants WHERE tenant_id=$1) AS name`, [tenantId, userId, email]);
    return rows[0]!;
  };

  return {
    async start({ email }) {
      if (await at("find_user", auth.findUser(email)) !== null) return { accepted: true };
      try {
        await auth.createUser({ email, password: randomBytes(32).toString("base64url"), appMetadata: { origin: "sign_up" } });
      } catch (e) {
        // Another request may have made the user first, or the answer was lost (SU-4).
        if (await at("find_user", auth.findUser(email)) === null) throw new SignUpFailed("create_user", e);
      }
      return { accepted: true };
    },

    async complete({ userId, email }) {
      const key = signUpTenantKey(userId), tenantId = tenantIdForKey(key);
      // Every lookup of this run must still find the verified user, so nobody else is ever bound.
      const findUser = async (address: string) => {
        const user = await at("find_user", auth.findUser(address));
        if (user?.id !== userId) throw new SignUpFailed("user_changed");
        return user;
      };
      const claim = (await findUser(email)).tenantId;
      // A claim that is no tenant ID opens nothing, and only an operator can have written it: say so in the log, change nothing.
      if (claim !== null && !idSchema.safeParse(claim).success) throw new SignUpFailed("unusable_claim");
      if (claim !== null) return { outcome: "exists" };
      const state = await at("read_state", asService(pool, (tx) => readState(tx, tenantId, userId, email)));
      if (state.elsewhere) return { outcome: "email_in_use" };
      if (creating >= SIGN_UP_MAX_CREATIONS) throw new SignUpFailed("busy");
      creating += 1;
      try {
        const base = { service: pool, clock, generateId };
        await at("create_tenant", createTenant({ ...base, auth: { findUser, setTenantClaim: async () => undefined } },
          { key, name: state.name ?? SIGN_UP_BUSINESS_NAME, ownerEmail: email, dryRun: false },
          { onCreated: async (tx, id) => {
            // Again under the lock on the address: another run may have started a tenant for it since. The next try says so.
            if ((await readState(tx, id, userId, email)).elsewhere) throw new SignUpFailed("email_in_use");
            await markSelfSignup(tx, { tenantId: id, now: clock.now() });
          } }));
        // SU-6: the claim comes after the commit. Nobody calls `complete` for a user who has one, so it must never be early.
        await at("set_claim", provisionOwner({ ...base, auth: { findUser, setTenantClaim: (u, t) => auth.setTenantClaim(u, t) } },
          { tenantId, email, dryRun: false }));
      } finally { creating -= 1; }
      return { outcome: "created" };
    },

    takeNonce: (jti, expiresAt) => asService(pool, async (tx) => {
      await tx.query("DELETE FROM connector_request_nonces WHERE expires_at < $1", [clock.now()]);
      return (await tx.query(
        "INSERT INTO connector_request_nonces (jti, expires_at) VALUES ($1,$2) ON CONFLICT (jti) DO NOTHING", [jti, expiresAt],
      )).rowCount === 1;
    }),
  };
}
