// Native Shopify hub adapter for the connections worker (connections.md C-21, C-22, plans.md PL-27).
import { randomBytes, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { markSelfSignup, type HubPort } from "@zs/core";
import { asService } from "@zs/db";
import { checkTenantCreateInput, createTenant, tenantIdForKey } from "../tenant-create.js";
import type { SupabaseAuthAdmin } from "../supabase-auth-admin.js";

export function createShopifyHub(deps: {
  readonly pool: Pool;
  readonly auth: SupabaseAuthAdmin;
  readonly clock: { now(): Date };
  readonly signInUrl: string;
  readonly generateId?: () => string;
  readonly report?: (event: { readonly kind: "hub_error"; readonly step: string }) => void;
}): HubPort {
  const generateId = deps.generateId ?? randomUUID;
  return {
    async createHub(input) {
      const tenantId = tenantIdForKey(input.key);
      let step = "check_input";
      try {
        // Validate raw address before any Auth call so non-ASCII case folding cannot alias an ASCII email.
        const email = checkTenantCreateInput({
          key: input.key, name: input.name, ownerEmail: input.ownerEmail, dryRun: false,
        }).email;
        step = "find_user";
        const found = await deps.auth.findUser(email);
        if (found?.tenantId && found.tenantId !== tenantId) return { kind: "email_has_hub" };
        step = "read_state";
        const state = await asService(deps.pool, async (tx) => ({
          elsewhere: (await tx.query(
            "SELECT 1 FROM tenant_members WHERE lower(email)=$1 AND tenant_id<>$2 LIMIT 1", [email, tenantId],
          )).rowCount ?? 0,
          name: (await tx.query<{ name: string }>("SELECT name FROM tenants WHERE tenant_id=$1", [tenantId])).rows[0]?.name ?? null,
        }));
        if (state.elsewhere > 0) return { kind: "email_has_hub" };
        step = "create_tenant";
        const name = state.name ?? input.name;
        await createTenant(
          { service: deps.pool, clock: deps.clock, generateId, auth: deps.auth },
          { key: input.key, name, ownerEmail: email, dryRun: false },
          { createOwnerUser: async () => {
            step = "create_user";
            await deps.auth.createUser({ email, password: randomBytes(32).toString("base64url") });
            step = "create_tenant";
          } },
        );
        step = "mark_free";
        await asService(deps.pool, (tx) => markSelfSignup(tx, { tenantId, now: deps.clock.now() }));
        return { kind: "ok", tenantId, name };
      } catch {
        deps.report?.({ kind: "hub_error", step });
        return { kind: "failed" };
      }
    },
    signInLink: (email) => deps.auth.generateLink({ email: email.trim().toLowerCase(), confirmUrl: deps.signInUrl }).catch(() => null),
  };
}
