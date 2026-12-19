import { describe, expect, it } from "vitest";
import { redactStoreIdentity } from "../../src/shopify/redact.js";

const id = { domain: "zs-test-store.myshopify.com", shopId: "gid://shopify/Shop/9001", names: ["ZS Test (Store) [1]", "  "] };
describe("redactStoreIdentity", () => {
  it("redacts domain/shopId/name keys immutably, escapes regex chars, preserves machine fields", () => {
    const inp = { a: "ZS-Test-Store.myshopify.com", b: ["x gid://shopify/Shop/9001 y", { accountLabel: "Anything" }],
      c: "zs test (store) [1]", name: "ZS Test (Store) [1]", d: 5, e: null, f: { shopName: "ZS Test (Store) [1]" } };
    const before = JSON.stringify(inp);
    expect([redactStoreIdentity(inp, id), JSON.stringify(inp) === before,
      redactStoreIdentity({ s: "zs-test-storeXmyshopifyYcom", t: "other.myshopify.com" }, id),
      redactStoreIdentity({ status: "disconnecting", toolkit: "shopify", name: "Disconnecting" },
        { domain: "a.myshopify.com", shopId: "gid://shopify/Shop/1", names: ["Disconnecting", "shopify"] })]).toEqual([
      { a: "redacted.invalid", b: ["x redacted y", { accountLabel: null }], c: "zs test (store) [1]",
        name: "redacted", d: 5, e: null, f: { shopName: null } }, true, { s: "zs-test-storeXmyshopifyYcom", t: "other.myshopify.com" },
      { status: "disconnecting", toolkit: "shopify", name: "redacted" },]);
  });
});
