/** Embedded Shopify app proxy (connections.md C-21): forwards App Bridge bearer tokens without cookies. */
import { createHmac } from "node:crypto";
import {
  SHOPIFY_EMBEDDED_ADDRESS_HEADER, SHOPIFY_EMBEDDED_ADDRESS_SIGNATURE_HEADER,
  shopifyEmbeddedAddressMessage, shopifyIdTokenSchema, type ApiErrorCode,
} from "@zs/contracts";
import { type BodyTiming } from "./body";
import { EMPTY_STATUSES, apiReply, fetchUpstream, readJsonBody } from "./http";
import { trustProxyFromEnv } from "./live-config";
import { isSameOrigin } from "./origin";
import { DIRECT_ADDRESS, clientAddress } from "./rate-limit";

export const EMBEDDED_OPS: ReadonlySet<string> = new Set(["open", "orders", "create-hub", "sign-in", "redeem-claim"]);
const MAX_BODY_BYTES = 2048; const BODY_DEADLINE_MS = 10_000; const UPSTREAM_TIMEOUT_MS = 12_000;
const REFERRER = { "Referrer-Policy": "no-referrer" };
const RETRY_INVALID_SESSION = { "X-Shopify-Retry-Invalid-Session-Request": "1" };
const reply = (status: number, code: ApiErrorCode, extra: Record<string, string> = {}) =>
  apiReply(status, code, { ...REFERRER, ...(status === 401 ? RETRY_INVALID_SESSION : {}), ...extra });

export interface EmbeddedConfig {
  readonly apiUrl: string; readonly trustProxy: boolean;
  readonly addressSecret?: string | null; readonly fetch?: typeof fetch;
}
export function embeddedConfigFrom(vars: Record<string, string | undefined>): EmbeddedConfig | null {
  const apiUrl = vars.ZS_API_URL?.trim().replace(/\/+$/, "");
  if (!apiUrl) return null;
  const secret = vars.CONNECTIONS_EMBEDDED_ADDRESS_SECRET;
  return { apiUrl, trustProxy: trustProxyFromEnv(vars), addressSecret: secret !== undefined && secret.length >= 32 ? secret : null };
}

export async function proxyEmbedded(
  req: Request, op: string, config: EmbeddedConfig | null, timing: BodyTiming = {},
): Promise<Response> {
  if (config === null || !EMBEDDED_OPS.has(op)) return reply(404, "NotFound");
  if (req.method !== "POST") return reply(404, "NotFound", { Allow: "POST" });
  if (!isSameOrigin(req, config.trustProxy)) return reply(403, "Forbidden");
  const token = shopifyIdTokenSchema.safeParse(/^Bearer (\S+)$/.exec(req.headers.get("authorization") ?? "")?.[1]);
  if (!token.success) return reply(401, "Unauthorized");
  const bytes = await readJsonBody(req, MAX_BODY_BYTES, BODY_DEADLINE_MS, timing);
  if (bytes instanceof Response) return bytes;

  const headers = new Headers({ Authorization: `Bearer ${token.data}`, "Content-Type": "application/json" });
  const forwarded = config.trustProxy ? req.headers.get("x-forwarded-for") : null;
  if (forwarded) headers.set("X-Forwarded-For", forwarded);
  const addr = config.trustProxy && config.addressSecret ? clientAddress(req, true) : DIRECT_ADDRESS;
  if (config.addressSecret && addr !== DIRECT_ADDRESS && addr.length <= 64) {
    headers.set(SHOPIFY_EMBEDDED_ADDRESS_HEADER, addr);
    headers.set(SHOPIFY_EMBEDDED_ADDRESS_SIGNATURE_HEADER,
      createHmac("sha256", config.addressSecret).update(shopifyEmbeddedAddressMessage(addr, token.data)).digest("base64url"));
  }
  const upstream = await fetchUpstream(
    `${config.apiUrl}/public/v1/shopify/embedded/${op}`, { method: "POST", headers, body: bytes },
    config.fetch, UPSTREAM_TIMEOUT_MS, req.signal,
  );
  if (!upstream) return reply(502, "Internal");
  const resHeaders: Record<string, string> = {
    "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...REFERRER,
    ...(upstream.status === 401 ? RETRY_INVALID_SESSION : {}),
    "Content-Type": upstream.headers.get("content-type") ?? "application/json",
  };
  const retry = upstream.headers.get("retry-after");
  if (retry !== null && /^\d{1,6}$/.test(retry)) resHeaders["Retry-After"] = retry;
  return new Response(EMPTY_STATUSES.has(upstream.status) ? null : await upstream.arrayBuffer(), {
    status: upstream.status, headers: resHeaders,
  });
}
