// In-process fake of Composio REST API (C-13, C-15, C-17, A-8).
export interface FakeAccount { id: string; userId: string; toolkit: string; authConfigId: string;
  status: string; shopDomain: string | null; deleted: boolean; revoked: boolean;
}
export interface FakeCall { readonly method: string; readonly path: string; readonly query: URLSearchParams;
  readonly body: unknown; readonly apiKey: string | null;
}
export interface FakeTool { toolkit: string; versions: string[]; listed?: string[]; deprecated?: boolean;
  atVersion?: Record<string, { slug?: string; toolkit?: string; deprecated?: boolean }>;
}
export interface FakeShop { id: string; name: string; domain: string }
type Override = { status?: number; json?: unknown; hang?: boolean; bytes?: number; times?: number };
const ORDER = { id: 450789469, name: "#1001", created_at: "2026-10-01T10:00:00Z", updated_at: "2026-10-02T10:00:00Z",
  financial_status: "paid", fulfillment_status: null, currency: "USD", total_price: "59.00", subtotal_price: "54.00", total_tax: "5.00",
  line_items: [{ title: "Mug", quantity: 2, price: "27.00", sku: "SKU-1", vendor: "secret-vendor" }],
  customer: { id: 207119551, first_name: "Ada", last_name: "Lovelace", email: "ada@example.com",
    phone: "+15555550100", default_address: { city: "x" } }, token: "should-not-leak", note_attributes: [{ name: "secret", value: "x" }],
};
export const fakeOrder = (id: number | string, extra: Record<string, unknown> = {}) =>
  ({ ...ORDER, id: Number(id), name: `#${id}`, ...extra });
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
export class FakeComposio { readonly accounts = new Map<string, FakeAccount>();
  readonly sessions = new Map<string, { accountId: string; used: boolean }>();
  readonly calls: FakeCall[] = [];
  readonly shops = new Map<string, FakeShop>();
  readonly tools = new Map<string, FakeTool>([["SHOPIFY_QUERY_SHOP", { toolkit: "shopify", versions: ["20261104_00"] }],
    ["SHOPIFY_GET_ORDERS_WITH_FILTERS", { toolkit: "shopify", versions: ["20261104_00"] }],
    ["SHOPIFY_GET_ORDER", { toolkit: "shopify", versions: ["20261104_00"] }],]);
  deferredVerification = true; loseNextCompleteAuth = false;
  orders: unknown[] = [fakeOrder(1001), fakeOrder(1002)];
  gate: ((call: FakeCall) => Promise<void>) | null = null;
  private readonly overrides: { match: RegExp; value: Override }[] = [];
  private counter = 0;
  override(match: RegExp, value: Override): void { this.overrides.push({ match, value }); }
  clearOverrides(): void { this.overrides.length = 0; }
  callsTo(pattern: RegExp): FakeCall[] { return this.calls.filter((c) => pattern.test(`${c.method} ${c.path}`)); }
  consent(accountId: string): string { const acc = this.accounts.get(accountId); if (!acc) throw new Error("no such account");
    const uri = `session-${++this.counter}-${accountId}`;
    this.sessions.set(uri, { accountId, used: false }); if (!this.deferredVerification) acc.status = "ACTIVE";
    return uri;
  }
  seed(account: Partial<FakeAccount> & { id: string; userId: string }): FakeAccount {
    const full: FakeAccount = { toolkit: "shopify", authConfigId: "ac_shopify", status: "ACTIVE",
      shopDomain: "testshop.myshopify.com", deleted: false, revoked: false, ...account };
    this.accounts.set(full.id, full);
    this.shops.set(full.id, { id: "8812345", name: "Test Shop", domain: full.shopDomain ?? "testshop.myshopify.com" });
    return full;
  }
  readonly fetch: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = (init?.method ?? "GET").toUpperCase();
    const path = url.pathname.replace(/^\/api\/v3\.1/, "");
    const body = typeof init?.body === "string" && init.body.length > 0 ? JSON.parse(init.body) as unknown : undefined;
    const call: FakeCall = { method, path, query: url.searchParams, body, apiKey: new Headers(init?.headers).get("x-api-key") };
    this.calls.push(call); await this.gate?.(call);
    const ov = this.overrides.find((e) => e.match.test(`${method} ${path}`) && (e.value.times === undefined || e.value.times > 0));
    if (ov) { if (ov.value.times !== undefined) ov.value.times -= 1;
      if (ov.value.hang) { const sig = init?.signal ?? undefined;
        return new Promise<Response>((_, rej) => { const name = sig?.reason?.name === "TimeoutError" ? "TimeoutError" : "AbortError";
          const abort = () => rej(Object.assign(new Error("aborted"), { name }));
          if (sig?.aborted) abort(); else sig?.addEventListener("abort", abort, { once: true });
        });
      }
      if (ov.value.bytes !== undefined) { const total = ov.value.bytes;
        const stream = new ReadableStream<Uint8Array>({ start(c) {
          const ch = new Uint8Array(64 * 1024).fill(97); for (let n = 0; n < total; n += ch.length) c.enqueue(ch); c.close();
        } });
        return new Response(stream, { status: 200, headers: { "content-type": "application/json" } });
      }
      return json(ov.value.status ?? 200, ov.value.json ?? {});
    }
    const r = this.route(method, path, body, url.searchParams);
    if (this.loseNextCompleteAuth && path === "/connected_accounts/complete_auth" && r.status === 200) {
      this.loseNextCompleteAuth = false; throw new TypeError("fetch failed");
    }
    return json(r.status, r.body);
  };
  private route(method: string, path: string, body: unknown, query: URLSearchParams): { status: number; body: unknown } {
    const b = (body ?? {}) as Record<string, unknown>;
    if (method === "POST" && path === "/connected_accounts/link") { const id = `ca_${++this.counter}`;
      this.accounts.set(id, { id, userId: String(b["user_id"]), toolkit: "shopify", authConfigId: String(b["auth_config_id"]),
        status: "INITIATED", shopDomain: null, deleted: false, revoked: false });
      this.shops.set(id, { id: "8812345", name: "Test Shop", domain: "testshop.myshopify.com" });
      return { status: 201, body: { link_token: `lt_${id}`, redirect_url: `https://connect.composio.test/link/${id}`,
        expires_at: "2026-11-06T12:00:00.000Z", connected_account_id: id } };
    }
    if (method === "POST" && path === "/connected_accounts/complete_auth") { const s = this.sessions.get(String(b["session_uri"]));
      if (!s || s.used) return { status: 404, body: { error: { message: "not found" } } };
      const acc = this.accounts.get(s.accountId)!;
      if (acc.userId !== b["user_id"]) return { status: 400, body: { error: { message: "user mismatch" } } };
      s.used = true; acc.status = "ACTIVE";
      return { status: 200, body: { connected_account_id: acc.id, toolkit_slug: acc.toolkit } };
    }
    if (method === "POST" && path === "/tools/execute/proxy") { const acc = this.accounts.get(String(b["connected_account_id"]));
      if (!acc || acc.deleted) return { status: 404, body: { error: { message: "gone" } } };
      const q = ((b["body"] ?? {}) as Record<string, unknown>)["query"];
      if (acc.userId !== b["user_id"] || b["method"] !== "POST" || b["endpoint"] !== "/graphql.json"
        || typeof q !== "string" || !q.includes("appUninstall")) {
        return { status: 400, body: { error: { message: "not the uninstall request" } } };
      }
      if (acc.revoked) return { status: 200, body: { status: 401, data: { errors: "[API] Invalid API key or access token" } } };
      acc.revoked = true;
      return { status: 200, body: { status: 200, headers: {}, data: { data: { appUninstall: {
        app: { id: "gid://shopify/App/1" }, userErrors: [] } } } } };
    }
    const m = /^\/connected_accounts\/([^/]+)$/.exec(path);
    if (m) { const acc = this.accounts.get(decodeURIComponent(m[1]!));
      if (!acc || acc.deleted) return { status: 404, body: { error: { message: "gone" } } };
      if (method === "GET") return { status: 200, body: {
        id: acc.id, status: acc.status, user_id: acc.userId, toolkit: { slug: acc.toolkit }, auth_config: { id: acc.authConfigId },
        state: { val: { access_token: "shpat_masked_ABCDEF", refresh_token: "r_masked" } }, data: { access_token: "should-not-leak" } } };
      if (method === "DELETE") { acc.deleted = true; return { status: 200, body: { success: true } }; } }
    const tool = /^\/tools\/([A-Z0-9_]+)$/.exec(path);
    if (method === "GET" && tool) { const entry = this.tools.get(tool[1]!); const asked = query.get("toolkit_versions");
      const version = asked === null || asked === "latest" ? entry?.versions[0] : entry?.versions.find((v) => v === asked);
      if (!entry || version === undefined) return { status: 404, body: { error: { message: "no such tool" } } };
      const at = asked === null ? undefined : entry.atVersion?.[asked];
      return { status: 200, body: { slug: at?.slug ?? tool[1], name: "x", toolkit: { slug: at?.toolkit ?? entry.toolkit, name: "Shopify" },
        version, available_versions: entry.listed ?? entry.versions, is_deprecated: at?.deprecated ?? entry.deprecated ?? false } };
    }
    const exec = /^\/tools\/execute\/([A-Z0-9_]+)$/.exec(path);
    if (method === "POST" && exec) { if (Object.keys(b).sort().join(",") !== "arguments,connected_account_id,user_id,version") {
        return { status: 400, body: { error: { message: "bad envelope" } } };
      }
      const acc = this.accounts.get(String(b["connected_account_id"]));
      if (!acc || acc.deleted || acc.userId !== b["user_id"]) return { status: 404, body: { error: { message: "no account" } } };
      if (typeof b["version"] !== "string" || b["version"] === "") return { status: 400, body: { error: { message: "version" } } };
      if (exec[1] === "SHOPIFY_QUERY_SHOP") { const s = this.shops.get(acc.id)!;
        return { status: 200, body: { successful: true, error: null, data: {
          shop: { id: `gid://shopify/Shop/${s.id}`, name: s.name, myshopifyDomain: s.domain, email: "owner@example.com" } } } }; }
      if (exec[1] === "SHOPIFY_GET_ORDERS_WITH_FILTERS") {
        return { status: 200, body: { successful: true, error: null, data: { orders: this.orders } } };
      }
      if (exec[1] === "SHOPIFY_GET_ORDER") return { status: 200, body: { successful: true, error: null,
        data: fakeOrder(String((b["arguments"] as Record<string, unknown>)["order_id"])) } };
    }
    return { status: 404, body: { error: { message: "unknown route" } } };
  } }
