// POST /webhooks/shopify (connections.md C-24): compliance topics and app/uninstalled.
import { Hono } from "hono";
import { apiErrorBody, type ShopifyNativeWorker } from "@zs/core";
import { responseHeaders } from "../response-headers.js";
import { readRequestBytes } from "./internal.js";

const MAX_WEBHOOK_BYTES = 256 * 1024;

export function shopifyWebhookRoutes(config: {
  readonly native: Pick<ShopifyNativeWorker, "webhook"> | null;
  readonly onError?: (error: unknown) => void;
  readonly readTimeoutMs?: number;
}) {
  return new Hono().use("*", responseHeaders).post("/webhooks/shopify", async (c) => {
    if (!config.native) return c.json(apiErrorBody("NotFound", "Route not found"), 404);
    c.header("Cache-Control", "no-store");
    const rawBody = await readRequestBytes(c, MAX_WEBHOOK_BYTES, config.readTimeoutMs, 413);
    if (rawBody instanceof Response) return rawBody;
    try {
      const out = await config.native.webhook({
        rawBody,
        hmac: c.req.header("x-shopify-hmac-sha256") ?? null,
        topic: c.req.header("x-shopify-topic") ?? null,
        shopDomain: c.req.header("x-shopify-shop-domain") ?? null,
        webhookId: c.req.header("x-shopify-webhook-id") ?? null,
      });
      return c.body(null, out.status);
    } catch (error) {
      config.onError?.(error);
      return c.body(null, 500);
    }
  });
}
