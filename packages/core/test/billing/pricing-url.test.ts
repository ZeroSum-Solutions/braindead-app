// connections.md C-29, plans.md PL-15, PL-19: Shopify plan selection URL requires plain lowercase handles.
import { describe, expect, it } from "vitest";
import { shopifyPricingUrl } from "../../src/index.js";

describe("shopifyPricingUrl", () => {
  it.each(["halden-rowe.myshopify.com", "halden-rowe"])("builds URL from %s", (store) => {
    expect(shopifyPricingUrl(store, "zs-business-connections"))
      .toBe("https://admin.shopify.com/store/halden-rowe/charges/zs-business-connections/pricing_plans");
  });

  it("returns null for missing or invalid handles", () => {
    for (const [s, a] of [[null, "x"], [undefined, "x"], ["", "x"], ["a", null], ["a", undefined], ["a", ""]] as const)
      expect(shopifyPricingUrl(s, a)).toBeNull();
    for (const bad of ["..", ".", "a/b", "a%2fb", "A", "-a", "a.b", "a b", "x".repeat(61)])
      expect(shopifyPricingUrl(bad, "app"), bad).toBeNull();
    for (const bad of ["..", "a/b", "A", "-a", "a.b", "x".repeat(101)])
      expect(shopifyPricingUrl("shop", bad), bad).toBeNull();
    expect(shopifyPricingUrl("a.myshopify.com.myshopify.com", "app")).toBeNull();
  });
});
