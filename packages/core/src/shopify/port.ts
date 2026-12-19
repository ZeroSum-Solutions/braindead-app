// Connections C-21..C-24: signed HTTP port, local port, and worker route dispatcher for native Shopify ops.
import {
  SHOPIFY_OPERATIONS, SHOPIFY_PATH_PREFIX, shopifyClaimCancelRequestSchema, shopifyClaimCancelResponseSchema,
  shopifyClaimConfirmRequestSchema, shopifyClaimConfirmResponseSchema, shopifyClaimStartRequestSchema,
  shopifyClaimStartResponseSchema, shopifyClaimStatusRequestSchema, shopifyClaimStatusResponseSchema,
  shopifyCreateHubRequestSchema, shopifyCreateHubResponseSchema, shopifyOpenRequestSchema, shopifyOpenResponseSchema,
  shopifyOrdersRequestSchema, shopifyOrdersResponseSchema, shopifyRedeemClaimRequestSchema,
  shopifyRedeemClaimResponseSchema, shopifySignInRequestSchema, shopifySignInResponseSchema, type ShopifyOperation,
} from "@zs/contracts";
import type { z } from "zod";
import { ConnectorUnavailable, INVALID_BODY, createSignedRpcCaller, tryParseJson, type SignedPortConfig } from "../connections/shared.js";
import { signConnectorRequest } from "../connections/signing.js";
import type { ShopifyNativeWorker } from "./native-worker.js";

type Req<S extends z.ZodType> = z.infer<S>;
export interface ShopifyPort {
  open(r: Req<typeof shopifyOpenRequestSchema>, s?: AbortSignal): Promise<z.infer<typeof shopifyOpenResponseSchema>>;
  createHub(r: Req<typeof shopifyCreateHubRequestSchema>, s?: AbortSignal): Promise<z.infer<typeof shopifyCreateHubResponseSchema>>;
  redeemClaim(r: Req<typeof shopifyRedeemClaimRequestSchema>, s?: AbortSignal): Promise<z.infer<typeof shopifyRedeemClaimResponseSchema>>;
  signIn(r: Req<typeof shopifySignInRequestSchema>, s?: AbortSignal): Promise<z.infer<typeof shopifySignInResponseSchema>>;
  claimStart(r: Req<typeof shopifyClaimStartRequestSchema>, s?: AbortSignal): Promise<z.infer<typeof shopifyClaimStartResponseSchema>>;
  claimStatus(r: Req<typeof shopifyClaimStatusRequestSchema>, s?: AbortSignal): Promise<z.infer<typeof shopifyClaimStatusResponseSchema>>;
  claimCancel(r: Req<typeof shopifyClaimCancelRequestSchema>, s?: AbortSignal): Promise<z.infer<typeof shopifyClaimCancelResponseSchema>>;
  claimConfirm(r: Req<typeof shopifyClaimConfirmRequestSchema>, s?: AbortSignal):
    Promise<z.infer<typeof shopifyClaimConfirmResponseSchema>>;
  orders(r: Req<typeof shopifyOrdersRequestSchema>, s?: AbortSignal): Promise<z.infer<typeof shopifyOrdersResponseSchema>>;
}
export type ShopifyWorkerOps = Pick<
  ShopifyNativeWorker,
  "open" | "createHub" | "redeemClaim" | "signIn" | "claimStart" | "claimStatus" | "claimCancel" | "claimConfirm" | "orders"
>;
export type HttpShopifyPortConfig = SignedPortConfig;
const MAX_RESPONSE_BYTES = 64 * 1024;
type OpSpec = { req: z.ZodType; run: (w: ShopifyWorkerOps, d: never, s?: AbortSignal) => Promise<unknown> };
const OPS: Record<ShopifyOperation, OpSpec> = {
  open: { req: shopifyOpenRequestSchema, run: (w, d) => w.open(d) },
  create_hub: { req: shopifyCreateHubRequestSchema, run: (w, d) => w.createHub(d) },
  redeem_claim: { req: shopifyRedeemClaimRequestSchema, run: (w, d) => w.redeemClaim(d) },
  sign_in: { req: shopifySignInRequestSchema, run: (w, d) => w.signIn(d) },
  claim_start: { req: shopifyClaimStartRequestSchema, run: (w, d) => w.claimStart(d) },
  claim_status: {
    req: shopifyClaimStatusRequestSchema,
    run: async (w, d) => ({ claim: await w.claimStatus(d) }),
  },
  claim_cancel: { req: shopifyClaimCancelRequestSchema, run: (w, d) => w.claimCancel(d) },
  claim_confirm: { req: shopifyClaimConfirmRequestSchema, run: (w, d) => w.claimConfirm(d) },
  orders: { req: shopifyOrdersRequestSchema, run: (w, d, s) => w.orders(d, s) },
};
const bindPort = (
  invoke: <Out>(op: ShopifyOperation, req: unknown, schema: z.ZodType<Out>, s?: AbortSignal) => Promise<Out>,
): ShopifyPort => ({
  open: (r, s) => invoke("open", r, shopifyOpenResponseSchema, s),
  createHub: (r, s) => invoke("create_hub", r, shopifyCreateHubResponseSchema, s),
  redeemClaim: (r, s) => invoke("redeem_claim", r, shopifyRedeemClaimResponseSchema, s),
  signIn: (r, s) => invoke("sign_in", r, shopifySignInResponseSchema, s),
  claimStart: (r, s) => invoke("claim_start", r, shopifyClaimStartResponseSchema, s),
  claimStatus: (r, s) => invoke("claim_status", r, shopifyClaimStatusResponseSchema, s),
  claimCancel: (r, s) => invoke("claim_cancel", r, shopifyClaimCancelResponseSchema, s),
  claimConfirm: (r, s) => invoke("claim_confirm", r, shopifyClaimConfirmResponseSchema, s),
  orders: (r, s) => invoke("orders", r, shopifyOrdersResponseSchema, s),
});

export function createHttpShopifyPort(config: HttpShopifyPortConfig): ShopifyPort {
  const call = createSignedRpcCaller(config, SHOPIFY_PATH_PREFIX, MAX_RESPONSE_BYTES, signConnectorRequest);
  return bindPort((op, req, schema, s) => call(op, req, schema, s));
}
export const isShopifyOperation = (v: string): v is ShopifyOperation => (SHOPIFY_OPERATIONS as readonly string[]).includes(v);
export async function handleShopifyOperation(
  worker: ShopifyWorkerOps, operation: ShopifyOperation, rawBody: string, signal?: AbortSignal,
): Promise<{ readonly status: 200 | 400; readonly body: unknown }> {
  const json = tryParseJson(rawBody), spec = OPS[operation];
  const parsed = json.ok ? spec.req.safeParse(json.value) : null;
  return parsed?.success ? { status: 200, body: await spec.run(worker, parsed.data as never, signal) } : INVALID_BODY;
}
export const createLocalShopifyPort = (worker: ShopifyWorkerOps): ShopifyPort => bindPort(async (op, req, schema, s) => {
  const out = await handleShopifyOperation(worker, op, JSON.stringify(req), s);
  if (out.status !== 200) throw new ConnectorUnavailable("status");
  return schema.parse(out.body);
});
