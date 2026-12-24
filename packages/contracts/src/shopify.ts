import { z } from "zod";
import { shopDomainSchema } from "./connections.js";
import { contactEmailInputSchema } from "./crm.js";
import { actionOutSchema, httpsUrl, idSchema, instantSchema, intRange, obj, str, targetCmd } from "./primitives.js";

/** Native Shopify tier (connections.md C-21..C-33). */
export const SHOPIFY_OPERATIONS = Object.freeze([
  "open", "create_hub", "redeem_claim", "sign_in", "claim_start", "claim_status", "claim_cancel", "claim_confirm", "orders",
  "order_lookup",
] as const);
export type ShopifyOperation = (typeof SHOPIFY_OPERATIONS)[number];
export const SHOPIFY_PATH_PREFIX = "/internal/shopify/";
export const shopifyIdTokenSchema = z.string().max(4096).regex(/^[A-Za-z0-9_-]{4,2000}\.[A-Za-z0-9_-]{4,2000}\.[A-Za-z0-9_-]{4,2000}$/);
export const shopifyClaimCodeSchema = z.string().max(32)
  .transform((v) => v.replace(/[\s-]/g, "").toUpperCase()).pipe(z.string().regex(/^[A-Z2-9]{10}$/));

const idTokenBody = obj({ idToken: shopifyIdTokenSchema });
export const shopifyOpenRequestSchema = idTokenBody;
export const shopifyCreateHubRequestSchema = idTokenBody;
export const shopifySignInRequestSchema = idTokenBody;
export const shopifyOrdersRequestSchema = idTokenBody;
export const shopifyRedeemClaimRequestSchema = obj({ idToken: shopifyIdTokenSchema, code: shopifyClaimCodeSchema });
export const shopifyClaimStartRequestSchema = obj({ tenantId: idSchema, memberId: idSchema });
export const shopifyClaimStatusRequestSchema = obj({ tenantId: idSchema });
export const shopifyClaimCancelRequestSchema = obj({ tenantId: idSchema, claimId: idSchema });
export const shopifyClaimConfirmRequestSchema = obj({ tenantId: idSchema, claimId: idSchema, memberId: idSchema });

const shopSchema = obj({ domain: shopDomainSchema, name: z.string().max(300) });
export const shopifyPlanStateSchema = z.discriminatedUnion("state", [
  obj({ state: z.literal("none") }), obj({ state: z.enum(["active", "trial"]), name: z.string().max(60) }),
]);
export type ShopifyPlanState = z.infer<typeof shopifyPlanStateSchema>;
export const shopifyOpenResponseSchema = z.discriminatedUnion("outcome", [
  // Top level non-strict so rolling deploys tolerate added fields (C-29).
  z.object({
    outcome: z.literal("ok"), shop: shopSchema, plan: shopifyPlanStateSchema.optional(), planUrl: httpsUrl(500).nullable().optional(),
    link: z.discriminatedUnion("state", [
      obj({ state: z.literal("none") }),
      obj({ state: z.literal("linked"), businessName: z.string().max(300), connection: z.enum(["active", "reauthorize"]) }),
    ]),
  }),
  obj({ outcome: z.enum(["invalid_token", "unavailable", "busy", "not_supported"]) }),
]);
export const shopifyCreateHubResponseSchema = z.discriminatedUnion("outcome", [
  obj({ outcome: z.enum(["created", "relinked"]), businessName: z.string().max(300), ownerEmail: z.string().max(320) }),
  obj({
    outcome: z.enum(["already_linked", "not_owner", "email_has_hub", "store_in_use", "not_installed", "invalid_token", "unavailable"]),
  }),
]);
export type ShopifyCreateHubResponse = z.infer<typeof shopifyCreateHubResponseSchema>;
export const shopifyRedeemClaimResponseSchema = z.discriminatedUnion("outcome", [
  obj({ outcome: z.literal("redeemed"), businessName: z.string().max(300) }),
  obj({ outcome: z.enum(["invalid_code", "not_owner", "already_linked", "not_installed", "invalid_token", "unavailable"]) }),
  obj({ outcome: z.literal("locked"), retryAfterSeconds: intRange(1, 86_400) }),
]);
export type ShopifyRedeemClaimResponse = z.infer<typeof shopifyRedeemClaimResponseSchema>;
export const shopifySignInResponseSchema = z.discriminatedUnion("outcome", [
  obj({ outcome: z.literal("ok"), url: httpsUrl(4000) }),
  obj({ outcome: z.enum(["not_available", "not_owner", "invalid_token", "unavailable"]) }),
]);
export type ShopifySignInResponse = z.infer<typeof shopifySignInResponseSchema>;
export const shopifyClaimStartResponseSchema = z.discriminatedUnion("outcome", [
  obj({ outcome: z.literal("started"), claimId: idSchema, code: str(10, 16), expiresAt: instantSchema }),
  obj({ outcome: z.literal("already_connected") }),
]);
export const shopifyClaimViewSchema = obj({
  id: idSchema, status: z.enum(["open", "redeemed"]), expiresAt: instantSchema, shop: shopSchema.optional(),
});
export const shopifyClaimStatusResponseSchema = obj({ claim: shopifyClaimViewSchema.nullable() });
export const shopifyClaimCancelResponseSchema = obj({ outcome: z.enum(["cancelled", "not_found"]) });
export const shopifyClaimConfirmResponseSchema = z.discriminatedUnion("outcome", [
  obj({ outcome: z.literal("confirmed"), connectionId: idSchema }),
  obj({ outcome: z.enum(["not_redeemed", "expired", "install_gone", "store_in_use", "tenant_has_store", "not_found"]) }),
  obj({ outcome: z.literal("billing_conflict"), reason: z.string().max(64) }),
]);

/** C-30: customer-free order view; strict objects reject any customer field. */
const moneyAmount = z.string().regex(/^[0-9]{1,15}(\.[0-9]{1,6})?$/);
const summedAmount = z.string().regex(/^[0-9]{1,17}(\.[0-9]{1,6})?$/);
const currencyCode = z.string().regex(/^[A-Z]{3}$/);
export const SHOPIFY_RECENT_ORDERS_DAYS = 60;
export const SHOPIFY_RECENT_ORDERS_SHOWN = 10;
export const SHOPIFY_RECENT_ORDERS_FETCHED = 50;
export const shopifyRecentOrderSchema = obj({
  name: str(1, 100), createdAt: instantSchema,
  displayFinancialStatus: z.string().max(60).nullable(), displayFulfillmentStatus: z.string().max(60).nullable(),
  total: obj({ amount: moneyAmount, currency: currencyCode }),
});
export type ShopifyRecentOrder = z.infer<typeof shopifyRecentOrderSchema>;
export const shopifyOrdersResponseSchema = z.discriminatedUnion("outcome", [
  obj({
    outcome: z.literal("ok"), orders: z.array(shopifyRecentOrderSchema).max(SHOPIFY_RECENT_ORDERS_SHOWN),
    summary: obj({
      count: intRange(0, SHOPIFY_RECENT_ORDERS_FETCHED), total: obj({ amount: summedAmount, currency: currencyCode }).nullable(),
    }),
  }),
  obj({ outcome: z.enum(["invalid_token", "unavailable", "busy", "not_supported", "not_linked"]) }),
]);
export type ShopifyOrdersResponse = z.infer<typeof shopifyOrdersResponseSchema>;

/** C-31: how a quoted order number and an order's name are compared: one leading `#` dropped, any case. */
export const orderNumberSchema = z.string().max(80).trim().transform((v) => v.replace(/^#/, "").trim())
  .pipe(z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38}[A-Za-z0-9])?$/, "Letters, digits and hyphens, at most 40"))
  .transform((v) => v.toUpperCase());
export const ORDER_PROGRESS = Object.freeze([
  "not_shipped", "preparing", "part_shipped", "shipped", "on_hold", "scheduled", "no_shipping_needed", "unknown",
] as const);
export const SHIPMENT_STATUSES = Object.freeze([
  "preparing", "shipped", "in_transit", "out_for_delivery", "ready_for_pickup", "picked_up", "delivery_attempted", "delayed",
  "delivered", "problem", "unknown",
] as const);
export const ORDER_MAX_SHIPMENTS = 10;
export const ORDER_MAX_PARCELS = 5;
/** C-32: tracking text comes from the store's tools; anything that does not fit is dropped, never cut. */
export const trackingCarrierSchema = z.string().trim().min(1).max(60).regex(/^[^\p{C}\p{Zl}\p{Zp}]+$/u, "One line of text");
export const trackingNumberSchema = z.string().trim().regex(/^[A-Za-z0-9](?:[A-Za-z0-9 -]{0,58}[A-Za-z0-9])?$/);
export const trackingUrlSchema = httpsUrl(500).refine((v) => {
  // Zod runs this for text that is no URL too, so it must not throw.
  const u = URL.canParse(v) ? new URL(v) : null;
  return u !== null && u.username === "" && u.password === "" && !/(^|\.)myshopify\.com\.?$/i.test(u.hostname)
    && /^https:\/\/[^\s\p{C}\\"'<>]+$/iu.test(v);
}, "A public tracking link");
export const orderParcelSchema = obj({
  carrier: trackingCarrierSchema.nullable(), trackingNumber: trackingNumberSchema.nullable(), trackingUrl: trackingUrlSchema.nullable(),
});
export const orderStatusSchema = obj({
  name: str(1, 80), placedAt: instantSchema, cancelled: z.boolean(), progress: z.enum(ORDER_PROGRESS),
  shipments: z.array(obj({ status: z.enum(SHIPMENT_STATUSES), parcels: z.array(orderParcelSchema).max(ORDER_MAX_PARCELS) }))
    .max(ORDER_MAX_SHIPMENTS),
  truncated: z.boolean(),
});
export type OrderStatus = z.infer<typeof orderStatusSchema>;
/** C-31, C-32: `replyEmail` is the address the answer will be sent to, read from the CRM by the API. */
export const shopifyOrderLookupRequestSchema = obj({
  tenantId: idSchema, orderNumber: orderNumberSchema, replyEmail: contactEmailInputSchema,
});
/** Strict: `not_matched` can carry nothing, and no answer has room for the buyer's email. */
export const shopifyOrderLookupResponseSchema = z.discriminatedUnion("outcome", [
  obj({
    outcome: z.literal("matched"), connectionId: idSchema, orderId: z.string().regex(/^[0-9]{1,20}$/), order: orderStatusSchema,
  }),
  obj({ outcome: z.literal("not_matched") }),
  obj({
    outcome: z.enum(["off", "not_connected", "needs_reconnect", "permission_denied", "rate_limited", "busy", "unavailable"]),
  }),
]);
export type ShopifyOrderLookupResponse = z.infer<typeof shopifyOrderLookupResponseSchema>;

/** C-33: the drafted order reply. The stored action holds IDs, the number asked for and the outcome, never the order. */
export const ORDER_REPLY_DRAFT_ACTION = "inbox.order-reply.draft";
export const draftOrderReplyRequestSchema = obj({ contactId: idSchema, orderNumber: orderNumberSchema });
export const draftOrderReplyCommandSchema = targetCmd("inbox_reply", "replyId")(
  ORDER_REPLY_DRAFT_ACTION, obj({ replyId: idSchema, ...draftOrderReplyRequestSchema.shape }));
export const draftOrderReplyOutputSchema = actionOutSchema(obj({
  replyId: idSchema, approvalId: idSchema, matched: z.boolean(), connectionId: idSchema.nullable(), orderId: z.string().max(20).nullable(),
}));
export const SHOPIFY_EMBEDDED_ADDRESS_HEADER = "x-zs-embedded-address";
export const SHOPIFY_EMBEDDED_ADDRESS_SIGNATURE_HEADER = "x-zs-embedded-address-signature";
export const shopifyEmbeddedAddressMessage = (address: string, idToken: string) =>
  `zs-shopify-embedded-address.v1\n${address}\n${idToken}`;
export type ShopifyClaimView = z.infer<typeof shopifyClaimViewSchema>;
