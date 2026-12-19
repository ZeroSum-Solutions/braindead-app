// Connections C-6: managed-tier catalog (slugs/versions never leave the adapter, C-1).
// Slugs & version 20261104_00 verified against Composio registry 2026-11-07 (`pnpm connections:check-catalog`).
import { z } from "zod";
import {
  SHOPIFY_GET_ORDER_TOOL, SHOPIFY_LIST_ORDERS_TOOL, SHOPIFY_MAX_RANGE_MS, SHOPIFY_TOOLKIT,
  shopifyGetOrderInputSchema, shopifyListOrdersInputSchema,
} from "@zs/contracts";
import type { ProxyAnswer, ProxyRequest } from "./composio.js";
import { asRecord, isAppUninstallPayloadConfirmed, SHOP_GID_RE } from "./shared.js";

export interface CatalogTool {
  readonly name: string; readonly slug: string; readonly version: string;
  readonly input: z.ZodType<Record<string, unknown>>;
  readonly toArguments: (input: Record<string, unknown>, now: Date) => Record<string, unknown>;
  readonly project: (data: unknown) => unknown; readonly listPath: readonly string[];
}
export interface CatalogIdentity {
  readonly slug: string; readonly version: string; readonly arguments: Readonly<Record<string, unknown>>;
  readonly project: (data: unknown) => { readonly externalAccountId: string; readonly name: string; readonly domain: string } | undefined;
}
/** C-13: fixed provider request sent via Composio proxy; no caller/tenant/store value reaches it. */
export interface CatalogUninstall { readonly request: ProxyRequest; readonly confirms: (answer: ProxyAnswer) => boolean }
export interface CatalogToolkit {
  readonly toolkit: string; readonly identity: CatalogIdentity;
  readonly uninstall: CatalogUninstall; readonly tools: readonly CatalogTool[];
}

const MAX_ORDERS = 50, MAX_LINE_ITEMS = 250, SHOPIFY_VERSION = "20261104_00";
const idLike = z.union([z.string().min(1).max(64), z.number().int()]).transform(String);
const text = z.string().max(2000).nullish().transform((v) => v ?? null);
const money = z.union([z.string().max(64), z.number()]).nullish().transform((v) => (v == null ? null : String(v)));
const lineItem = z.object({ title: text, quantity: z.number().int().nullish().transform((v) => v ?? null), price: money });
const customer = z.object({ id: idLike, first_name: text, last_name: text, email: text }).nullish().transform((v) => {
  if (!v) return null;
  const name = [v.first_name, v.last_name].filter((p): p is string => !!p).join(" ");
  return { id: v.id, name: name || null, email: v.email };
});
// C-9: invalid line items are dropped individually (max 250; size trim cuts further).
const order = z.object({
  id: idLike, name: text, created_at: text, updated_at: text, financial_status: text, fulfillment_status: text,
  currency: text, total_price: money, subtotal_price: money, total_tax: money, customer,
  line_items: z.array(z.unknown()).nullish().transform((v) => (v ?? []).slice(0, MAX_LINE_ITEMS).flatMap((item) => {
    const p = lineItem.safeParse(item);
    return p.success ? [p.data] : [];
  })),
}).transform((v) => ({
  id: v.id, name: v.name, createdAt: v.created_at, updatedAt: v.updated_at,
  financialStatus: v.financial_status, fulfillmentStatus: v.fulfillment_status, currency: v.currency,
  totalPrice: v.total_price, subtotalPrice: v.subtotal_price, totalTax: v.total_tax, lineItems: v.line_items, customer: v.customer,
}));

/** C-6, C-9: up to 50 orders, projected individually so one bad order is skipped. */
export const projectOrders = (data: unknown): unknown => {
  const list = Array.isArray(data) ? data : asRecord(data)?.["orders"];
  if (!Array.isArray(list)) return undefined;
  const orders: unknown[] = [];
  for (const item of list) {
    if (orders.length >= MAX_ORDERS) break;
    const p = order.safeParse(item);
    if (p.success) orders.push(p.data);
  }
  return { orders };
};
export const projectOrder = (data: unknown): unknown => {
  const p = order.safeParse(data);
  return p.success ? { order: p.data } : undefined;
};
const shopDetails = z.object({
  id: z.string().min(1).max(100), name: z.string().min(1).max(500), myshopifyDomain: z.string().min(1).max(253),
});

/** C-6: a window of at most 92 days, shared by both tiers. */
export function shopifyListWindow(
  parsed: { createdAfter?: string | undefined; createdBefore?: string | undefined }, now: Date,
): { start: Date; end: Date } {
  const afterMs = parsed.createdAfter ? Date.parse(parsed.createdAfter) : undefined;
  const end = parsed.createdBefore ? Date.parse(parsed.createdBefore)
    : afterMs !== undefined ? Math.min(afterMs + SHOPIFY_MAX_RANGE_MS, Math.max(now.getTime(), afterMs + 1)) : now.getTime();
  return { start: new Date(afterMs ?? end - SHOPIFY_MAX_RANGE_MS), end: new Date(end) };
}

const shopify: CatalogToolkit = {
  toolkit: SHOPIFY_TOOLKIT,
  identity: {
    slug: "SHOPIFY_QUERY_SHOP", version: SHOPIFY_VERSION, arguments: Object.freeze({ fields: "id name myshopifyDomain" }),
    project(data) {
      const p = shopDetails.safeParse(asRecord(data)?.["shop"]);
      const id = p.success ? SHOP_GID_RE.exec(p.data.id)?.[1] : undefined;
      return p.success && id ? { externalAccountId: id, name: p.data.name, domain: p.data.myshopifyDomain.toLowerCase() } : undefined;
    },
  },
  // C-13, C-17: self-uninstall via GraphQL appUninstall; only HTTP 200 without errors/userErrors and with app.id confirms.
  uninstall: {
    request: Object.freeze({
      method: "POST", endpoint: "/graphql.json",
      body: Object.freeze({ query: "mutation { appUninstall { app { id } userErrors { field message } } }" }),
    }),
    confirms(answer) {
      const root = answer.status === 200 ? asRecord(answer.data) : undefined;
      return root !== undefined && root["errors"] === undefined && isAppUninstallPayloadConfirmed(asRecord(root["data"])?.["appUninstall"]);
    },
  },
  tools: [
    {
      name: SHOPIFY_LIST_ORDERS_TOOL, slug: "SHOPIFY_GET_ORDERS_WITH_FILTERS", version: SHOPIFY_VERSION,
      input: shopifyListOrdersInputSchema as unknown as z.ZodType<Record<string, unknown>>,
      toArguments(input, now) {
        const p = shopifyListOrdersInputSchema.parse(input);
        const { start, end } = shopifyListWindow(p, now);
        return { created_at_min: start.toISOString(), created_at_max: end.toISOString(), status: p.status ?? "any", limit: p.limit ?? 50 };
      },
      project: projectOrders, listPath: ["orders"],
    },
    {
      name: SHOPIFY_GET_ORDER_TOOL, slug: "SHOPIFY_GET_ORDER", version: SHOPIFY_VERSION,
      input: shopifyGetOrderInputSchema as unknown as z.ZodType<Record<string, unknown>>,
      toArguments: (input) => ({ order_id: shopifyGetOrderInputSchema.parse(input).orderId }),
      project: projectOrder, listPath: ["order", "lineItems"],
    },
  ],
};

export const COMPOSIO_CATALOG: readonly CatalogToolkit[] = Object.freeze([shopify]);
export const catalogToolkit = (toolkit: string): CatalogToolkit | undefined => COMPOSIO_CATALOG.find((e) => e.toolkit === toolkit);
export const catalogTool = (toolkit: string, name: string): CatalogTool | undefined =>
  catalogToolkit(toolkit)?.tools.find((e) => e.name === name);
/** C-3: keys callers may never pass into Composio's execute call. */
export const OVERRIDE_KEYS: ReadonlySet<string> = new Set([
  "custom_auth_params", "custom_connection_data", "text", "instant_account", "connected_account_id", "user_id", "version", "arguments",
]);
