import { beforeEach, describe, expect, it } from "vitest";
import { createShopifyClient } from "../../src/shopify/client.js";
import { CLIENT_ID, CLIENT_SECRET, FakeShopify, mintIdToken, SHOP } from "./fake-shopify.js";

const NOW = new Date("2026-11-07T12:00:00Z");
let fake: FakeShopify;
const make = (fetch = fake.fetch) =>
  createShopifyClient({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, apiVersion: "2026-10", fetch, timeoutMs: 1000 });
const exchange = async () => { const out = await make().exchangeOffline(SHOP, mintIdToken(NOW));
  if (out.kind !== "ok") throw new Error("exchange");
  return out.tokens;
};
beforeEach(() => { fake = new FakeShopify(); fake.now = () => NOW; });

describe("Shopify client (C-22)", () => {
  it("exchanges offline (expiring=1) and online tokens, rotates refresh, maps errors, and rejects bad hosts", async () => {
    const tokens = await exchange();
    expect(fake.calls[0]!.body).toMatchObject({ requested_token_type: "urn:shopify:params:oauth:token-type:offline-access-token",
      expiring: 1, grant_type: "urn:ietf:params:oauth:grant-type:token-exchange" });
    expect([tokens.refreshToken, tokens.expiresInSeconds, tokens.refreshExpiresInSeconds])
      .toEqual([expect.stringMatching(/^shprt_/), 3600, 7_776_000]);
    expect(await make().exchangeOnline(SHOP, mintIdToken(NOW)))
      .toEqual({ kind: "ok", user: { id: "77", email: "owner@example.com", emailVerified: true, accountOwner: true } });
    expect(fake.calls.at(-1)!.body).toMatchObject({ requested_token_type: "urn:shopify:params:oauth:token-type:online-access-token" });
    const next = await make().refresh(SHOP, tokens.refreshToken);
    expect([next.kind === "ok" && next.tokens.refreshToken !== tokens.refreshToken, await make().refresh(SHOP, "shprt_unknown")])
      .toEqual([true, { kind: "failed", reason: "invalid_grant" }]);
    for (const [status, reason] of [[429, "rate_limited"], [503, "unavailable"]] as const) {
      fake.failNextToken = { status, body: {} }; expect(await make().refresh(SHOP, "x")).toEqual({ kind: "failed", reason });
    }
    expect(await make(async () => { throw new Error("down"); }).refresh(SHOP, "x")).toEqual({ kind: "failed", reason: "unavailable" });
    expect(await make().readShop(SHOP, "bad")).toEqual({ kind: "failed", reason: "unauthorized" });
    expect(await make().readShop(SHOP, tokens.accessToken)).toEqual({ kind: "ok",
      shop: { id: "gid://shopify/Shop/9001", name: "ZS Test Store", domain: SHOP } });
    const call = fake.calls.at(-1)!;
    expect([call.url, call.headers["x-shopify-access-token"], call.url.includes(tokens.accessToken)])
      .toEqual([`https://${SHOP}/admin/api/2026-10/graphql.json`, tokens.accessToken, false]);
    for (const [failGraphql, graphqlErrors, reason] of [
      [{ status: 403, body: { errors: "Non-expiring access tokens" } }, null, "forbidden"],
      [{ status: 429 }, null, "rate_limited"], [null, [{ message: "Throttled", extensions: { code: "THROTTLED" } }], "rate_limited"],
      [null, [{ message: "Access denied for customer field", extensions: { code: "ACCESS_DENIED" } }], "forbidden"],
    ] as [{ status: number; body?: unknown } | null, unknown[] | null, string][]) {
      fake.failGraphql = failGraphql; fake.graphqlErrors = graphqlErrors;
      expect(await make().readShop(SHOP, tokens.accessToken)).toEqual({ kind: "failed", reason });
    }
    const calls = fake.calls.length;
    await expect(make().exchangeOffline("evil.example.com", mintIdToken(NOW))).rejects.toThrow();
    expect(fake.calls).toHaveLength(calls);
  });

  it.each([[200, { access_token: "shpat_x", scope: "read_orders" }, "non_expiring"],
    [401, { error: "invalid_client" }, "unauthorized"], [400, { error: "invalid_request" }, "invalid_grant"]] as const)(
    "exchangeOffline maps %i %j to %s", async (status, body, reason) => { fake.failNextToken = { status, body };
      expect(await make().exchangeOffline(SHOP, mintIdToken(NOW))).toEqual({ kind: "failed", reason });
    });
});
