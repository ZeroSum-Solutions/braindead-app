import { describe, expect, it } from "vitest";
import * as C from "../src/index.js";
import { bad, badAll, chk, ID, ok } from "./helpers.js";

describe("connections contracts (C-1, C-4..C-6, C-10, C-12, C-14, C-16, C-18)", () => {
  it("validates scopes, reserved prefix, shop domain, toolkit, and order inputs", () => {
    expect(C.READ_SCOPES).toContain("connections:read");
    expect(C.AUTOMATION_SCOPES).toHaveLength(11);
    expect(C.SERVER_IDEMPOTENCY_PREFIXES).toContain("connect:");
    badAll(C.idempotencyKeySchema, ["connect:abc", "CONNECT:abc"]);
    chk(C.shopDomainSchema, ["a.myshopify.com", "my-shop-1.myshopify.com"], [
      "-a.myshopify.com", "a.myshopify.com/x", "a.myshopify.com.evil.com", "evil.com", "a@b.myshopify.com", "a.myshopify.com?x=1", "",
    ]);
    expect(C.shopDomainSchema.parse(" My-Shop.MyShopify.COM ")).toBe("my-shop.myshopify.com");
    chk(C.toolkitSchema, ["shopify"], ["Shopify/.."]);
    bad(C.connectConnectionRequestSchema, { shopDomain: "a.myshopify.com", browserBinding: "x".repeat(43), extra: 1 });
    chk(C.shopifyGetOrderInputSchema, [{ orderId: "123" }], [
      ...["custom_auth_params", "custom_connection_data", "text", "instant_account", "connected_account_id"]
        .map((k) => ({ orderId: "123", [k]: "x" })),
      { orderId: "gid://shopify/Order/1" },
    ]);
    chk(C.shopifyListOrdersInputSchema, [{ createdAfter: "2026-08-01T00:00:00.000Z", createdBefore: "2026-10-31T00:00:00.000Z" }], [
      { limit: 51 }, { status: "weird" },
      { createdAfter: "2026-08-01T00:00:00.000Z", createdBefore: "2026-11-03T00:00:00.000Z" },
      { createdAfter: "2026-10-31T00:00:00.000Z", createdBefore: "2026-08-01T00:00:00.000Z" },
    ]);
  });
  it("validates catalog names, tool errors, label normalization (4000 seeded runs), refusals, and additive tier", () => {
    const names = C.CONNECTION_TOOLKITS.flatMap((t) => t.tools.map((x) => x.name));
    expect(names).toEqual(["shopify_list_orders", "shopify_get_order"]);
    for (const n of names) expect(n.length).toBeLessThanOrEqual(40);
    chk(C.connectionToolErrorSchema, [
      { error: { code: "provider_rate_limited", retryAfterSeconds: 30 } }, { error: { code: "provider_permission_denied" } },
    ], [{ error: { code: "boom", message: "x" } }]);
    expect(C.CONNECTION_TOOL_ERROR_CODES).toContain("connection_needs_reconnect");
    expect(C.runConnectionToolInputSchema.parse({ connectionId: ID, tool: "t" }).arguments).toEqual({});
    const norm = C.normalizeAccountLabel;
    expect([norm("  Café   Shop\n\t"), norm("Zero\u200bSum \u202eShop\u202c\u2066x\u2069"), norm("a\u0000b"),
      norm("\u200b \u0007 "), norm("lone \ud800 surrogate"), norm("e\u200b\u0301"), norm("x".repeat(119) + "e\u0301")])
      .toEqual(["Café Shop", "ZeroSum Shopx", "a b", null, "lone \ufffd surrogate", "\u00e9", "x".repeat(119) + "\u00e9"]);
    expect([...norm("x".repeat(500))!]).toHaveLength(120);
    const pcs = ["a", "e", "\u0301", "\u200b", "\u202e", "\u0000", " ", "\t", "\n", "\u2028",
      "\ud800", "\udc00", "😀", "\u0041\u030a", "\u00c5", "\ufeff", "\ue000", "\u0378", "Z", "\u0308"];
    let seed = 20261108;
    const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;
    for (let i = 0; i < 4000; i++) {
      const raw = Array.from({ length: 1 + Math.floor(next() * 40) }, () => pcs[Math.floor(next() * pcs.length)]).join("");
      const once = norm(raw);
      if (once === null) continue;
      expect([norm(once), once], JSON.stringify(raw)).toEqual([once, once.normalize("NFC")]);
      expect([...once].length).toBeLessThanOrEqual(120);
    }
    const astral = "😀".repeat(120);
    expect(norm(astral + "x")).toBe(astral);
    chk(C.accountLabelSchema, [astral], [astral + "x", ""]);
    const p = { connectionId: ID, toolkit: "shopify", externalAccountId: "1", accountDomain: "a.myshopify.com", accountLabel: "A" };
    chk(C.connectConnectionInputSchema, [p], [{ ...p, composioAccountId: "ca_1" }]);
    chk(C.connectorCancelResponseSchema, [
      { outcome: "cancelled", revokeFailed: true }, { outcome: "not_found" },
      { outcome: "refused", code: "provider_rate_limited", retryAfterSeconds: 60 }, { outcome: "refused", code: "account_mismatch" },
    ], [{ outcome: "cancelled" }]);
    ok(C.connectorLinkResponseSchema, { outcome: "refused", code: "provider_rate_limited", retryAfterSeconds: 60 });
    const base = { id: ID, toolkit: "shopify", accountLabel: "A", accountDomain: "a.myshopify.com", status: "reauthorize",
      reauthorizeReason: "auth_error", revokeFailed: false, lastCheckedAt: "2026-11-06T12:00:00.000Z",
      createdAt: "2026-11-05T12:00:00.000Z" };
    const old = C.connectionSchema.parse(base);
    expect([old.tier, "tier" in old]).toEqual([undefined, false]);
    for (const tier of ["native", "composio"] as const) expect(C.connectionSchema.parse({ ...base, tier }).tier).toBe(tier);
    badAll(C.connectionSchema, [{ ...base, tier: "other" }, { ...base, tier: null }]);
  });
});
