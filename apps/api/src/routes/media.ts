import { MEDIA_LIMITS } from "@zs/contracts";
import type { StoredImage } from "@zs/core";
import { bin, idempotencyKey as key, jsonBody as body, limitBody, makeApp, pid, routes, type AppContext } from "./request.js";

export const MEDIA_UPLOAD_PATH = "/v1/media/assets";
const content = (c: AppContext, img: StoredImage) =>
  bin(c, img.bytes, img.contentType, img.bytes.byteLength, { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" });
export const mediaRoutes = routes([
  ["get", "/assets", (c) => c.var.session.listMediaAssets()],
  ["post", "/variants", async (c) => c.var.session.generateImageVariant(await body(c), key(c)), 201],
  ["get", "/variants", (c) => c.var.session.listImageVariants()],
  ["get", "/variants/:id", (c) => c.var.session.getImageVariant(pid(c))],
  ["post", "/variants/:id/approval", async (c) => c.var.session.requestImageVariantApproval(pid(c), await body(c), key(c)), 201],
  ["post", "/variants/:id/reject", async (c) => c.var.session.rejectImageVariant(pid(c), await body(c), key(c))],
], makeApp((a) => a
  .post("/assets", limitBody(MEDIA_LIMITS.fileBytes, "Image is too large"), async (c) =>
    c.json(await c.var.session.uploadMediaAsset(new Uint8Array(await c.req.arrayBuffer()),
      (c.req.header("Content-Type") ?? "").split(";")[0]!.trim().toLowerCase(), key(c)), 201))
  .get("/assets/:id/content", async (c) => content(c, await c.var.session.readMediaAssetContent(pid(c))))
  .get("/variants/:id/content", async (c) => content(c, await c.var.session.readImageVariantContent(pid(c))))));
