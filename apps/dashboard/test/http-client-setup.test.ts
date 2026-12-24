// Setup (IT-6/10/11), business profile (BP-5/6/10/16..19), and media (IM-22) HTTP routes.
import { INDUSTRY_TEMPLATE_IDS, INDUSTRY_TEMPLATES, industryTemplatePreview } from "@zs/contracts";
import { describe, expect, it } from "vitest";
import { isApiError, isStaleRevision } from "../src/lib/api/errors";
import {
  act, ACTION_ID, apiErr, approvalRow, conflict, CONTACT_ID, dealBase, errOf, expectCalls, hdr, httpClient,
  INVALID, json, NF, notFound, PIPELINE_ID, rej, RESOURCE_ID, STAGE_A, TENANT_ID, uid, USER_ID,
} from "./fixture-kit";

const PAGE = uid(4, "a1b2c3d4-1a3f-4b5c-9d7e");
const templates = INDUSTRY_TEMPLATE_IDS.map((id) => industryTemplatePreview(INDUSTRY_TEMPLATES[id]));
const applied = { templateId: "jewelry", templateVersion: 1, timeZone: "Europe/London", appliedAt: "2026-11-07T10:00:00.000Z",
  pipelineId: PIPELINE_ID, stageIds: [STAGE_A], resourceId: RESOURCE_ID, bookingPageId: PAGE, messageTemplateIds: [] };
const appliedRead = { templateId: "jewelry", templateVersion: 1, appliedAt: "2026-11-07T10:00:00.000Z", pipelineId: PIPELINE_ID,
  resourceId: RESOURCE_ID, bookingPageId: PAGE, bookingPageTitle: "Book a consultation",
  bookingUrl: "https://book.example.com/book/k", published: true };
const profile = { displayName: "Halden & Rowe", legalName: "Halden & Rowe Ltd", phoneE164: null, timeZone: "Europe/London", currency: "EUR",
  postalAddress: { line1: "12 Mill Lane", city: "Leeds", country: "GB" }, revision: 2, updatedAt: "2026-10-23T10:00:00.000Z" };
const NO_FACTS = { hours: null, tone: null, policies: [], factMarks: {} };
const withContent = { ...profile, description: "Fine jewelry since 1952.", services: ["Repairs", "Resizing"], ...NO_FACTS };
const mark = { setBy: ACTION_ID, setAt: "2026-11-22T10:00:00.000Z", revision: 3 };
const hours = { mon: { open: "09:00", close: "17:00" }, tue: null, wed: null, thu: null, fri: null, sat: null, sun: null };
const facts = { hours, tone: "Warm.", policies: [{ title: "Refunds", text: "Within 14 days.", ...mark }],
  factMarks: { hours: mark, tone: mark, color: mark } };

describe("http client: setup, business profile, and media", () => {
  it("reads/applies setup, publishes/edits pages, reads legacy pages, and creates deals", async () => {
    const { bookingPageTitle: _t, bookingUrl: _u, ...old } = appliedRead;
    const [pub, edited] = [{ pageId: PAGE, published: true, changed: true },
      { pageId: PAGE, title: "Visit us", description: null, changed: true }];
    const summary = { id: PAGE, title: "Book", published: true, disclosureVersion: "v1", resourceIds: [RESOURCE_ID],
      publicKey: "k", bookingUrl: "https://x.test/book/k", embedScript: "<script>", embedIframe: "<iframe>" };
    const dealReq = { contactId: CONTACT_ID, pipelineId: PIPELINE_ID, stageId: STAGE_A, title: "Ring resize" };
    const deal = dealBase(1, { contactId: CONTACT_ID, title: "Ring resize" });
    const { api, calls } = httpClient([
      json(200, { applied: null, timeZone: null, templates }),
      json(200, { applied: appliedRead, timeZone: "Europe/London", templates }),
      json(200, { applied: old, timeZone: null, templates }), json(200, act(applied, { replayed: true })),
      conflict({ reason: "template_already_applied", templateId: "crafts" }), conflict({ reason: "setup_facts_differ" }),
      apiErr(422, "ValidationFailed", { reason: "invalid_time_zone" }),
      json(200, act(pub, { replayed: false })), json(200, act(edited, { replayed: false })),
      json(200, { items: [summary, { ...summary, id: RESOURCE_ID, description: "Pick a time." }] }), json(201, act(deal)),
    ]);
    const empty = await api.getSetup();
    expect([empty.applied, empty.templates.map((t) => t.id)]).toEqual([null, [...INDUSTRY_TEMPLATE_IDS]]);
    expect((await api.getSetup()).applied).toMatchObject({ bookingPageTitle: "Book a consultation", bookingUrl: appliedRead.bookingUrl });
    await rej(api.getSetup(), INVALID);
    const answer = await api.applyTemplate({ templateId: "jewelry", timeZone: "Europe/London" });
    expect([answer.replayed, answer.result.bookingPageId]).toEqual([true, PAGE]);
    const dup = await errOf(api.applyTemplate({ templateId: "jewelry", timeZone: "Europe/London" }));
    expect([isApiError(dup, "conflict") && dup.reason, dup.message])
      .toEqual(["template_already_applied", "This business already has a setup. It cannot be changed here."]);
    const general = { templateId: "general", timeZone: "Europe/London",
      facts: { expectedRevision: 2, displayName: "Rowe Pianos", description: "We tune pianos.", services: ["Tuning"], hours } };
    const other = await errOf(api.applyTemplate(general));
    expect([isApiError(other, "conflict") && other.reason, other.message])
      .toEqual(["setup_facts_differ", "This business is already set up with other details. You can change them in Settings."]);
    const zone = await errOf(api.applyTemplate({ templateId: "jewelry", timeZone: "Mars/Olympus" }));
    expect([isApiError(zone, "validation"), zone.message]).toEqual([true, "We do not know that time zone. Choose one from the list."]);
    expect([await api.setBookingPagePublished(PAGE, true, { idempotencyKey: "key-1" }),
      await api.updateBookingPage(PAGE, { title: "Visit us", description: null }, { idempotencyKey: "key-3" }),
      (await api.listBookingPages()).map((p) => p.description), await api.createDeal(dealReq, { idempotencyKey: "key-2" })])
      .toEqual([pub, edited, [null, "Pick a time."], deal]);
    expect(calls[0]!.url.search).toBe("?general=1");
    expectCalls([0, 3, 5, 7, 8, 10].map((i) => calls[i]!), [
      ["GET", "/api/v1/setup"],
      ["POST", "/api/v1/setup/apply", { noKey: true, body: { templateId: "jewelry", timeZone: "Europe/London" } }],
      ["POST", "/api/v1/setup/apply", { noKey: true, body: general }],
      ["POST", `/api/v1/setup/booking-pages/${PAGE}/published`, { key: "key-1", body: { published: true } }],
      ["PUT", `/api/v1/booking/pages/${PAGE}`, { key: "key-3", body: { changes: { title: "Visit us", description: null } } }],
      ["POST", "/api/v1/crm/deals", { key: "key-2", body: dealReq }]]);
  });

  it("reads/saves business profile, legacy shapes, unknown fact shapes, and stale_revision", async () => {
    const bad = [{ hours: { mon: null } }, { policies: { list: [] } }, { hours: { ...hours, mon: { open: "9:00", close: "17:00" } } },
      { factMarks: { ...facts.factMarks, tone: { setBy: ACTION_ID } } }, { factMarks: undefined }];
    const { api, calls } = httpClient([
      json(200, { ...withContent, taxId: "never shown" }), json(200, profile), json(200, act(profile)),
      json(200, { ...withContent, ...facts }), ...bad.map((over) => json(200, { ...withContent, ...facts, ...over })),
      notFound(), json(200, act(withContent)), conflict({ reason: "stale_revision", currentRevision: 3 }),
    ]);
    const legacy = { ...profile, description: null, services: [], ...NO_FACTS, factsUnavailable: true };
    const eur = { expectedRevision: 1, changes: { currency: "EUR" as const } };
    expect([await api.getBusiness(), await api.getBusiness(), await api.updateBusiness(eur, { idempotencyKey: "key-0" })])
      .toEqual([withContent, legacy, legacy]);
    const read = await api.getBusiness();
    expect(read).toEqual({ ...withContent, ...facts, factMarks: { hours: mark, tone: mark } });
    expect(read).not.toHaveProperty("factsUnavailable");
    for (const _ of bad) expect(await api.getBusiness()).toMatchObject({ hours: null, tone: null, policies: [], factsUnavailable: true });
    await rej(api.getBusiness(), NF);
    expect(await api.updateBusiness(eur, { idempotencyKey: "key-1" })).toEqual(withContent);
    const stale = await errOf(api.updateBusiness({ expectedRevision: 1, changes: { currency: "GBP" } }, { idempotencyKey: "key-2" }));
    expect(isStaleRevision(stale)).toBe(true);
    expectCalls([calls[0]!, calls[10]!], [["GET", "/api/v1/business"], ["PUT", "/api/v1/business", { key: "key-1", body: eur }]]);
  });

  it("uploads, lists, streams blobs, generates, requests approval, approves, and rejects media (IM-22)", async () => {
    const [ASSET, VARIANT, APPROVAL] = [2, 3, 4].map((n) => uid(n, "a1b2c3d4-1a3f-4b5c-9d7e")) as [string, string, string];
    const [SHA, AT] = ["b".repeat(64), "2026-10-24T10:00:00.000Z"];
    const asset = { id: ASSET, sha256: SHA, contentType: "image/png", byteLength: 4, width: 1, height: 1, origin: "upload",
      variantId: null, createdBy: USER_ID, createdAt: AT };
    const variant = { id: VARIANT, sourceAssetId: ASSET, sourceSha256: SHA, preset: "background_remove",
      params: { aspectRatio: "source" }, status: "queued", failureReason: null, sha256: null, matteSha256: null,
      backgroundSha256: null, adapter: null, modelId: null, modelLicense: null, workflowHash: null, promptText: null,
      providerJobId: null, priceMinor: 8, currency: "usd", vendorCostMicros: null, createdBy: USER_ID, createdAt: AT,
      stagedAt: null, expiresAt: null, approvedAt: null, promotedAt: null, rejectedAt: null };
    const approval = approvalRow(APPROVAL, "media.variant.approve", { tenantId: TENANT_ID, type: "media_variant", id: VARIANT },
      { payload: { variantId: VARIANT, sha256: SHA }, summary: "Approve an edited image", requestedAt: AT, expiresAt: AT });
    const file = new Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" }), bytes = new Uint8Array([1, 2, 3]);
    const decided = { ...approval, status: "approved", standing: "approved", decidedBy: USER_ID, decidedAt: AT,
      executedActionId: ACTION_ID };
    const genReq = { sourceAssetId: ASSET, preset: "studio_background_swap" as const,
      params: { aspectRatio: "source" as const, backgroundDescription: "Slate" } };
    const { api, calls } = httpClient([
      json(201, act(asset)), json(200, { items: [asset] }), json(200, { items: [variant] }), json(200, variant),
      new Response(bytes, { status: 200, headers: { "Content-Type": "image/webp" } }), notFound(),
      json(201, act(variant)), json(201, act(approval)), json(201, approval),
      json(200, { approval: act(decided), execution: act({ ...variant, status: "approved" }) }),
      json(200, act({ ...variant, status: "rejected", sha256: SHA, rejectedAt: AT })), conflict({ reason: "variant_changed" }),
    ]);
    expect(await api.uploadMediaAsset(file, { idempotencyKey: "k-up" })).toEqual(asset);
    expect(calls[0]!.init.body).toBe(file);
    await expect(api.uploadMediaAsset(new Blob(["x"], { type: "image/png" }), { idempotencyKey: "" })).rejects.toThrow(TypeError);
    expect([await api.listMediaAssets(), await api.listImageVariants(), await api.getImageVariant(VARIANT)])
      .toEqual([[asset], [variant], variant]);
    const blob = await api.getMediaAssetContent(ASSET);
    expect([blob.type, new Uint8Array(await blob.arrayBuffer()), hdr(calls[4])["Accept"]?.includes("image/png")])
      .toEqual(["image/webp", bytes, true]);
    await rej(api.getImageVariantContent(VARIANT), NF);
    await api.generateImageVariant(genReq, { idempotencyKey: "k-gen" });
    expect([(await api.requestVariantApproval({ variantId: VARIANT, sha256: SHA }, { idempotencyKey: "k-req" })).id,
      (await api.requestVariantApproval({ variantId: VARIANT, sha256: SHA }, { idempotencyKey: "k-req" })).id,
      (await api.approveApproval(APPROVAL, { idempotencyKey: "k-ok" })).approval.result.status,
      (await api.rejectImageVariant({ variantId: VARIANT, sha256: SHA }, { idempotencyKey: "k-rej" })).status])
      .toEqual([APPROVAL, APPROVAL, "approved", "rejected"]);
    await rej(api.rejectImageVariant({ variantId: VARIANT, sha256: SHA }, { idempotencyKey: "k-rej-2" }), {
      kind: "conflict", reason: "variant_changed",
      message: "This image changed since you looked at it. Look at it again before you decide." });
    expectCalls(calls.slice(0, 11), [["POST", "/api/v1/media/assets", { key: "k-up", contentType: "image/png" }],
      ["GET", "/api/v1/media/assets"], ["GET", "/api/v1/media/variants"], ["GET", `/api/v1/media/variants/${VARIANT}`],
      ["GET", `/api/v1/media/assets/${ASSET}/content`], ["GET", `/api/v1/media/variants/${VARIANT}/content`],
      ["POST", "/api/v1/media/variants", { key: "k-gen", body: genReq }],
      ["POST", `/api/v1/media/variants/${VARIANT}/approval`, { body: { sha256: SHA } }],
      ["POST", `/api/v1/media/variants/${VARIANT}/approval`],
      ["POST", `/api/v1/approvals/${APPROVAL}/approve`, { key: "k-ok", body: {} }],
      ["POST", `/api/v1/media/variants/${VARIANT}/reject`, { body: { sha256: SHA } }]]);
  });
});
