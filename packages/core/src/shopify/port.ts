// Connections C-21..C-24: signed HTTP port, local port, and worker route dispatcher for native Shopify ops.
import {
  SHOPIFY_OPERATIONS, SHOPIFY_PATH_PREFIX, shopifyClaimCancelRequestSchema, shopifyClaimCancelResponseSchema,
  shopifyClaimConfirmRequestSchema, shopifyClaimConfirmResponseSchema, shopifyClaimStartRequestSchema,
  shopifyClaimStartResponseSchema, shopifyClaimStatusRequestSchema, shopifyClaimStatusResponseSchema,
  shopifyCreateHubRequestSchema, shopifyCreateHubResponseSchema, shopifyOpenRequestSchema, shopifyOpenResponseSchema,
  shopifyOrderLookupRequestSchema, shopifyOrderLookupResponseSchema, shopifyOrdersRequestSchema, shopifyOrdersResponseSchema,
  shopifyRedeemClaimRequestSchema,
  shopifyRedeemClaimResponseSchema, shopifySignInRequestSchema, shopifySignInResponseSchema, type ShopifyOperation,
} from "@zs/contracts";
import type { z } from "zod";
import { ConnectorUnavailable, createSignedRpcCaller, dispatchRpc, type SignedPortConfig } from "../connections/shared.js";
import { signConnectorRequest } from "../connections/signing.js";
import type { ShopifyNativeWorker } from "./native-worker.js";

const RPC = {
  open: ["open", shopifyOpenRequestSchema, shopifyOpenResponseSchema],
  createHub: ["create_hub", shopifyCreateHubRequestSchema, shopifyCreateHubResponseSchema],
  redeemClaim: ["redeem_claim", shopifyRedeemClaimRequestSchema, shopifyRedeemClaimResponseSchema],
  signIn: ["sign_in", shopifySignInRequestSchema, shopifySignInResponseSchema],
  claimStart: ["claim_start", shopifyClaimStartRequestSchema, shopifyClaimStartResponseSchema],
  claimStatus: ["claim_status", shopifyClaimStatusRequestSchema, shopifyClaimStatusResponseSchema],
  claimCancel: ["claim_cancel", shopifyClaimCancelRequestSchema, shopifyClaimCancelResponseSchema],
  claimConfirm: ["claim_confirm", shopifyClaimConfirmRequestSchema, shopifyClaimConfirmResponseSchema],
  orders: ["orders", shopifyOrdersRequestSchema, shopifyOrdersResponseSchema],
  orderLookup: ["order_lookup", shopifyOrderLookupRequestSchema, shopifyOrderLookupResponseSchema],
} as const;
type Method = keyof typeof RPC;
const BY_OP = Object.fromEntries(Object.entries(RPC).map(([m, [op, req]]) => [op, { method: m as Method, req }])) as unknown as
  Record<ShopifyOperation, { method: Method; req: z.ZodType }>;
const MAX_RESPONSE_BYTES = 64 * 1024;

export type ShopifyPort = {
  [K in Method]: (r: z.infer<(typeof RPC)[K][1]>, s?: AbortSignal) => Promise<z.infer<(typeof RPC)[K][2]>>;
};
export type ShopifyWorkerOps = Pick<ShopifyNativeWorker, Method>;
export type HttpShopifyPortConfig = SignedPortConfig;

const bindPort = (
  invoke: <Out>(op: ShopifyOperation, req: unknown, schema: z.ZodType<Out>, s?: AbortSignal) => Promise<Out>,
): ShopifyPort => Object.fromEntries(
  Object.entries(RPC).map(([m, [op, , res]]) => [m, (r: unknown, s?: AbortSignal) => invoke(op, r, res as z.ZodType<unknown>, s)]),
) as unknown as ShopifyPort;

export function createHttpShopifyPort(config: HttpShopifyPortConfig): ShopifyPort {
  const call = createSignedRpcCaller(config, SHOPIFY_PATH_PREFIX, MAX_RESPONSE_BYTES, signConnectorRequest);
  return bindPort((op, req, schema, s) => call(op, req, schema, s));
}
export const isShopifyOperation = (v: string): v is ShopifyOperation => (SHOPIFY_OPERATIONS as readonly string[]).includes(v);
export const handleShopifyOperation = (
  worker: ShopifyWorkerOps, operation: ShopifyOperation, rawBody: string, signal?: AbortSignal,
): Promise<{ readonly status: 200 | 400; readonly body: unknown }> => {
  const { method, req } = BY_OP[operation];
  const run = async (d: never, s?: AbortSignal) =>
    operation === "claim_status" ? { claim: await worker.claimStatus(d) }
      : operation === "orders" ? worker.orders(d, s)
        : operation === "order_lookup" ? worker.orderLookup(d, s) : worker[method](d);
  return dispatchRpc(req, run, rawBody, signal);
};
export const createLocalShopifyPort = (worker: ShopifyWorkerOps): ShopifyPort => bindPort(async (op, req, schema, s) => {
  const out = await handleShopifyOperation(worker, op, JSON.stringify(req), s);
  if (out.status !== 200) throw new ConnectorUnavailable("status");
  return schema.parse(out.body);
});
