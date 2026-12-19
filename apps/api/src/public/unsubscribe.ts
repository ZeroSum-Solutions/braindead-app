// List-Unsubscribe endpoint (delivery.md D-9, RFC 8058).
import { createHash } from "node:crypto";
import { Hono, type Context } from "hono";
import {
  createUnsubscribeSession, verifyUnsubscribeToken,
  type EdgeDependencies, type UnsubscribeSecrets,
} from "@zs/core";
import type { AppEnv } from "../app.js";
import { createClientAddress, type ClientIpConfig } from "./client-ip.js";
import { admitLimit, callerBucket, limitBody, noStore } from "./http.js";
import { createMemoryRateLimiter, DEFAULT_RATE_LIMITS, type RateLimiter, type RateLimits } from "./limiter.js";
import { PUBLIC_BODY_LIMIT } from "./routes.js";

export interface UnsubscribeConfig {
  readonly tokenSecrets: UnsubscribeSecrets;
  readonly clientIp?: ClientIpConfig;
  readonly limits?: Partial<RateLimits>;
  readonly limiter?: RateLimiter;
}

const STYLE = "body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem}"
  + "button{font:inherit;padding:.5rem 1rem;cursor:pointer}";
export const UNSUBSCRIBE_PAGE_CSP = [
  "default-src 'none'", `style-src 'sha256-${createHash("sha256").update(STYLE).digest("base64")}'`,
  "form-action 'self'", "base-uri 'none'", "frame-ancestors 'none'",
].join("; ");
const PAGE_HEADERS = {
  "Content-Security-Policy": UNSUBSCRIBE_PAGE_CSP,
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};
const page = (title: string, body: string) => [
  '<!doctype html>', '<html lang="en">', '<head>', '<meta charset="utf-8">',
  '<meta name="viewport" content="width=device-width, initial-scale=1">', '<meta name="robots" content="noindex">',
  `<title>${title}</title>`, `<style>${STYLE}</style>`, '</head>', '<body>', body, '</body>', '</html>', '',
].join("\n");

export const CONFIRM_HTML = page("Unsubscribe", [
  '<h1>Unsubscribe</h1>', '<p>Stop emails from this business to this address?</p>',
  '<form method="post">', '<input type="hidden" name="List-Unsubscribe" value="One-Click">',
  '<button type="submit">Unsubscribe</button>', '</form>',
].join("\n"));
export const DONE_HTML = page("Unsubscribed",
  '<h1>You are unsubscribed</h1>\n<p>This business will send no more emails to this address.</p>');

export function unsubscribeRoutes(
  edge: EdgeDependencies,
  config: UnsubscribeConfig,
  requestEdge: (c: Context<AppEnv>) => EdgeDependencies,
) {
  const limits: RateLimits = { ...DEFAULT_RATE_LIMITS, ...config.limits };
  const limiter = config.limiter ?? createMemoryRateLimiter(edge.clock);
  const resolveIp = createClientAddress(config.clientIp);

  // Valid tokens charge their delivery (not IP) so shared mailbox-provider servers never collide.
  const admit = async (c: Context<AppEnv>, token: string, kind: "read" | "write") => {
    const ref = verifyUnsubscribeToken(config.tokenSecrets, token);
    const charge = !ref
      ? { key: `unsubscribe-forged:${callerBucket(c, resolveIp).bucket}`, rule: limits.addressWrites }
      : {
        key: `unsubscribe-${kind}:${ref.tenantId}:${ref.deliveryId}`,
        rule: kind === "write" ? limits.addressWrites : limits.addressReads,
      };
    await admitLimit(limiter, edge, c, [charge]);
    return createUnsubscribeSession(requestEdge(c), config.tokenSecrets);
  };

  return new Hono<AppEnv>().use("/unsubscribe/*", noStore).use("/unsubscribe/*", limitBody(PUBLIC_BODY_LIMIT))
    .get("/unsubscribe/:token", async (c) => {
      const token = c.req.param("token");
      await (await admit(c, token, "read")).check(token);
      return c.html(CONFIRM_HTML, 200, PAGE_HEADERS);
    })
    .post("/unsubscribe/:token", async (c) => {
      const token = c.req.param("token");
      const session = await admit(c, token, "write");
      await c.req.arrayBuffer();
      await session.unsubscribe(token);
      return c.html(DONE_HTML, 200, PAGE_HEADERS);
    });
}
