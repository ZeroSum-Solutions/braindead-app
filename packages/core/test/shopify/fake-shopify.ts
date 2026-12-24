// In-process fake of Shopify OAuth, Admin GraphQL, ID tokens, and webhooks (C-27, S2).
import { createHmac, randomBytes } from "node:crypto";
import { requestedQueryCost } from "./query-cost.js";

export const CLIENT_ID = "client-id-123"; export const CLIENT_SECRET = "c".repeat(48);
export const SHOP = "zs-test-store.myshopify.com"; export const SHOP_GID = "gid://shopify/Shop/9001";
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
export function mintIdToken(now: Date, over: Record<string, unknown> = {}, secret = CLIENT_SECRET, shop = SHOP): string {
  const t = Math.floor(now.getTime() / 1000); const h = b64({ alg: "HS256", typ: "JWT" });
  const p = b64({ iss: `https://${shop}/admin`, dest: `https://${shop}`, aud: CLIENT_ID, sub: "77",
    exp: t + 50, nbf: t - 5, iat: t - 5, jti: randomBytes(12).toString("hex"), sid: "sid", ...over });
  return `${h}.${p}.${createHmac("sha256", secret).update(`${h}.${p}`).digest("base64url")}`;
}
export const signWebhook = (body: string, secret = CLIENT_SECRET) => createHmac("sha256", secret).update(body).digest("base64");
export interface FakeCall { readonly url: string; readonly headers: Record<string, string>; readonly body: Record<string, unknown> | null }
export interface FakeOrder { id: number; name: string; created_at: string; customerId?: number | null; total?: string; currency?: string;
  financialStatus?: unknown; fulfillmentStatus?: unknown; lineItems?: number;
  email?: unknown; cancelledAt?: string | null; fulfillments?: unknown;
}
const json = (status: number, v: unknown) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
export class FakeShopify { readonly calls: FakeCall[] = []; readonly tokenShop = new Map<string, string>(); readonly costs: number[] = [];
  now = () => new Date(); expiresIn = 3600; refreshExpiresIn = 7_776_000;
  accountOwner = true; emailVerified = true; email = "owner@example.com"; shopName = "ZS Test Store"; shopGid = SHOP_GID;
  failNextToken: { status: number; body: unknown } | null = null;
  failGraphql: { status: number; body?: unknown } | null = null; graphqlErrors: unknown[] | null = null;
  orders: FakeOrder[] = []; ordersByShop: Record<string, FakeOrder[]> = {};
  otherShops: Record<string, { gid: string; name: string }> = {};
  ignoreSearch = false; hangGraphql = false; uninstalled = false;
  currentAccess = new Set<string>(); currentRefresh = new Set<string>(); retired = new Set<string>();
  lastRefreshWithTokens: string[] = []; private n = 0;
  private issueAccess(shop: string) { const t = `shpat_${++this.n}_${randomBytes(4).toString("hex")}`;
    this.currentAccess.add(t); this.tokenShop.set(t, shop); return t;
  }
  private issuePair(shop: string) { const access_token = this.issueAccess(shop);
    const refresh_token = `shprt_${this.n}_${randomBytes(4).toString("hex")}`; this.currentRefresh.add(refresh_token);
    return { access_token, scope: "read_orders", expires_in: this.expiresIn, refresh_token,
      refresh_token_expires_in: this.refreshExpiresIn };
  }
  readonly fetch: typeof fetch = async (input, init) => { const url = String(input); const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => { headers[k] = v; });
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    this.calls.push({ url, headers, body }); const host = new URL(url).host;
    if (url.endsWith("/admin/oauth/access_token")) {
      if (this.failNextToken) { const f = this.failNextToken; this.failNextToken = null; return json(f.status, f.body); }
      if (body?.client_id !== CLIENT_ID || body?.client_secret !== CLIENT_SECRET) return json(401, { error: "invalid_client" });
      if (body?.grant_type === "urn:ietf:params:oauth:grant-type:token-exchange") {
        const claims = JSON.parse(Buffer.from(String(body.subject_token).split(".")[1]!, "base64url").toString()) as { exp: number };
        if (claims.exp * 1000 < this.now().getTime()) return json(400, { error: "invalid_request" });
        if (body.requested_token_type === "urn:shopify:params:oauth:token-type:online-access-token") return json(200, {
          access_token: this.issueAccess(host), scope: "read_orders", expires_in: 86399, associated_user_scope: "read_orders",
          associated_user: { id: 77, first_name: "Owen", last_name: "Owner", email: this.email,
            email_verified: this.emailVerified, account_owner: this.accountOwner, locale: "en", collaborator: false } });
        if (body.expiring === 1 || body.expiring === "1") {
          this.currentRefresh.forEach((t) => this.retired.add(t)); this.currentRefresh.clear();
          return json(200, this.issuePair(host));
        }
        return json(200, { access_token: this.issueAccess(host), scope: "read_orders" });
      }
      if (body?.grant_type === "refresh_token") { const g = String(body.refresh_token); this.lastRefreshWithTokens.push(g);
        return this.currentRefresh.has(g) ? json(200, this.issuePair(host)) : json(401, { error: "invalid_request" });
      }
      return json(400, { error: "unsupported_grant_type" });
    }
    if (url.includes("/admin/api/") && url.endsWith("/graphql.json")) { if (this.hangGraphql) { this.hangGraphql = false;
        await new Promise<never>((_, rej) => { if (init?.signal?.aborted) rej(init.signal.reason);
          init?.signal?.addEventListener("abort", () => rej(init.signal!.reason), { once: true }); }); }
      if (this.failGraphql) return json(this.failGraphql.status, this.failGraphql.body ?? { errors: "x" });
      const tok = headers["x-shopify-access-token"];
      if (!tok || !this.currentAccess.has(tok) || this.uninstalled || (this.tokenShop.get(tok) ?? host) !== host) {
        return json(401, { errors: "[API] Invalid API key or access token" });
      }
      if (this.graphqlErrors) return json(200, { errors: this.graphqlErrors });
      const q = String(body?.query ?? ""); const v = (body?.variables ?? {}) as Record<string, unknown>;
      const cost = requestedQueryCost(q, v); this.costs.push(cost);
      if (cost > 1000) return json(200, { errors: [{ message: `Query cost is ${cost}, max 1000.`,
        extensions: { code: "MAX_COST_EXCEEDED", cost, maxCost: 1000 } }] });
      if (q.includes("appUninstall")) { this.uninstalled = true;
        return json(200, { data: { appUninstall: { app: { id: "gid://shopify/App/1" }, userErrors: [] } } }); }
      if (q.includes("shop {") || q.includes("shop{")) { const o = this.otherShops[host];
        return json(200, { data: { shop: o ? { id: o.gid, name: o.name, myshopifyDomain: host }
          : { id: this.shopGid, name: this.shopName, myshopifyDomain: SHOP } } }); }
      const stock = host === SHOP ? this.orders : (this.ordersByShop[host] ?? []); const page = Number(v["lineItems"] ?? 0);
      if (q.includes("orders(")) {
        const first = Number(v["first"]), answer = (all: FakeOrder[]) => json(200, { data: { orders: {
          nodes: all.slice(0, first).map((o) => this.node(o, page, q)), pageInfo: { hasNextPage: all.length > first, endCursor: null } } } });
        if (this.ignoreSearch) return answer(stock);
        const bounds = [...String(v["query"] ?? "").matchAll(/created_at:(>=|<=)'([^']+)'/g)]
          .map(([, cmp, at]) => ({ after: cmp === ">=", at: Date.parse(at!) }));
        // As loose as Shopify's: a part of the name, in any case.
        const named = /\bname:(\S+)/.exec(String(v["query"] ?? ""))?.[1]?.toLowerCase();
        const picked = stock.filter((o) => named === undefined || o.name.toLowerCase().includes(named)).filter((o) => { const t = Date.parse(o.created_at);
          return Number.isNaN(t) || bounds.every((b) => (b.after ? t >= b.at : t <= b.at)); })
          .sort((x, y) => (Date.parse(y.created_at) || 0) - (Date.parse(x.created_at) || 0));
        return answer(picked);
      }
      if (q.includes("order(")) { const found = stock.find((o) => `gid://shopify/Order/${o.id}` === String(v["id"] ?? ""));
        return json(200, { data: { order: found ? this.node(found, page, q) : null } });
      }
      return json(200, { errors: [{ message: "unknown query" }] });
    }
    return json(404, {});
  };
  private node(o: FakeOrder, lineItemPage: number, query: string) { const items = Array.from({ length: o.lineItems ?? 1 }, (_, i) =>
      ({ title: i === 0 ? "Mug" : `Item ${i + 1}`, quantity: 2, originalUnitPriceSet: { shopMoney: { amount: "12.50" } } }));
    // Like Shopify, never more rows than the query asked for.
    const paged = (rows: unknown, field: string) => (Array.isArray(rows)
      ? rows.slice(0, Number(new RegExp(`\\b${field}\\(first: (\\d+)\\)`).exec(query)?.[1] ?? 0)) : rows);
    const shipped = "fulfillments" in o ? o.fulfillments : [];
    const full = { id: `gid://shopify/Order/${o.id}`, legacyResourceId: String(o.id), name: o.name, createdAt: o.created_at,
      updatedAt: o.created_at, displayFinancialStatus: "financialStatus" in o ? o.financialStatus : "PAID",
      displayFulfillmentStatus: "fulfillmentStatus" in o ? o.fulfillmentStatus : "UNFULFILLED", currencyCode: o.currency ?? "USD",
      totalPriceSet: { shopMoney: { amount: o.total ?? "30.00" } }, subtotalPriceSet: { shopMoney: { amount: "25.00" } },
      email: o.email ?? null, cancelledAt: o.cancelledAt ?? null, 
      fulfillments: paged(Array.isArray(shipped) ? shipped.map((f: { trackingInfo?: unknown } | null) =>
        (f && typeof f === "object" ? { ...f, trackingInfo: paged(f.trackingInfo, "trackingInfo") } : f)) : shipped, "fulfillments"),
      totalTaxSet: { shopMoney: { amount: "5.00" } }, lineItems: { nodes: items.slice(0, lineItemPage) } };
    return Object.fromEntries(Object.entries(full).filter(([k]) => new RegExp(`\\b${k}\\b`).test(query)));
  } }
