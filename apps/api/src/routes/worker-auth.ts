import { createHash, timingSafeEqual } from "node:crypto";
import type { MiddlewareHandler } from "hono";
import { Unauthenticated } from "../auth.js";
import type { AppEnv } from "../app.js";

const digest = (value: string) => createHash("sha256").update(value).digest();

/** Constant-time bearer check over SHA-256 digests; refuses tokens shorter than 32 chars. */
export function workerBearerAuth(variable: string, token: string): MiddlewareHandler<AppEnv> {
  if (token.length < 32) throw new Error(`${variable} must be at least 32 characters`);
  const expected = digest(token);
  return async (c, next) => {
    const match = /^Bearer (\S+)$/.exec(c.req.header("Authorization") ?? "");
    if (!match || !timingSafeEqual(digest(match[1]!), expected)) throw new Unauthenticated();
    await next();
  };
}
