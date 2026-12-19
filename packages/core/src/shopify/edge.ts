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
const EMBEDDED_LIMITS = {
  open: ["shopify-embedded", 240, 10 * MINUTE], orders: ["shopify-embedded", 240, 10 * MINUTE],
  createHub: ["shopify-create-hub", 20, HOUR], redeemClaim: ["shopify-redeem", 30, HOUR], signIn: ["shopify-sign-in", 20, HOUR],
} as const;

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
      const billing = out.outcome === "billing_conflict";
      throw new Conflict(billing ? "This business's billing cannot take the store" : "The claim cannot be confirmed",
        billing ? { reason: "billing_conflict", detail: out.reason } : { reason: out.outcome });
    },
  };
}

/** Embedded app calls; `address` is the canonical caller network address. */
export function createShopifyEmbedded(deps: EdgeDependencies, address: string) {
  const { shopify, limiter } = shopifyOf(deps);
  const limited = async <T>(op: keyof typeof EMBEDDED_LIMITS, s: AbortSignal | undefined, call: () => Promise<T>): Promise<T> => {
    const [prefix, limit, windowMs] = EMBEDDED_LIMITS[op];
    await chargeLimiter(limiter, [{ key: `${prefix}:${address}`, rule: { limit, windowMs } }], s);
    return tryConnector(call());
  };
  const bind = <K extends Exclude<keyof typeof EMBEDDED_LIMITS, "redeemClaim">>(op: K) => (idToken: string, s?: AbortSignal) =>
    limited(op, s, () => (shopify[op] as (r: { idToken: string }, sig?: AbortSignal) => Promise<Awaited<ReturnType<ShopifyPort[K]>>>)(
      { idToken }, s));
  return {
    open: bind("open"), orders: bind("orders"), createHub: bind("createHub"), signIn: bind("signIn"),
    redeemClaim: (idToken: string, code: string, s?: AbortSignal) =>
      limited("redeemClaim", s, () => shopify.redeemClaim({ idToken, code }, s)),
  };
}
export type { ShopifyPort };
