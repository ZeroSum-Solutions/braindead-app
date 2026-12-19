import { SITE_BLOB_MAX_BYTES } from "@zs/contracts";
import { apiErrorBody } from "@zs/core";
import { idempotencyKey as key, jsonBody as body, makeApp, pid, readStreamBytes, routes } from "./request.js";

/** H-16: raw-byte blob route excluded from app.ts's 64 KiB JSON limit. */
export const SITE_BLOB_PATH = /^\/v1\/sites\/[^/]+\/blobs\/[^/]+$/;
export const siteRoutes = routes([
  ["get", "/", (c) => c.var.session.listSites()],
  ["post", "/", async (c) => c.var.session.createSite(await body(c), key(c)), 201],
  ["get", "/:id", (c) => c.var.session.getSite(pid(c))],
  ["post", "/:id/preview", async (c) => c.var.session.previewSite(pid(c), await body(c))],
  ["get", "/:id/releases", (c) => c.var.session.listSiteReleases(pid(c))],
  ["post", "/:id/releases", async (c) => c.var.session.publishSite(pid(c), await body(c), key(c)), 201],
  ["get", "/:id/releases/:releaseId", (c) => c.var.session.getSiteRelease(pid(c), pid(c, "releaseId"))],
  ["post", "/:id/releases/:releaseId/activate", async (c) =>
    c.var.session.activateSiteRelease(pid(c), pid(c, "releaseId"), await body(c), key(c))],
  ["post", "/:id/sync", (c) => c.var.session.syncSite(pid(c))],
], makeApp((a) => a.put("/:id/blobs/:sha256", async (c) => {
  const bytes = await readStreamBytes(c.req.raw, SITE_BLOB_MAX_BYTES);
  if (bytes === null) return c.json(apiErrorBody("ValidationFailed", "Blob is too large"), 413);
  const blob = await c.var.session.putSiteBlob(pid(c), pid(c, "sha256"), bytes);
  return c.json(blob, blob.created ? 201 : 200);
})));
