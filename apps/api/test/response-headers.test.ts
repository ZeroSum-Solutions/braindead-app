import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp, createHs256Verifier } from "../src/app.js";
import { connectionsInternalRoutes } from "../src/connections/internal.js";
import { shopifyWebhookRoutes } from "../src/connections/shopify-webhook.js";
import { isPrivateApiPath, responseHeaders } from "../src/response-headers.js";
import { call, clock, createApiHarness, ORIGIN, SECRET, type ApiHarness } from "./helpers.js";

describe("responseHeaders on the real app", () => {
  let h: ApiHarness;
  beforeAll(async () => { h = await createApiHarness({ publicIntake: {} }); });
  afterAll(async () => { await h?.close(); });

  it.each([
    ["authenticated 200", () => call(h.app, "GET", "/v1/me", { token: h.a.token }), 200, "no-store", "application/json"],
    ["unauthenticated 401", () => call(h.app, "GET", "/v1/me"), 401, "no-store", null],
    ["unknown 404 behind auth", () => call(h.app, "GET", "/v1/no-such-route", { token: h.a.token }), 404, "no-store", null],
    ["handler 400", () => call(h.app, "POST", "/v1/crm/contacts",
      { token: h.a.token, key: randomUUID(), body: { nope: true } }), 400, "no-store", null],
    ["public /healthz", () => call(h.app, "GET", "/healthz"), 200, null, null],
    ["public 404", () => call(h.app, "GET", "/no-such-route"), 404, null, null],
  ])("%s sets nosniff and expected Cache-Control", async (_label, send, status, cache, contentType) => {
    const res = await send();
    expect([res.status, res.headers.get("X-Content-Type-Options"), res.headers.get("Cache-Control")])
      .toEqual([status, "nosniff", cache]);
    if (status === 401) expect(res.headers.get("WWW-Authenticate")).toBe("Bearer");
    if (contentType) expect(res.headers.get("Content-Type")).toContain(contentType);
  });

  it("preserves CORS preflight, public Cache-Control, 500/503, and connections self-headers", async () => {
    const preflight = await h.app.request("/v1/me", {
      method: "OPTIONS", headers: { Origin: ORIGIN, "Access-Control-Request-Method": "GET" },
    });
    expect([preflight.headers.get("X-Content-Type-Options"), preflight.headers.get("Access-Control-Allow-Origin")])
      .toEqual(["nosniff", ORIGIN]);
    const script = await h.app.request("/booker.js");
    expect([script.status, script.headers.get("Cache-Control"), script.headers.get("X-Content-Type-Options")])
      .toEqual([200, "public, max-age=300", "nosniff"]);
    expect(script.headers.get("Content-Type")).toContain("javascript");

    const bare = createApp({
      verifier: createHs256Verifier(SECRET, { clock }),
      sessionCheck: { isLive: () => Promise.reject(new Error("unused")) }, clock,
      db: { tenant: () => Promise.reject(new Error("unused")), withoutTenant: () => Promise.reject(new Error("unused")) },
      generateId: randomUUID, config: { allowedOrigins: [] }, ready: () => Promise.resolve(false), onError: () => undefined,
    });
    bare.get("/test/boom", () => { throw new Error("internal detail"); });
    const boom = await bare.request("/test/boom");
    expect([boom.status, boom.headers.get("X-Content-Type-Options")]).toEqual([500, "nosniff"]);
    expect(await boom.text()).not.toContain("internal detail");
    const ready = await bare.request("/readyz");
    expect([ready.status, ready.headers.get("X-Content-Type-Options"), ready.headers.get("Cache-Control"),
      ready.headers.get("Retry-After")]).toEqual([503, "nosniff", "no-store", "1"]);

    const internal = connectionsInternalRoutes({ worker: null, env: "preview", secrets: { current: "" }, clock });
    const webhook = shopifyWebhookRoutes({ native: null });
    for (const res of [await internal.request("/internal/connections/link", { method: "POST" }),
      await internal.request("/internal/not-here"), await webhook.request("/webhooks/shopify", { method: "POST" })])
      expect([res.headers.get("X-Content-Type-Options"), res.headers.get("Cache-Control")]).toEqual(["nosniff", "no-store"]);
  });
});

describe("responseHeaders rules", () => {
  const app = new Hono();
  app.use("*", responseHeaders);
  for (const [p, h] of [
    ["/v1/plain", {}], ["/v1/own", { "Cache-Control": "private, max-age=60", "X-Content-Type-Options": "nosniff" }],
    ["/v1/loud", { "Cache-Control": "private, no-store" }], ["/mcp", {}],
    ["/public/page", { "Cache-Control": "public, max-age=300" }],
    ["/integrations/activepieces/v1/flows", {}], ["/oauth/google/callback", {}],
  ] as [string, Record<string, string>][]) app.get(p, (c) => c.json({ ok: true }, 200, h));
  app.post("/webhooks/shopify", (c) => c.json({ ok: true }));
  app.get("/oauth/google/error", (c) => c.json({ ok: true }, 400, { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" }));
  app.get("/oauth/boom", () => { throw new Error("callback failed"); });
  app.onError((_e, c) => c.json({ error: "x" }, 500));

  it.each([
    ["GET", "/v1/plain", "no-store"], ["GET", "/v1/own", "no-store"], ["GET", "/v1/loud", "private, no-store"],
    ["GET", "/mcp", "no-store"], ["GET", "/public/page", "public, max-age=300"],
    ["GET", "/integrations/activepieces/v1/flows", "no-store"], ["POST", "/webhooks/shopify", "no-store"],
  ])("%s %s -> Cache-Control %s", async (method, path, cache) => {
    const res = await app.request(path, { method });
    expect([res.headers.get("Cache-Control"), res.headers.get("X-Content-Type-Options")]).toEqual([cache, "nosniff"]);
  });
  it("keeps callback headers on /oauth answers including errors", async () => {
    for (const path of ["/oauth/google/callback", "/oauth/google/error", "/oauth/boom"]) {
      const res = await app.request(path);
      expect([res.headers.get("Cache-Control"), res.headers.get("Referrer-Policy"), res.headers.get("X-Content-Type-Options")], path)
        .toEqual(["no-store", "no-referrer", "nosniff"]);
    }
  });
  it.each<[string, boolean]>([
    ["/v1", true], ["/v1/crm/contacts", true], ["/mcp", true], ["/cron/billing", true],
    ["/webhooks/shopify", true], ["/integrations/activepieces/v1/x", true],
    ["/integrations/activepieces", false], ["/webhooksx", false], ["/v10/x", false],
    ["/mcpx", false], ["/public/v1/book", false], ["/healthz", false],
  ])("isPrivateApiPath(%s) -> %s", (path, expected) => { expect(isPrivateApiPath(path)).toBe(expected); });
});
