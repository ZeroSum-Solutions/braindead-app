// Connections C-22: API-side edge for native Shopify claims (owners only) and embedded calls (ID-token auth).
import { Conflict, NotFound, TenantDenied, uuidSchema, type shopifyClaimViewSchema } from "@zs/contracts";
import type { z } from "zod";
import { HOUR, MINUTE, chargeLimiter, tryConnector } from "../connections/shared.js";
import type { EdgeDependencies, Principal } from "../edge/session.js";
import { requireMember } from "../members/access.js";
import type { ShopifyPort } from "./port.js";

const shopifyOf = (deps: EdgeDependencies) => {
  if (!deps.connections?.shopify) throw new NotFound();
  return { shopify: deps.connections.shopify, limiter: deps.connections.limiter };
};

export function createShopifyClaimsSession(deps: EdgeDependencies, principal: Principal) {
  const tenantId = uuidSchema.parse(principal.tenantId), actorId = uuidSchema.parse(principal.actorId);
  /** Owners only: staff with `integrations` cannot bind a store to the business. */
  const owner = async () => {
    const cfg = shopifyOf(deps);
    const member = await deps.db.tenant(tenantId, (tx) => requireMember(tx, tenantId, actorId, "integrations"));
    if (member.role !== "owner") throw new TenantDenied();
    return { ...cfg, memberId: member.memberId };
  };
  const claimIdOf = (v: unknown) => { const id = uuidSchema.safeParse(v); if (!id.success) throw new NotFound(); return id.data; };
  return {
    async start(signal?: AbortSignal) {
      const { shopify, limiter, memberId } = await owner();
      await chargeLimiter(limiter, [{ key: `shopify-claim-start:${tenantId}`, rule: { limit: 10, windowMs: HOUR } }], signal);
      const out = await tryConnector(shopify.claimStart({ tenantId, memberId }, signal));
      if (out.outcome === "already_connected") throw new Conflict("A store is already connected", { reason: "already_connected" });
      return out;
    },
    status: async (signal?: AbortSignal): Promise<{ claim: z.infer<typeof shopifyClaimViewSchema> | null }> =>
      tryConnector((await owner()).shopify.claimStatus({ tenantId }, signal)),
    async cancel(claimId: unknown, signal?: AbortSignal): Promise<{ outcome: "cancelled" }> {
      const out = await tryConnector((await owner()).shopify.claimCancel({ tenantId, claimId: claimIdOf(claimId) }, signal));
      if (out.outcome === "not_found") throw new NotFound();
      return { outcome: "cancelled" };
    },
    async confirm(claimId: unknown, signal?: AbortSignal): Promise<{ connectionId: string }> {
      const { shopify, memberId } = await owner();
      const out = await tryConnector(shopify.claimConfirm({ tenantId, claimId: claimIdOf(claimId), memberId }, signal));
      if (out.outcome === "confirmed") return { connectionId: out.connectionId };
      if (out.outcome === "not_found") throw new NotFound();
      if (out.outcome === "billing_conflict") {
        throw new Conflict("This business's billing cannot take the store", { reason: "billing_conflict", detail: out.reason });
      }
      throw new Conflict("The claim cannot be confirmed", { reason: out.outcome });
    },
  };
}

/** Embedded app calls; `address` is the canonical caller network address. */
export function createShopifyEmbedded(deps: EdgeDependencies, address: string) {
  const { shopify, limiter } = shopifyOf(deps);
  const limited = async <T>(
    prefix: string, limit: number, windowMs: number, signal: AbortSignal | undefined, call: () => Promise<T>,
  ): Promise<T> => {
    await chargeLimiter(limiter, [{ key: `${prefix}:${address}`, rule: { limit, windowMs } }], signal);
    return tryConnector(call());
  };
  return {
    open: (idToken: string, s?: AbortSignal) => limited("shopify-embedded", 240, 10 * MINUTE, s, () => shopify.open({ idToken }, s)),
    orders: (idToken: string, s?: AbortSignal) => limited("shopify-embedded", 240, 10 * MINUTE, s, () => shopify.orders({ idToken }, s)),
    createHub: (idToken: string, s?: AbortSignal) => limited("shopify-create-hub", 20, HOUR, s, () => shopify.createHub({ idToken }, s)),
    redeemClaim: (idToken: string, code: string, s?: AbortSignal) =>
      limited("shopify-redeem", 30, HOUR, s, () => shopify.redeemClaim({ idToken, code }, s)),
    signIn: (idToken: string, s?: AbortSignal) => limited("shopify-sign-in", 20, HOUR, s, () => shopify.signIn({ idToken }, s)),
  };
}
export type { ShopifyPort };
