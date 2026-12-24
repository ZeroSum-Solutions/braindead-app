// Dashboard sign-in link rate limiter endpoint (hub-launch L9).
import { ActionError, SIGN_IN_DIRECT_ADDRESS, SIGN_IN_WINDOW_MS, signInAdmitBodySchema, ValidationFailed } from "@zs/contracts";
import { apiErrorBody, type EdgeDependencies } from "@zs/core";
import { Hono } from "hono";
import type { AppEnv } from "../app.js";
import { jsonBody } from "../routes/request.js";
import { addressBucket, canonicalIp } from "./client-ip.js";
import { admitLimit, limitBody, NO_STORE, noStore, sharedBearer } from "./http.js";
import { createMemoryRateLimiter, type RateLimiter } from "./limiter.js";
import { RateLimited } from "./routes.js";

export const SIGN_IN_LIMIT_PREFIX = "/public/v1/sign-in";
export interface SignInLimitConfig {
  readonly secrets: { readonly current: string; readonly previous?: string }; readonly limiter?: RateLimiter;
}

export function signInLimitRoutes(edge: EdgeDependencies, config: SignInLimitConfig) {
  const limiter = config.limiter ?? createMemoryRateLimiter(edge.clock);
  const authorized = sharedBearer(config.secrets);
  return new Hono<AppEnv>().use("*", noStore).use("*", limitBody(1024, NO_STORE)).post("/admit", async (c) => {
    if (!authorized(c)) return c.json(apiErrorBody("Unauthorized", "Invalid credentials"), 401, NO_STORE);
    try {
      const parsed = signInAdmitBodySchema.safeParse(await jsonBody(c));
      if (!parsed.success) throw new ValidationFailed("Invalid sign-in limit request");
      const { address, perAddress, global } = parsed.data;
      const ip = canonicalIp(address);
      const who = ip === null ? SIGN_IN_DIRECT_ADDRESS : addressBucket(ip);
      await admitLimit(limiter, edge, c, [
        { key: `sign-in-address:${who}`, rule: { limit: perAddress, windowMs: SIGN_IN_WINDOW_MS } },
        { key: "sign-in-global", rule: { limit: global, windowMs: SIGN_IN_WINDOW_MS } },
      ]);
      return c.body(null, 204);
    } catch (error) {
      if (error instanceof RateLimited)
        return c.json(apiErrorBody("RateLimited", "Too many requests"), 429, {
          ...NO_STORE, "Retry-After": String(error.retryAfterSeconds),
        });
      if (error instanceof ActionError && error.code === "ValidationFailed")
        return c.json(apiErrorBody("ValidationFailed", error.message, { ...error.details }), 400, NO_STORE);
      throw error;
    }
  });
}
