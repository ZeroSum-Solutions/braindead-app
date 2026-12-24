// Connections C-31, C-32: finds one order by the number a customer quoted and answers only when the reply address
// is the order's buyer email. The buyer email never leaves this file: no answer, report or error carries it.
import {
  ORDER_MAX_PARCELS, ORDER_MAX_SHIPMENTS, contactEmailInputSchema, orderNumberSchema, orderStatusSchema,
  trackingCarrierSchema, trackingNumberSchema, trackingUrlSchema,
  type OrderStatus, type ShopifyOrderLookupResponse,
} from "@zs/contracts";
import { z } from "zod";
import { asObj } from "../common.js";
import type { ShopifyClient, ShopifyFailure } from "./client.js";
import { FIND_ORDER_FIRST, findOrderQuery, findOrderSearch, orderStatusQuery } from "./orders.js";

type Progress = OrderStatus["progress"];
type Shipment = OrderStatus["shipments"][number];
const PROGRESS: Readonly<Record<string, Progress>> = Object.freeze({
  UNFULFILLED: "not_shipped", REQUEST_DECLINED: "not_shipped", OPEN: "not_shipped", IN_PROGRESS: "preparing", PENDING_FULFILLMENT: "preparing",
  PARTIALLY_FULFILLED: "part_shipped", FULFILLED: "shipped", ON_HOLD: "on_hold", SCHEDULED: "scheduled",
  FULFILLMENT_NOT_REQUIRED: "no_shipping_needed",
});
const SHIPMENT: Readonly<Record<string, Shipment["status"]>> = Object.freeze({
  LABEL_PRINTED: "preparing", LABEL_PURCHASED: "preparing", SUBMITTED: "preparing", CONFIRMED: "preparing",
  FULFILLED: "shipped", MARKED_AS_FULFILLED: "shipped", CARRIER_PICKED_UP: "in_transit", IN_TRANSIT: "in_transit",
  OUT_FOR_DELIVERY: "out_for_delivery", READY_FOR_PICKUP: "ready_for_pickup", PICKED_UP: "picked_up",
  ATTEMPTED_DELIVERY: "delivery_attempted", DELAYED: "delayed", DELIVERED: "delivered", NOT_DELIVERED: "problem", FAILURE: "problem",
});
const VOID_SHIPMENTS: ReadonlySet<unknown> = new Set(["CANCELED", "LABEL_VOIDED"]);
const own = <T>(map: Readonly<Record<string, T>>, key: unknown, fallback: T): T =>
  typeof key === "string" && Object.hasOwn(map, key) ? map[key]! : fallback;
const fits = <T>(schema: z.ZodType<T>, value: unknown): T | null => {
  const p = schema.safeParse(value);
  return p.success ? p.data : null;
};
const listOf = (v: unknown): readonly unknown[] => (Array.isArray(v) ? v : []);
const numberOf = (v: unknown) => fits(orderNumberSchema, v);
const providerTime = z.iso.datetime({ offset: true });
const ORDER_GID = /^gid:\/\/shopify\/Order\/([0-9]{1,20})$/;

/** C-32: the order in our own words; null when Shopify's answer has no usable name or time. */
export function orderStatusOf(node: Record<string, unknown>): OrderStatus | null {
  const placed = fits(providerTime, node["createdAt"]);
  if (placed === null) return null;
  // A cancelled or failed fulfilment is not a shipment.
  const live = listOf(node["fulfillments"]).map(asObj)
    .filter((f) => f !== undefined && f["status"] === "SUCCESS" && !VOID_SHIPMENTS.has(f["displayStatus"])) as Record<string, unknown>[];
  let truncated = live.length > ORDER_MAX_SHIPMENTS || listOf(node["fulfillments"]).length > ORDER_MAX_SHIPMENTS;
  const shipments = live.slice(0, ORDER_MAX_SHIPMENTS).map((f): Shipment => {
    const tracking = listOf(f["trackingInfo"]);
    if (tracking.length > ORDER_MAX_PARCELS) truncated = true;
    const parcels = tracking.slice(0, ORDER_MAX_PARCELS).map(asObj).map((t) => ({
      carrier: fits(trackingCarrierSchema, t?.["company"]), trackingNumber: fits(trackingNumberSchema, t?.["number"]),
      trackingUrl: fits(trackingUrlSchema, t?.["url"]),
    })).filter((p) => p.carrier !== null || p.trackingNumber !== null || p.trackingUrl !== null);
    return { status: f["displayStatus"] == null ? "shipped" : own(SHIPMENT, f["displayStatus"], "unknown"), parcels };
  });
  return fits(orderStatusSchema, {
    name: node["name"], placedAt: new Date(placed).toISOString(), cancelled: node["cancelledAt"] != null,
    progress: own(PROGRESS, node["displayFulfillmentStatus"], "unknown"), shipments, truncated,
  });
}

export interface LookupConnection {
  readonly id: string; readonly status: "active" | "reauthorize"; readonly external_account_id: string; readonly account_domain: string;
}
export type LookupAccess<Row> =
  | { readonly kind: "ok"; readonly row: Row; readonly token: string } | { readonly kind: "none" | "reauth" | "unavailable" | "busy" };
export interface OrderLookupDeps<Row extends { readonly shop_id: string }> {
  readonly enabled: boolean; readonly graphql: ShopifyClient["graphql"];
  /** The tenant's live native Shopify connection, read by tenant. */
  readonly connectionOf: (tenantId: string) => Promise<LookupConnection | null>;
  readonly access: (domain: string, signal?: AbortSignal) => Promise<LookupAccess<Row>>;
  readonly needsReauth: (row: Row) => Promise<boolean>;
  readonly nowMs: () => number;
  readonly report: (event: { tenantId: string; connectionId: string | null; code: string; ms: number }) => void;
}
export interface OrderLookupInput { readonly tenantId: string; readonly orderNumber: string; readonly replyEmail: string }

export function createOrderLookup<Row extends { readonly shop_id: string }>(deps: OrderLookupDeps<Row>) {
  type Answer = ShopifyOrderLookupResponse;
  async function look(input: OrderLookupInput, conn: LookupConnection, signal?: AbortSignal): Promise<Answer> {
    const access = await deps.access(conn.account_domain, signal);
    if (access.kind === "none") return { outcome: "not_connected" };
    if (access.kind === "reauth") return { outcome: "needs_reconnect" };
    if (access.kind !== "ok") return { outcome: access.kind };
    if (access.row.shop_id !== conn.external_account_id) return { outcome: "unavailable" };
    const refused = async (reason: ShopifyFailure): Promise<Answer> => {
      if (reason === "unauthorized" || reason === "invalid_grant")
        return { outcome: (await deps.needsReauth(access.row)) ? "needs_reconnect" : "unavailable" };
      return { outcome: reason === "forbidden" ? "permission_denied" : reason === "rate_limited" ? "rate_limited" : "unavailable" };
    };
    const ask = (query: string, variables: Record<string, unknown>) =>
      deps.graphql(conn.account_domain, access.token, query, variables, signal);

    const wanted = numberOf(input.orderNumber), replyEmail = fits(contactEmailInputSchema, input.replyEmail);
    if (wanted === null || replyEmail === null) return { outcome: "not_matched" };
    const found = await ask(findOrderQuery(), { first: FIND_ORDER_FIRST, query: findOrderSearch(wanted) });
    if (found.kind === "failed") return refused(found.reason);
    const nodes = asObj(found.data["orders"])?.["nodes"];
    if (!Array.isArray(nodes)) return { outcome: "unavailable" };
    // The search can be loose or ignored: only the names compared here decide.
    const same = nodes.map(asObj).filter((n) => numberOf(n?.["name"]) === wanted);
    const id = same.length === 1 ? same[0]!["id"] : undefined, orderId = typeof id === "string" ? ORDER_GID.exec(id)?.[1] : undefined;
    if (orderId === undefined) return { outcome: "not_matched" };

    const read = await ask(orderStatusQuery(), { id });
    if (read.kind === "failed") return refused(read.reason);
    const node = asObj(read.data["order"]);
    if (!node || node["id"] !== id || numberOf(node["name"]) !== wanted) return { outcome: "not_matched" };
    if (fits(contactEmailInputSchema, node["email"]) !== replyEmail) return { outcome: "not_matched" };
    const order = orderStatusOf(node);
    return order ? { outcome: "matched", connectionId: conn.id, orderId, order } : { outcome: "unavailable" };
  }

  return async function orderLookup(input: OrderLookupInput, signal?: AbortSignal): Promise<Answer> {
    const started = deps.nowMs(), conn = deps.enabled ? await deps.connectionOf(input.tenantId) : null;
    const answer = async (): Promise<Answer> => {
      if (!deps.enabled) return { outcome: "off" };
      if (!conn) return { outcome: "not_connected" };
      if (conn.status !== "active") return { outcome: "needs_reconnect" };
      const out = await look(input, conn, signal);
      if (out.outcome !== "matched" && out.outcome !== "not_matched") return out;
      // A disconnect, an uninstall or another store that committed meanwhile wins over the order.
      const after = await deps.connectionOf(input.tenantId);
      if (!after || after.id !== conn.id || after.external_account_id !== conn.external_account_id) return { outcome: "not_connected" };
      return after.status === "active" ? out : { outcome: "needs_reconnect" };
    };
    const out = await answer();
    const decided = out.outcome === "matched" || out.outcome === "not_matched";
    deps.report({
      tenantId: input.tenantId, connectionId: conn?.id ?? null, code: decided ? "answered" : out.outcome,
      ms: Math.max(0, deps.nowMs() - started),
    });
    return out;
  };
}
