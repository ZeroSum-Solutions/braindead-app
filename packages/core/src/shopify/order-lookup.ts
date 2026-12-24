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
// A cancelled or failed fulfilment is not a shipment.
const VOID_STATUSES: ReadonlySet<unknown> = new Set(["CANCELLED", "ERROR", "FAILURE"]);
const VOID_DISPLAYS: ReadonlySet<unknown> = new Set(["CANCELED", "LABEL_VOIDED"]);
const shipmentStatus = (f: Record<string, unknown>): Shipment["status"] =>
  f["displayStatus"] == null ? (f["status"] === "SUCCESS" ? "shipped" : "unknown") : own(SHIPMENT, f["displayStatus"], "unknown");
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
const foundRowSchema = z.object({ id: z.string().regex(ORDER_GID), name: z.string() });

/** C-32: the order in our own words; null when Shopify's answer has no usable name or time. */
export function orderStatusOf(node: Record<string, unknown>): OrderStatus | null {
  const placed = fits(providerTime, node["createdAt"]);
  if (placed === null) return null;
  const all = listOf(node["fulfillments"]);
  const live = all.map(asObj)
    .filter((f) => f !== undefined && !VOID_STATUSES.has(f["status"]) && !VOID_DISPLAYS.has(f["displayStatus"])) as Record<string, unknown>[];
  // The read stops at one more than shown, so a void one among them can hide a live one.
  let truncated = all.length > ORDER_MAX_SHIPMENTS;
  const shipments = live.slice(0, ORDER_MAX_SHIPMENTS).map((f): Shipment => {
    const tracking = listOf(f["trackingInfo"]);
    if (tracking.length > ORDER_MAX_PARCELS) truncated = true;
    const parcels = tracking.slice(0, ORDER_MAX_PARCELS).map(asObj).map((t) => ({
      carrier: fits(trackingCarrierSchema, t?.["company"]), trackingNumber: fits(trackingNumberSchema, t?.["number"]),
      trackingUrl: fits(trackingUrlSchema, t?.["url"]),
    })).filter((p) => p.carrier !== null || p.trackingNumber !== null || p.trackingUrl !== null);
    return { status: shipmentStatus(f), parcels };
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
    // "No match" is said only on a complete answer that shows it. Anything else is undecided: a customer is never told
    // that their order was not found because an answer was cut short or made no sense.
    const page = asObj(found.data["orders"]), nodes = page?.["nodes"];
    if (!Array.isArray(nodes) || asObj(page?.["pageInfo"])?.["hasNextPage"] !== false) return { outcome: "unavailable" };
    const rows = nodes.map((n) => fits(foundRowSchema, n));
    if (rows.includes(null)) return { outcome: "unavailable" };
    // The search can be loose or ignored: only the names compared here decide.
    const same = rows.filter((n) => numberOf(n!.name) === wanted), id = same[0]?.id;
    if (id === undefined || same.length > 1) return { outcome: "not_matched" };

    const read = await ask(orderStatusQuery(), { id });
    if (read.kind === "failed") return refused(read.reason);
    const node = asObj(read.data["order"]), email = node?.["email"], orderId = ORDER_GID.exec(id)![1]!;
    if (!node || node["id"] !== id || numberOf(node["name"]) !== wanted || (email !== null && typeof email !== "string")) return { outcome: "unavailable" };
    if (fits(contactEmailInputSchema, email) !== replyEmail) return { outcome: "not_matched" };
    const order = orderStatusOf(node);
    return order ? { outcome: "matched", connectionId: conn.id, orderId, order } : { outcome: "unavailable" };
  }

  return async function orderLookup(input: OrderLookupInput, signal?: AbortSignal): Promise<Answer> {
    const started = deps.nowMs();
    let connectionId: string | null = null;
    const report = (code: string) => deps.report({ tenantId: input.tenantId, connectionId, code, ms: Math.max(0, deps.nowMs() - started) });
    const answer = async (): Promise<Answer> => {
      if (!deps.enabled) return { outcome: "off" };
      const conn = await deps.connectionOf(input.tenantId);
      connectionId = conn?.id ?? null;
      if (!conn) return { outcome: "not_connected" };
      if (conn.status !== "active") return { outcome: "needs_reconnect" };
      const out = await look(input, conn, signal);
      if (out.outcome !== "matched" && out.outcome !== "not_matched") return out;
      // A disconnect, an uninstall or another store that committed meanwhile wins over the order.
      const after = await deps.connectionOf(input.tenantId);
      if (!after || after.id !== conn.id || after.external_account_id !== conn.external_account_id) return { outcome: "not_connected" };
      return after.status === "active" ? out : { outcome: "needs_reconnect" };
    };
    // A database that fails is a line in the log too, and still an error for the caller.
    const out = await answer().catch((err: unknown) => { report("failed"); throw err; });
    report(out.outcome === "matched" || out.outcome === "not_matched" ? "answered" : out.outcome);
    return out;
  };
}
