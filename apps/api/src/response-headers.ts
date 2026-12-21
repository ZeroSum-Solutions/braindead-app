import type { MiddlewareHandler } from "hono";

const PRIVATE_PREFIXES = [
  "/v1", "/worker/v1", "/browser-runner/v1", "/integrations/activepieces/v1", "/mcp", "/automation/v1", "/cron", "/internal", "/webhooks",
] as const;
const under = (path: string, prefixes: readonly string[]) => prefixes.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));

export const isPrivateApiPath = (path: string): boolean => under(path, PRIVATE_PREFIXES);
export const isCallbackPath = (path: string): boolean => under(path, ["/oauth"]);
const hasNoStore = (value: string | null) => value !== null && /(?:^|[\s,])no-store(?:$|[\s,])/i.test(value);

/** Sets nosniff everywhere, fail-closed `no-store` on private/callback paths, and `no-referrer` on `/oauth`. */
export const responseHeaders: MiddlewareHandler = async (c, next) => {
  await next();
  const path = c.req.path;
  if (!c.res.headers.has("X-Content-Type-Options")) c.header("X-Content-Type-Options", "nosniff");
  const callback = isCallbackPath(path);
  if ((callback || isPrivateApiPath(path)) && !hasNoStore(c.res.headers.get("Cache-Control"))) c.header("Cache-Control", "no-store");
  if (callback && !c.res.headers.has("Referrer-Policy")) c.header("Referrer-Policy", "no-referrer");
};
