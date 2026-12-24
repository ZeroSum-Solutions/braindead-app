import { describe, expect, it } from "vitest";
import { FIND_ORDER_FIRST, findOrderQuery, GET_ORDER_LINE_ITEMS, getOrderQuery, listLineItemsPage, listOrdersQuery, orderToRest,
  orderStatusQuery, recentOrdersQuery } from "../../src/shopify/orders.js";
import { projectOrder, projectOrders } from "../../src/connections/catalog.js";
import { requestedQueryCost } from "./query-cost.js";

const node = { id: "gid://shopify/Order/1001", legacyResourceId: "1001", name: "#1001",
  createdAt: "2026-11-01T10:00:00Z", updatedAt: "2026-11-01T11:00:00Z",
  displayFinancialStatus: "PAID", displayFulfillmentStatus: "UNFULFILLED", currencyCode: "USD",
  totalPriceSet: { shopMoney: { amount: "30.00" } }, subtotalPriceSet: { shopMoney: { amount: "25.00" } },
  totalTaxSet: { shopMoney: { amount: "5.00" } },
  lineItems: { nodes: [{ title: "Mug", quantity: 2, originalUnitPriceSet: { shopMoney: { amount: "12.50" } } }] } };

describe("native order reads and query cost (C-23, C-30)", () => {
  it("asks for exactly the fields that C-32 names, and prices both lookup reads", () => {
    // Exact text: one more field here is one more thing we read about a buyer.
    expect(findOrderQuery()).toBe("query FindOrder($first: Int!, $query: String) { orders(first: $first, query: $query) "
      + "{ nodes { id name } pageInfo { hasNextPage } } }");
    expect(orderStatusQuery().replace(/\s+/g, " ")).toBe("query OrderStatus($id: ID!) { order(id: $id) { "
      + "id name email createdAt cancelledAt displayFulfillmentStatus "
      + "fulfillments(first: 11) { status displayStatus trackingInfo(first: 6) { company number url } } } }");
    expect([requestedQueryCost(findOrderQuery(), { first: FIND_ORDER_FIRST, query: "name:1" }), requestedQueryCost(orderStatusQuery(), { id: "x" })])
      .toEqual([52, 25]);
  });
  it("projects orders without customer fields, matches cost math, and bounds all queries <= 1,000 points", () => {
    expect([projectOrder(orderToRest(node)), projectOrders({ orders: [orderToRest(node), orderToRest({ nope: true })] }),
      /customer|email|firstName|lastName|phone|address/i.test(`${listOrdersQuery()}${getOrderQuery()}`)]).toEqual([
      { order: { id: "1001", name: "#1001", createdAt: "2026-11-01T10:00:00Z", updatedAt: "2026-11-01T11:00:00Z",
        financialStatus: "paid", fulfillmentStatus: "unfulfilled", currency: "USD", totalPrice: "30.00", subtotalPrice: "25.00",
        totalTax: "5.00", lineItems: [{ title: "Mug", quantity: 2, price: "12.50" }], customer: null } },
      { orders: [expect.objectContaining({ id: "1001", customer: null })] }, false,]);
    expect([requestedQueryCost("{ products(first: 1) { edges { node { title } } } }"),
      requestedQueryCost("query Q($n: Int!) { products(first: $n) { nodes { title variants(first: 10) { nodes { price } } } } }", { n: 5 }),
      requestedQueryCost(listOrdersQuery(), { first: 50, query: "", lineItems: 50 }),
      [listLineItemsPage(6), listLineItemsPage(10), listLineItemsPage(50)],
      requestedQueryCost(getOrderQuery(), { id: "gid://shopify/Order/1", lineItems: GET_ORDER_LINE_ITEMS }),
      requestedQueryCost(recentOrdersQuery(), { first: 50, query: "" }),
      /lineItems|title|legacyResourceId|\bid\b|customer|email|phone|address/i.test(recentOrdersQuery())])
      .toEqual([3, 2 + 5 * (1 + 2 + 10), 7952, [50, 30, 3], 159, 152, false]);
    for (let first = 1; first <= 50; first++) { const p = listLineItemsPage(first);
      expect(requestedQueryCost(listOrdersQuery(), { first, query: "", lineItems: p })).toBeLessThanOrEqual(1000);
      expect(requestedQueryCost(listOrdersQuery(), { first, query: "", lineItems: p + 1 }) > 1000 || p === 50).toBe(true);
    } });
});
