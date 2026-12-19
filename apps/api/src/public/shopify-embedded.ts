// Embedded Shopify app routes at /public/v1/shopify/embedded/* (connections.md C-21, C-22, C-29, C-30).
import { createHmac, timingSafeEqual } from "node:crypto";
import {
  SHOPIFY_EMBEDDED_ADDRESS_HEADER, SHOPIFY_EMBEDDED_ADDRESS_SIGNATURE_HEADER, ValidationFailed,
  shopifyClaimCodeSchema, shopifyEmbeddedAddressMessage, shopifyIdTokenSchema,
} from "@zs/contracts";
import { apiErrorBody, createShopifyEmbedded, shopifyPricingUrl, type EdgeDependencies } from "@zs/core";
import { Hono, type Context } from "hono";
import type { AppEnv } from "../app.js";
import { addressBucket, canonicalIp, createClientAddress, type ClientIpConfig } from "./client-ip.js";
import { bearerOf, CALLBACK_HEADERS, limitBody, setHeaders, socketOf } from "./http.js";

export function shopifyEmbeddedRoutes(
  config: {
    readonly clientIp?: ClientIpConfig | undefined;
    readonly shopifyAppHandle?: string | null | undefined;
    readonly addressSecret?: string | null | undefined;
  },
  requestEdge: (c: Context<AppEnv>) => EdgeDependencies,
) {
  const resolveIp = createClientAddress(config.clientIp);
  const signedAddress = (c: Context<AppEnv>, token: string): string | null => {
    const secret = config.addressSecret;
    const addr = c.req.header(SHOPIFY_EMBEDDED_ADDRESS_HEADER);
    const sig = c.req.header(SHOPIFY_EMBEDDED_ADDRESS_SIGNATURE_HEADER);
    if (!secret || !addr || !sig || addr.length > 64 || !/^[A-Za-z0-9_-]{43}$/.test(sig)) return null;
    const expected = createHmac("sha256", secret).update(shopifyEmbeddedAddressMessage(addr, token)).digest();
    const given = Buffer.from(sig, "base64url");
    return given.length === expected.length && timingSafeEqual(given, expected) ? canonicalIp(addr) : null;
  };
  const session = (c: Context<AppEnv>, token: string) =>
    createShopifyEmbedded(requestEdge(c), addressBucket(signedAddress(c, token) ?? resolveIp(socketOf(c), (n) => c.req.header(n))));
  const refused = (c: Context<AppEnv>) => c.json(apiErrorBody("Unauthorized", "Invalid session token"), 401);
  const withToken = (run: (c: Context<AppEnv>, token: string) => Promise<Response | { readonly outcome: string }>) =>
    async (c: Context<AppEnv>) => {
      const parsed = shopifyIdTokenSchema.safeParse(bearerOf(c));
      if (!parsed.success) return refused(c);
      const out = await run(c, parsed.data);
      return out instanceof Response ? out : out.outcome === "invalid_token" ? refused(c) : c.json(out);
    };

  return new Hono<AppEnv>()
    .use("*", async (c, next) => { await next(); setHeaders(c, CALLBACK_HEADERS); })
    .use("*", limitBody(2048))
    .post("/open", withToken(async (c, t) => {
      const r = await session(c, t).open(t, c.var.signal);
      return r.outcome === "ok" ? { ...r, planUrl: shopifyPricingUrl(r.shop.domain, config.shopifyAppHandle) } : r;
    }))
    .post("/orders", withToken((c, t) => session(c, t).orders(t, c.var.signal)))
    .post("/create-hub", withToken((c, t) => session(c, t).createHub(t, c.var.signal)))
    .post("/sign-in", withToken((c, t) => session(c, t).signIn(t, c.var.signal)))
    .post("/redeem-claim", withToken(async (c, t) => {
      let body: unknown;
      try { body = await c.req.json(); } catch { throw new ValidationFailed("Invalid request"); }
      const code = shopifyClaimCodeSchema.safeParse((body as { code?: unknown } | null)?.code);
      return code.success ? session(c, t).redeemClaim(t, code.data, c.var.signal) : c.json({ outcome: "invalid_code" });
    }));
}
