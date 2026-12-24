import { MEDIA_LIMITS, PENDING_GRANT_HEADER, SITE_BLOB_MAX_BYTES } from "@zs/contracts";
import { apiErrorBody, type StoredImage } from "@zs/core";
import {
  bin, deferredJsonBody, idempotencyKey as key, jsonBody as body, limitBody, makeApp, mountSiteRoutes, noStore, pid,
  readStreamBytes, routes, type AppContext, type RouteDef,
} from "./request.js";

// IE-24/IE-33: member inbox routes are the ONLY surface passing includeEmail: true.
const MEMBER_EMAIL = { includeEmail: true } as const;
const s = (c: AppContext) => c.var.session;
const imgOut = (c: AppContext, img: StoredImage) =>
  bin(c, img.bytes, img.contentType, img.bytes.byteLength, { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" });

/** H-16: raw-byte blob route excluded from app.ts's 64 KiB JSON limit. */
export const SITE_BLOB_PATH = /^\/v1\/sites\/[^/]+\/blobs\/[^/]+$/;
export const MEDIA_UPLOAD_PATH = "/v1/media/assets";

export const CORE_V1_ROUTES = [
  ["/v1/booking", routes([
    ["get", "/slots", (c) => s(c).findSlots(c.req.query())],
    ["get", "/resources", async (c) => ({ items: await s(c).listResources() })],
    ["get", "/pages", async (c) => ({ items: await s(c).listBookingPages() })],
    ["put", "/pages/:id", async (c) => s(c).updateBookingPage(pid(c), await deferredJsonBody(c), key(c))],
    ["get", "/bookings", (c) => s(c).listBookings(c.req.query())],
    ["post", "/bookings", async (c) => s(c).createBooking(await body(c), key(c)), 201],
    ["get", "/bookings/:id", (c) => s(c).getBooking(pid(c))],
    ...([
      ["contact/link", "linkBookingContact"], ["contact/unlink", "unlinkBookingContact"],
      ["cancel", "cancelBooking"], ["outcome", "setBookingOutcome"],
    ] as const).map(([sub, op]): RouteDef =>
      ["post", `/bookings/:id/${sub}`, async (c) => s(c)[op](pid(c), await body(c), key(c))]),
  ])],
  ["/v1/crm", routes([
    ["get", "/contacts", (c) => s(c).listContacts(c.req.query())],
    ["get", "/contacts/:id", (c) => s(c).getContact(pid(c))],
    ["get", "/pipelines", async (c) => ({ items: await s(c).listPipelines() })],
    ["post", "/pipelines/:id/stages", async (c) => s(c).createStage(pid(c), await body(c), key(c)), 201],
    ["post", "/pipelines/:id/stages/order", async (c) => s(c).reorderStages(pid(c), await body(c), key(c))],
    ...([["rename", "renameStage"], ["archive", "archiveStage"]] as const).map(([sub, op]): RouteDef =>
      ["post", `/stages/:id/${sub}`, async (c) => s(c)[op](pid(c), await body(c), key(c))]),
    ["post", "/stages/:id/restore", (c) => s(c).restoreStage(pid(c), key(c))],
    ["get", "/deals", (c) => s(c).listDeals(c.req.query())],
    ["post", "/deals", async (c) => s(c).createDeal(await body(c), key(c)), 201],
    ...([["stage", "moveDealStage"], ["details", "setDealDetails"]] as const).map(([sub, op]): RouteDef =>
      ["post", `/deals/:id/${sub}`, async (c) => s(c)[op](pid(c), await body(c), key(c))]),
  ], makeApp((a) => a.post("/contacts", async (c) => {
    const out = await s(c).upsertContact(await body(c), key(c));
    return c.json(out, out.result.created ? 201 : 200);
  })))],
  ["/v1/intake", routes([
    ["get", "/items", (c) => s(c).listIntakeItems(c.req.query())],
    ...([["link", "linkIntakeItem"], ["reject", "rejectIntakeItem"]] as const).map(([sub, op]): RouteDef =>
      ["post", `/items/:id/${sub}`, async (c) => s(c)[op](pid(c), await body(c), key(c))]),
  ])],
  ["/v1/inbox", routes([
    ["get", "/threads", (c) => s(c).listThreads(c.req.query(), MEMBER_EMAIL)],
    ["get", "/threads/:threadId", (c) => s(c).getThread(pid(c, "threadId"), MEMBER_EMAIL)],
    ["post", "/replies", async (c) => s(c).draftReply(await body(c), key(c)), 201],
    ["post", "/order-replies", async (c) => s(c).draftOrderReply(await body(c), key(c), c.var.signal), 201],
    ...([["approve", "approveReply"], ["discard", "discardReply"]] as const).map(([sub, op]): RouteDef =>
      ["post", `/replies/:id/${sub}`, async (c) => s(c)[op](pid(c), await body(c), key(c))]),
  ])],
  ["/v1/home", routes([
    ["get", "/results", (c) => s(c).homeResults(c.req.query())],
    ["get", "/briefing", (c) => s(c).homeBriefing(c.req.query())],
    ["post", "/briefing/open", async (c) => s(c).openBriefing(await body(c), key(c))],
  ])],
  ["/v1", routes([
    ["get", "/wallet", (c) => s(c).getWallet()],
    ["get", "/wallet/top-ups", (c) => s(c).listTopUps()],
    ["post", "/wallet/top-ups", async (c) => s(c).createTopUp(await body(c), key(c), c.var.signal), 201],
    ["get", "/billing/plan", (c) => s(c).getBillingPlan({
      features: c.req.query("features") === "1", freeTier: c.req.query("free") === "1",
    })],
    ["post", "/billing/plan/checkout", async (c) => s(c).startPlanCheckout(await body(c), key(c), c.var.signal), 201],
    ["post", "/billing/plan/tester-code", async (c) => s(c).redeemTesterCode(await body(c), key(c), c.var.signal), 201],
    ["post", "/billing/portal", (c) => s(c).openBillingPortal(c.var.signal)],
  ])],
  ["/v1/actions", routes([["get", "/", (c) => s(c).listActions(c.req.query())], ["get", "/:id", (c) => s(c).getAction(pid(c))]])],
  ["/v1/approvals", routes([
    ["get", "/", (c) => s(c).listApprovals(c.req.query())],
    ["post", "/", async (c) => s(c).requestApproval(await body(c), key(c)), 201],
    ["get", "/summary", (c) => s(c).countApprovals()],
    ["get", "/:id", (c) => s(c).getApproval(pid(c))],
    ...(["approve", "reject", "revoke"] as const).map((op): RouteDef => ["post", `/:id/${op}`, async (c) =>
      s(c)[`${op}Approval`](pid(c), await body(c), key(c))]),
  ])],
  ["/v1/alerts", routes([
    ["get", "/", (c) => s(c).getAlerts()],
    ["post", "/devices", async (c) => s(c).addAlertDevice(await body(c), key(c)), 201],
    ["delete", "/devices/:id", (c) => s(c).removeAlertDevice(pid(c), key(c))],
  ])],
  ["/v1/sources", routes([
    ["get", "/", (c) => s(c).listSources(c.req.query())],
    ["post", "/", async (c) => s(c).observeSource(await body(c), key(c))],
  ])],
  ["/v1", routes([
    ["get", "/calendar/connections", (c) => s(c).listCalendarConnections()],
    ["post", "/calendar/google/connect", async (c) => s(c).startGoogleConnect(await body(c), key(c))],
    ["get", "/calendar/google/pending", (c) => s(c).pendingGoogleConnect(c.req.header(PENDING_GRANT_HEADER))],
    ["post", "/calendar/google/confirm", async (c) => s(c).confirmGoogleConnect(c.req.header(PENDING_GRANT_HEADER), await body(c))],
    ["post", "/calendar/connections/:id/disconnect", (c) => s(c).disconnectCalendar(pid(c), key(c))],
  ], makeApp((a) => a.use("/calendar/google/connect", noStore).use("/calendar/google/pending", noStore)))],
  ["/v1", routes([
    ["get", "/me", (c) => s(c).me({ profile: c.req.query("include") === "profile" })],
    ["get", "/members", (c) => s(c).listMembers()],
    ["post", "/members", async (c) => s(c).inviteMember(await body(c), key(c)), 201],
    ["post", "/members/:id/role", async (c) => s(c).changeMemberRole(pid(c), await body(c), key(c))],
    ["delete", "/members/:id", (c) => s(c).removeMember(pid(c), key(c))],
  ])],
  ["/v1", routes([["get", "/business", (c) => s(c).getBusiness()], ["put", "/business", async (c) => s(c).updateBusiness(await body(c), key(c))]])],
  ["/v1/setup", routes([
    ["get", "/", (c) => s(c).getSetup({ general: c.req.query("general") === "1" })],
    ["post", "/booking-pages/:id/published", async (c) => s(c).setBookingPagePublished(pid(c), await body(c), key(c))],
  ], makeApp((a) => a.post("/apply", async (c) => {
    const applied = await s(c).applyTemplate(await body(c));
    return c.json(applied, applied.replayed ? 200 : 201);
  })))],
] as const;

export const siteRoutes = mountSiteRoutes(routes([
  ["get", "/", (c) => s(c).listSites()],
  ["post", "/", async (c) => s(c).createSite(await body(c), key(c)), 201],
]), "id", async (c, mode, fn) => {
  const parsed = mode === "none" ? undefined : mode === "json" ? await body(c) : await readStreamBytes(c.req.raw, SITE_BLOB_MAX_BYTES);
  if (mode === "blob" && parsed === null) return c.json(apiErrorBody("ValidationFailed", "Blob is too large"), 413);
  const { value, status = 200 } = await fn(s(c), pid(c), parsed);
  return c.json(value, status);
});

export const mediaRoutes = routes([
  ["get", "/assets", (c) => s(c).listMediaAssets()],
  ["post", "/variants", async (c) => s(c).generateImageVariant(await body(c), key(c)), 201],
  ["get", "/variants", (c) => s(c).listImageVariants()],
  ["get", "/variants/:id", (c) => s(c).getImageVariant(pid(c))],
  ["post", "/variants/:id/approval", async (c) => s(c).requestImageVariantApproval(pid(c), await body(c), key(c)), 201],
  ["post", "/variants/:id/reject", async (c) => s(c).rejectImageVariant(pid(c), await body(c), key(c))],
], makeApp((a) => a
  .post("/assets", limitBody(MEDIA_LIMITS.fileBytes, "Image is too large"), async (c) =>
    c.json(await s(c).uploadMediaAsset(new Uint8Array(await c.req.arrayBuffer()),
      (c.req.header("Content-Type") ?? "").split(";")[0]!.trim().toLowerCase(), key(c)), 201))
  .get("/assets/:id/content", async (c) => imgOut(c, await s(c).readMediaAssetContent(pid(c))))
  .get("/variants/:id/content", async (c) => imgOut(c, await s(c).readImageVariantContent(pid(c))))));
