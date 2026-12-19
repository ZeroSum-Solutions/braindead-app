import { createHash, timingSafeEqual } from "node:crypto";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { UnreadBody, apiErrorBody, validationError } from "@zs/core";
import { Unauthenticated } from "../auth.js";
import type { AppEnv } from "../app.js";
import { readBodyBytes } from "../request-body.js";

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
export const bin = (
  c: Context, body: Uint8Array | ReadableStream<Uint8Array>, contentType: string, size: number, extra: Record<string, string> = {},
) => c.body(body as Uint8Array<ArrayBuffer>, 200, {
  "Content-Type": contentType, "Content-Length": String(size), "Cache-Control": "no-store", ...extra,
});
export const routes = (defs: readonly RouteDef[], app = new Hono<AppEnv>()) => {
  for (const [m, p, fn, s] of defs) app[m](p, async (c) => c.json(await fn(c), s ?? 200));
  return app;
};
export const makeApp = (setup?: (app: Hono<AppEnv>) => Hono<AppEnv>) => (setup ? setup(new Hono<AppEnv>()) : new Hono<AppEnv>());
/** Shared H-16 site route set parameterized by param name and auth/body wrapper. */
export function mountSiteRoutes<S extends {
  getSite(id: string): Promise<unknown>; previewSite(id: string, b: unknown): Promise<unknown>;
  listSiteReleases(id: string): Promise<unknown>; publishSite(id: string, b: unknown, k?: string): Promise<unknown>;
  getSiteRelease(id: string, rel: string): Promise<unknown>; syncSite(id: string): Promise<unknown>;
  activateSiteRelease(id: string, rel: string, b: unknown, k?: string): Promise<unknown>;
  putSiteBlob(id: string, sha: string, bytes: Uint8Array): Promise<{ created: boolean }>;
}>(
  app: Hono<AppEnv>, param: string,
  run: (
    c: AppContext, mode: "none" | "json" | "blob",
    fn: (s: S, id: string, b: unknown) => Promise<{ value: unknown; status?: 200 | 201 }>,
  ) => Promise<Response>,
) {
  const r = (m: "get" | "post" | "put", p: string, mode: "none" | "json" | "blob",
    fn: (s: S, id: string, b: unknown, c: AppContext) => Promise<{ value: unknown; status?: 200 | 201 }>) =>
    app[m](`/:${param}${p}`, (c) => run(c, mode, (s, id, b) => fn(s, id, b, c)));
  r("get", "", "none", async (s, id) => ({ value: await s.getSite(id) }));
  r("post", "/preview", "json", async (s, id, b) => ({ value: await s.previewSite(id, b) }));
  r("get", "/releases", "none", async (s, id) => ({ value: await s.listSiteReleases(id) }));
  r("post", "/releases", "json", async (s, id, b, c) => ({ value: await s.publishSite(id, b, idempotencyKey(c)), status: 201 }));
  r("get", "/releases/:releaseId", "none", async (s, id, _b, c) => ({ value: await s.getSiteRelease(id, pid(c, "releaseId")) }));
  r("post", "/releases/:releaseId/activate", "json", async (s, id, b, c) =>
    ({ value: await s.activateSiteRelease(id, pid(c, "releaseId"), b, idempotencyKey(c)) }));
  r("post", "/sync", "none", async (s, id) => ({ value: await s.syncSite(id) }));
  r("put", "/blobs/:sha256", "blob", async (s, id, b, c) => {
    const blob = await s.putSiteBlob(id, pid(c, "sha256"), b as Uint8Array);
    return { value: blob, status: blob.created ? 201 : 200 };
  });
  return app;
}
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
