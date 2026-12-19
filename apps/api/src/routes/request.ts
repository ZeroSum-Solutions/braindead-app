import { Hono, type Context, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { UnreadBody, apiErrorBody, validationError } from "@zs/core";
import type { AppEnv } from "../app.js";
import { readBodyBytes } from "../mcp/routes.js";

export type AppContext = Context<AppEnv>;
export type RouteDef = readonly [
  method: "get" | "post" | "put" | "delete", path: string, fn: (c: AppContext) => Promise<unknown>, status?: 200 | 201,
];
export async function jsonBody(c: Context): Promise<unknown> {
  if (!/^application\/json\b/i.test(c.req.header("Content-Type") ?? ""))
    throw validationError("Invalid request", [{ path: [], message: "Content-Type must be application/json" }]);
  try { return await c.req.json(); }
  catch { throw validationError("Invalid request", [{ path: [], message: "Body is not valid JSON" }]); }
}
/** Deferred variant so permission checks run (403) before body parse errors (400). */
export async function deferredJsonBody(c: Context): Promise<unknown> {
  try { return await jsonBody(c); } catch (error) { return new UnreadBody(error); }
}
export const idempotencyKey = (c: Context): string | undefined => c.req.header("Idempotency-Key");
export const pid = (c: Context, name = "id") => c.req.param(name) ?? "";
export const noStore: MiddlewareHandler<AppEnv> = async (c, next) => { await next(); c.header("Cache-Control", "no-store"); };
export const limitBody = (maxSize: number, message = "Request body is too large", details?: Parameters<typeof apiErrorBody>[2]) =>
  bodyLimit({ maxSize, onError: (c) => c.json(apiErrorBody("ValidationFailed", message, details), 413) });
export const readStreamBytes = (req: Request, limit: number) => readBodyBytes(req, limit).catch(() => new Uint8Array(0));
export const bin = (c: Context, body: Uint8Array | ReadableStream<Uint8Array>, contentType: string, size: number, extra: Record<string, string> = {}) =>
  c.body(body as Uint8Array<ArrayBuffer>, 200, { "Content-Type": contentType, "Content-Length": String(size), "Cache-Control": "no-store", ...extra });
export const routes = (defs: readonly RouteDef[], app = new Hono<AppEnv>()) => {
  for (const [m, p, fn, s] of defs) app[m](p, async (c) => c.json(await fn(c), s ?? 200));
  return app;
};
export const makeApp = (setup?: (app: Hono<AppEnv>) => Hono<AppEnv>) => (setup ? setup(new Hono<AppEnv>()) : new Hono<AppEnv>());
