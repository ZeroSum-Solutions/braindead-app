// Connections C-22, C-23: worker's Shopify OAuth & Admin GraphQL client (no process.env, no token leaks).
import { asObj } from "../common.js";
import { fetchBounded, isAppUninstallPayloadConfirmed, SECOND, SHOP_GID_RE } from "../connections/shared.js";
import { SHOP_DOMAIN } from "./id-token.js";

export interface ShopifyTokens {
  readonly accessToken: string; readonly refreshToken: string;
  readonly expiresInSeconds: number; readonly refreshExpiresInSeconds: number; readonly scope: string;
}
export interface ShopifyUser {
  readonly id: string; readonly email: string | null; readonly emailVerified: boolean; readonly accountOwner: boolean;
}
export interface ShopifyShop { readonly id: string; readonly name: string; readonly domain: string }
export type ShopifyFailure = "invalid_grant" | "non_expiring" | "unauthorized" | "forbidden" | "rate_limited" | "unavailable";
export type ShopifyResult<T> = ({ readonly kind: "ok" } & T) | { readonly kind: "failed"; readonly reason: ShopifyFailure };
export interface ShopifyClientConfig {
  readonly clientId: string; readonly clientSecret: string; readonly apiVersion: string;
  readonly fetch?: typeof fetch; readonly timeoutMs?: number;
}

const MAX_BYTES = 512 * 1024;
const TOKEN_EXCHANGE = "urn:ietf:params:oauth:grant-type:token-exchange";
const ID_TOKEN = "urn:ietf:params:oauth:token-type:id_token";
const OFFLINE = "urn:shopify:params:oauth:token-type:offline-access-token";
const ONLINE = "urn:shopify:params:oauth:token-type:online-access-token";
const STATUS_FAIL: Record<number, ShopifyFailure> = { 401: "unauthorized", 403: "forbidden", 429: "rate_limited" };
const fail = (reason: ShopifyFailure) => ({ kind: "failed" as const, reason });
const str = (v: unknown, max = 4096): string | undefined => (typeof v === "string" && v.length > 0 && v.length <= max ? v : undefined);
const seconds = (v: unknown): number | undefined => (typeof v === "number" && Number.isInteger(v) && v > 0 && v < 2 ** 31 ? v : undefined);
const parseTokens = (parseFail: ShopifyFailure) => (json: unknown): ShopifyResult<{ tokens: ShopifyTokens }> => {
  const o = asObj(json);
  const [accessToken, refreshToken] = [str(o?.["access_token"]), str(o?.["refresh_token"])];
  const [expiresInSeconds, refreshExpiresInSeconds] = [seconds(o?.["expires_in"]), seconds(o?.["refresh_token_expires_in"])];
  return accessToken && refreshToken && expiresInSeconds && refreshExpiresInSeconds
    ? { kind: "ok", tokens: { accessToken, refreshToken, expiresInSeconds, refreshExpiresInSeconds, scope: str(o?.["scope"], 1000) ?? "" } }
    : fail(parseFail);
};

export function createShopifyClient(config: ShopifyClientConfig) {
  const doFetch = config.fetch ?? fetch, timeoutMs = config.timeoutMs ?? 6 * SECOND;
  async function send(shop: string, path: string, headers: Record<string, string>, body: unknown, signal?: AbortSignal) {
    if (!SHOP_DOMAIN.test(shop)) throw new Error("Not a myshopify.com domain");
    const res = await fetchBounded(doFetch, `https://${shop}${path}`, {
      method: "POST", headers: { accept: "application/json", "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    }, { timeoutMs, ...(signal ? { signal } : {}), maxBytes: MAX_BYTES });
    return res.ok ? { status: res.status, json: res.json.ok ? res.json.value : null } : "network" as const;
  }
  async function tokenCall<T>(
    shop: string, body: Record<string, unknown>, parse: (json: unknown) => ShopifyResult<T>, signal?: AbortSignal,
  ): Promise<ShopifyResult<T>> {
    const ans = await send(shop, "/admin/oauth/access_token", {},
      { client_id: config.clientId, client_secret: config.clientSecret, ...body }, signal);
    if (ans === "network") return fail("unavailable");
    // 400/401 means the grant is dead unless Shopify blames our own client credentials.
    if ((ans.status === 400 || ans.status === 401) && asObj(ans.json)?.["error"] !== "invalid_client") return fail("invalid_grant");
    return ans.status === 200 ? parse(ans.json) : fail(STATUS_FAIL[ans.status] ?? "unavailable");
  }
  const exchange = (idToken: string, requested: string) =>
    ({ grant_type: TOKEN_EXCHANGE, subject_token: idToken, subject_token_type: ID_TOKEN, requested_token_type: requested });

  async function graphql(
    shop: string, accessToken: string, query: string, variables: Record<string, unknown> = {}, signal?: AbortSignal,
  ): Promise<ShopifyResult<{ data: Record<string, unknown> }>> {
    const ans = await send(shop, `/admin/api/${config.apiVersion}/graphql.json`,
      { "x-shopify-access-token": accessToken }, { query, variables }, signal);
    if (ans === "network") return fail("unavailable");
    if (ans.status !== 200) return fail(STATUS_FAIL[ans.status] ?? "unavailable");
    const root = asObj(ans.json), errors = root?.["errors"];
    if (Array.isArray(errors) && errors.length > 0) {
      const codes = errors.map((e) => str(asObj(asObj(e)?.["extensions"])?.["code"], 60));
      return fail(codes.includes("THROTTLED") ? "rate_limited" : codes.includes("ACCESS_DENIED") ? "forbidden" : "unavailable");
    }
    const data = asObj(root?.["data"]);
    return data ? { kind: "ok", data } : fail("unavailable");
  }
  return {
    exchangeOffline: (shop: string, idToken: string, signal?: AbortSignal) =>
      tokenCall(shop, { ...exchange(idToken, OFFLINE), expiring: 1 }, parseTokens("non_expiring"), signal),
    exchangeOnline: (shop: string, idToken: string, signal?: AbortSignal): Promise<ShopifyResult<{ user: ShopifyUser }>> =>
      tokenCall<{ user: ShopifyUser }>(shop, exchange(idToken, ONLINE), (json) => {
        const u = asObj(asObj(json)?.["associated_user"]), id = u?.["id"];
        if (!u || (typeof id !== "number" && typeof id !== "string")) return fail("unavailable");
        return {
          kind: "ok",
          user: {
            id: String(id), email: str(u["email"], 320) ?? null,
            emailVerified: u["email_verified"] === true, accountOwner: u["account_owner"] === true,
          },
        };
      }, signal),
    refresh: (shop: string, refreshToken: string, signal?: AbortSignal) =>
      tokenCall(shop, { grant_type: "refresh_token", refresh_token: refreshToken }, parseTokens("unavailable"), signal),
    graphql,
    async readShop(shop: string, accessToken: string, signal?: AbortSignal): Promise<ShopifyResult<{ shop: ShopifyShop }>> {
      const out = await graphql(shop, accessToken, "query { shop { id name myshopifyDomain } }", {}, signal);
      if (out.kind !== "ok") return out;
      const s = asObj(out.data["shop"]);
      const [id, name, domain] = [str(s?.["id"], 100), str(s?.["name"], 500), str(s?.["myshopifyDomain"], 253)?.toLowerCase()];
      return id && SHOP_GID_RE.test(id) && name && domain && SHOP_DOMAIN.test(domain)
        ? { kind: "ok", shop: { id, name, domain } } : fail("unavailable");
    },
    async uninstall(shop: string, accessToken: string, signal?: AbortSignal): Promise<ShopifyResult<Record<never, never>>> {
      const out = await graphql(shop, accessToken, "mutation { appUninstall { app { id } userErrors { field message } } }", {}, signal);
      if (out.kind !== "ok") return out;
      return isAppUninstallPayloadConfirmed(out.data["appUninstall"]) ? { kind: "ok" } : fail("unavailable");
    },
  };
}
export type ShopifyClient = ReturnType<typeof createShopifyClient>;
