import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { createApp, createHs256Verifier } from "../src/app.js";
import { connectionsInternalRoutes } from "../src/connections/internal.js";
import { shopifyWebhookRoutes } from "../src/connections/shopify-webhook.js";
import { isPrivateApiPath, responseHeaders } from "../src/response-headers.js";
import { call, clock, ORIGIN, SECRET, useHarness } from "./setup/t11-helpers.js";

describe("responseHeaders on real app & rules", () => {
  const getH = useHarness({ publicIntake: {} });

  it("sets nosniff, Cache-Control, CORS, 500/503, and connections self-headers on the real app", async () => {
    const h = getH();
    for (const [send, status, cache, ct] of [
      [() => call(h.app, "GET", "/v1/me", { token: h.a.token }), 200, "no-store", "application/json"],
      [() => call(h.app, "GET", "/v1/me"), 401, "no-store", null],
      [() => call(h.app, "GET", "/v1/no-such-route", { token: h.a.token }), 404, "no-store", null],
      [() => call(h.app, "POST", "/v1/crm/contacts", { token: h.a.token, key: randomUUID(), body: { nope: true } }), 400, "no-store", null],
      [() => call(h.app, "GET", "/healthz"), 200, null, null], [() => call(h.app, "GET", "/no-such-route"), 404, null, null],
    ] as [() => ReturnType<typeof call>, number, string | null, string | null][]) {
      const res = await send();
      expect([res.status, res.headers.get("X-Content-Type-Options"), res.headers.get("Cache-Control")]).toEqual([status, "nosniff", cache]);
      if (status === 401) expect(res.headers.get("WWW-Authenticate")).toBe("Bearer");
      if (ct) expect(res.headers.get("Content-Type")).toContain(ct);
    }
    const preflight = await h.app.request("/v1/me", {
      method: "OPTIONS", headers: { Origin: ORIGIN, "Access-Control-Request-Method": "GET" },
    });
    const script = await h.app.request("/booker.js");
    const bare = createApp({
      verifier: createHs256Verifier(SECRET, { clock }), sessionCheck: { isLive: () => Promise.reject(new Error("unused")) }, clock,
      db: { tenant: () => Promise.reject(new Error("unused")), withoutTenant: () => Promise.reject(new Error("unused")) },
      generateId: randomUUID, config: { allowedOrigins: [] }, ready: () => Promise.resolve(false), onError: () => undefined,
    });
    bare.get("/test/boom", () => { throw new Error("internal detail"); });
    const [boom, ready] = [await bare.request("/test/boom"), await bare.request("/readyz")];
    expect([preflight.headers.get("X-Content-Type-Options"), preflight.headers.get("Access-Control-Allow-Origin"),
      script.status, script.headers.get("Cache-Control"), script.headers.get("X-Content-Type-Options"), script.headers.get("Content-Type"),
      boom.status, boom.headers.get("X-Content-Type-Options"), (await boom.text()).includes("internal detail"),
      ready.status, ready.headers.get("X-Content-Type-Options"), ready.headers.get("Cache-Control"), ready.headers.get("Retry-After")])
      .toEqual(["nosniff", ORIGIN, 200, "public, max-age=300", "nosniff", expect.stringContaining("javascript"),
        500, "nosniff", false, 503, "nosniff", "no-store", "1"]);

    const [internal, webhook] = [connectionsInternalRoutes({ worker: null, env: "preview", secrets: { current: "" }, clock }),
      shopifyWebhookRoutes({ native: null })];
    for (const res of [await internal.request("/internal/connections/link", { method: "POST" }),
      await internal.request("/internal/not-here"), await webhook.request("/webhooks/shopify", { method: "POST" })])
      expect([res.headers.get("X-Content-Type-Options"), res.headers.get("Cache-Control")]).toEqual(["nosniff", "no-store"]);
  });

  it("enforces responseHeaders rules, /oauth headers, and isPrivateApiPath", async () => {
    const app = new Hono();
    app.use("*", responseHeaders);
    for (const [p, hdr] of [["/v1/plain", {}], ["/v1/own", { "Cache-Control": "private, max-age=60", "X-Content-Type-Options": "nosniff" }],
      ["/v1/loud", { "Cache-Control": "private, no-store" }], ["/mcp", {}], ["/public/page", { "Cache-Control": "public, max-age=300" }],
      ["/integrations/activepieces/v1/flows", {}], ["/oauth/google/callback", {}]] as [string, Record<string, string>][])
      app.get(p, (c) => c.json({ ok: true }, 200, hdr));
    app.post("/webhooks/shopify", (c) => c.json({ ok: true }));
    app.get("/oauth/google/error", (c) => c.json({ ok: true }, 400, { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" }));
    app.get("/oauth/boom", () => { throw new Error("callback failed"); });
    app.onError((_e, c) => c.json({ error: "x" }, 500));

    for (const [method, path, cache] of [["GET", "/v1/plain", "no-store"], ["GET", "/v1/own", "no-store"],
      ["GET", "/v1/loud", "private, no-store"], ["GET", "/mcp", "no-store"], ["GET", "/public/page", "public, max-age=300"],
      ["GET", "/integrations/activepieces/v1/flows", "no-store"], ["POST", "/webhooks/shopify", "no-store"]] as const) {
      const res = await app.request(path, { method });
      expect([res.headers.get("Cache-Control"), res.headers.get("X-Content-Type-Options")], path).toEqual([cache, "nosniff"]);
    }
    for (const path of ["/oauth/google/callback", "/oauth/google/error", "/oauth/boom"]) {
      const res = await app.request(path);
      expect([res.headers.get("Cache-Control"), res.headers.get("Referrer-Policy"), res.headers.get("X-Content-Type-Options")], path)
        .toEqual(["no-store", "no-referrer", "nosniff"]);
    }
    for (const [path, exp] of [["/v1", true], ["/v1/crm/contacts", true], ["/mcp", true], ["/cron/billing", true],
      ["/webhooks/shopify", true], ["/integrations/activepieces/v1/x", true], ["/integrations/activepieces", false],
      ["/webhooksx", false], ["/v10/x", false], ["/mcpx", false], ["/public/v1/book", false], ["/healthz", false]] as [string, boolean][])
      expect(isPrivateApiPath(path), path).toBe(exp);
  });
});
