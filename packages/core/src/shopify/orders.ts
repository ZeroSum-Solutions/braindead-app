// Connections C-23: Admin GraphQL order queries (no `customer`, cost-sized <= 1,000 pts) & REST shaping (C-6).
import { ORDER_MAX_PARCELS, ORDER_MAX_SHIPMENTS } from "@zs/contracts";
import { asObj } from "../common.js";

export const SHOPIFY_MAX_QUERY_COST = 1000, GET_ORDER_LINE_ITEMS = 50;
// Cost model: order node 7 (order + 3 money bags x2), lineItems base 2, per line item 3 (item + money bag x2).
const ORDER_FIELDS = `id legacyResourceId name createdAt updatedAt displayFinancialStatus displayFulfillmentStatus currencyCode
  totalPriceSet { shopMoney { amount } } subtotalPriceSet { shopMoney { amount } } totalTaxSet { shopMoney { amount } }
  lineItems(first: $lineItems) { nodes { title quantity originalUnitPriceSet { shopMoney { amount } } } }`;
const LIST_HEAD = "orders(first: $first, query: $query, sortKey: CREATED_AT, reverse: true) { nodes";
/** Max line items per order keeping `orders(first)` under 1,000 pts (50@<=6, 30@10, 3@50). */
export const listLineItemsPage = (first: number): number => Math.max(0, Math.min(
  GET_ORDER_LINE_ITEMS, Math.floor((Math.floor((SHOPIFY_MAX_QUERY_COST - 2) / Math.max(1, first)) - 9) / 3)));
export const listOrdersQuery = () =>
  `query ListOrders($first: Int!, $query: String, $lineItems: Int!) { ${LIST_HEAD} { ${ORDER_FIELDS} } } }`;
export const getOrderQuery = () => `query GetOrder($id: ID!, $lineItems: Int!) { order(id: $id) { ${ORDER_FIELDS} } }`;
/** C-30: embedded recent orders (no line items, IDs, or customer; 152 pts for 50). */
export const recentOrdersQuery = () => `query RecentOrders($first: Int!, $query: String) { ${LIST_HEAD}`
  + " { name createdAt displayFinancialStatus displayFulfillmentStatus currencyCode totalPriceSet { shopMoney { amount } } } } }";
/** C-32 read 1: names only, so no other buyer's email is ever requested; `pageInfo` says whether a second equal name could be unseen. */
export const FIND_ORDER_FIRST = 50;
export const findOrderQuery = () => "query FindOrder($first: Int!, $query: String) { orders(first: $first, query: $query) { nodes { id name } pageInfo { hasNextPage } } }";
/** C-32: `number` has passed `orderNumberSchema`, so it holds no search syntax. */
export const findOrderSearch = (number: string) => `name:${number}`;
/** C-32 read 2: the one order's buyer email and tracking; one more than shown, to know when some are left out. */
export const orderStatusQuery = () => `query OrderStatus($id: ID!) { order(id: $id) { id name email createdAt cancelledAt displayFulfillmentStatus
  fulfillments(first: ${ORDER_MAX_SHIPMENTS + 1}) { status displayStatus trackingInfo(first: ${ORDER_MAX_PARCELS + 1}) { company number url } } } }`;
export const listOrdersSearch = (input: { start: Date; end: Date; status: "open" | "closed" | "cancelled" | "any" }) => [
  `created_at:>='${input.start.toISOString()}'`, `created_at:<='${input.end.toISOString()}'`,
  ...(input.status === "any" ? [] : [`status:${input.status}`]),
].join(" ");

const amount = (set: unknown) => {
  const v = asObj(asObj(set)?.["shopMoney"])?.["amount"];
  return typeof v === "string" ? v : null;
};
const lower = (v: unknown) => (typeof v === "string" ? v.toLowerCase() : null);
export function orderToRest(node: unknown): Record<string, unknown> {
  const o = asObj(node) ?? {}, items = asObj(o["lineItems"])?.["nodes"];
  return {
    id: o["legacyResourceId"], name: o["name"], created_at: o["createdAt"], updated_at: o["updatedAt"],
    financial_status: lower(o["displayFinancialStatus"]), fulfillment_status: lower(o["displayFulfillmentStatus"]),
    currency: o["currencyCode"], total_price: amount(o["totalPriceSet"]), subtotal_price: amount(o["subtotalPriceSet"]),
    total_tax: amount(o["totalTaxSet"]), customer: null,
    line_items: Array.isArray(items) ? items.map((item) => {
      const i = asObj(item); return { title: i?.["title"], quantity: i?.["quantity"], price: amount(i?.["originalUnitPriceSet"]) };
    }) : [],
  };
}
