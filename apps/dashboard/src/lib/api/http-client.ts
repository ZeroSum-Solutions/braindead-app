import { z } from "zod";
import {
  MARKED_FACTS, actionLogEntrySchema, actionLogPageSchema, agentKindStatusOutputSchema, agentKindStatusSchema,
  applyTemplateResponseSchema, approvalOutputSchema, approvalRecordSchema, approveApprovalResponseSchema,
  billingPlanSchema, billingPortalResponseSchema, bookingContactOutputSchema, bookingDetailSchema,
  bookingPageSchema, bookingPageSummarySchema, browserRunDetailSchema, browserRunListSchema,
  browserRunOutputSchema, browserStatusOutputSchema, browserStatusSchema, browserTargetOutputSchema,
  businessHoursSchema, businessPolicySchema, businessProfileReadSchema, calendarConnectionListSchema,
  calendarConnectionSchema, cancelBookingOutputSchema, connectConnectionResponseSchema,
  connectGoogleCalendarResponseSchema, connectionListSchema, connectionSchema, contactEnrichmentSchema,
  contactPageSchema, contactRecordSchema, createBookingOutputSchema, createDealOutputSchema,
  createOrFindContactOutputSchema, dealPageSchema, enrichmentProposalListSchema, enrichmentRequestRecordSchema,
  factMarkSchema, followUpRunDetailSchema, followUpRunPageSchema, followUpRunSchema, followUpStatusOutputSchema,
  followUpStatusSchema, homeResultsSchema, imageVariantOutputSchema, imageVariantSchema, intakeDiscardResultSchema,
  intakeItemOutputSchema, intakeItemPageSchema, intakeJobDetailSchema, intakeJobListSchema, kindDecisionSchema,
  mediaAssetOutputSchema, mediaAssetSchema, moveDealStageOutputSchema, pendingConnectionSchema,
  pendingGoogleConnectSchema, pipelineSummarySchema, replyOutputSchema, resourceSummarySchema,
  setBookingOutcomeOutputSchema, setBookingPagePublishedResponseSchema, setDealDetailsOutputSchema,
  setupReadSchema, siteListSchema, siteOutputSchema, sitePreviewSchema, siteReleaseDetailSchema,
  siteReleaseListSchema, siteReleaseResponseSchema, siteSyncResponseSchema, slotsResponseSchema,
  stageOutputSchema, startPlanCheckoutResponseSchema, templateStateSchema, templateSuggestionSchema,
  threadDetailSchema, threadIdSchema, threadPageSchema, transcriptionDetailSchema, transcriptionListSchema,
  updateBookingPageResponseSchema, uuidSchema, walletSummarySchema,
  type FactMarks, type PipelineSummary,
} from "@zs/contracts";
import {
  ApiError, contactNotFound, defaultMessage, errorFromBody, isApiError, proposalNotFound, runNotFound, threadNotFound,
} from "./errors";
import {
  ACTION_PAGE_SIZE, CONTACT_PAGE_SIZE, RUN_PAGE_SIZE, THREAD_PAGE_SIZE, toUpsertContactRequest,
  type BusinessProfileView, type ListResult, type ReadOptions, type WriteOptions, type ZsApi,
} from "./types";

export interface HttpClientConfig {
  baseUrl: string;
  getToken?: () => string | null;
  fetch?: typeof fetch;
}
type Method = "GET" | "POST" | "PUT" | "DELETE";
type Keyless = "read_only" | "server_keyed" | "repeatable" | "attempt_scoped";
type Query = Record<string, string | number | undefined>;
interface RequestSpec<T extends z.ZodType> {
  method: Method; path: string; query?: Query | undefined; body?: unknown; raw?: Blob;
  idempotencyKey?: string; keyless?: Keyless; schema: T; signal?: AbortSignal | undefined;
}

// Loose wrappers strip unknown keys from newer APIs (BP-10, P-24).
const listOf = <S extends z.ZodType>(item: S) => z.object({ items: z.array(item) });
const actionOf = <S extends z.ZodType>(result: S) => z.object({ actionId: uuidSchema, result });
const bookingPageListSchema = listOf(bookingPageSummarySchema.extend({ description: z.string().nullable().default(null) }));
const kindRunDetailSchema = followUpRunSchema.extend({ decisions: z.array(kindDecisionSchema) });
const variantApprovalSchema = z.union([approvalOutputSchema.transform((o) => o.result), approvalRecordSchema]);
const managedOutcomeSchema = z.object({
  connection: z.enum(["connected", "confirm", "pending", "error"]), reason: z.string().max(40).optional(),
});
const cancelManagedSchema = z.union([z.undefined(), z.strictObject({ cancelled: z.boolean(), revokeFailed: z.boolean() })]);
const NOTHING_CANCELLED = { cancelled: false, revokeFailed: false };
const policiesRead = z.array(businessPolicySchema);
const COMPANY_FACT_KEYS = ["hours", "tone", "policies"] as const;
const sortStages = <T extends { position: number }>(list: T[]) => [...list].sort((a, b) => a.position - b.position);
const byPosition = (p: PipelineSummary): PipelineSummary => ({
  ...p, stages: sortStages(p.stages), archivedStages: sortStages(p.archivedStages),
});

/** Unreadable or absent company facts set `factsUnavailable` so Settings never wipes stored values on save. */
function withContent(profile: z.output<typeof businessProfileReadSchema>): BusinessProfileView {
  const { description, services, hours, tone, policies, factMarks, ...rest } = profile;
  const wk = businessHoursSchema.nullable().safeParse(hours);
  const [nt, ls] = [z.string().nullable().safeParse(tone), policiesRead.safeParse(policies)];
  const raw = factMarks !== null && typeof factMarks === "object" && !Array.isArray(factMarks)
    ? (factMarks as Record<string, unknown>) : null;
  const marks: FactMarks = {};
  for (const fact of MARKED_FACTS) { const m = factMarkSchema.safeParse(raw?.[fact]); if (m.success) marks[fact] = m.data; }
  const marksRead = raw !== null && COMPANY_FACT_KEYS.every((k) => raw[k] === undefined || marks[k] !== undefined);
  const bad = !wk.success || !nt.success || !ls.success || !marksRead;
  const cleanMarks = bad
    ? Object.fromEntries(Object.entries(marks).filter(([k]) => !(COMPANY_FACT_KEYS as readonly string[]).includes(k))) : marks;
  return {
    ...rest, description: description ?? null, services: services ?? [],
    hours: bad ? null : wk.data, tone: bad ? null : nt.data, policies: bad ? [] : ls.data,
    factMarks: cleanMarks, ...(bad ? { factsUnavailable: true as const } : {}),
  };
}

export const MAX_PAGES = 20; export type HttpApi = ZsApi;
const PAGE_LIMIT = 100; const enc = encodeURIComponent;
const FOLLOW_UP = "/v1/agents/followup"; const BROWSER = "/v1/browser";
const kindUrl = (k: string, r = "") => `/v1/agents/${enc(k)}${r}`;
const varUrl = (id: string, r = "") => `/v1/media/variants/${enc(id)}${r}`;
const bookUrl = (id: string, r = "") => `/v1/booking/bookings/${enc(id)}${r}`;
const siteUrl = (id: string, r = "") => `/v1/sites/${enc(id)}${r}`;
const pick = <T extends object, K extends keyof T>(src: T, keys: readonly K[]) =>
  Object.fromEntries(keys.map((k) => [k, src[k]])) as Pick<T, K>;
const FOLLOW_UP_KEYS = [
  "enabled", "maxDraftsPerDay", "maxDraftsPerContact", "contactWindowHours", "waitHours",
  "lookbackDays", "quietStartMinute", "quietEndMinute", "timeZone", "expectedRevision",
] as const;
const KIND_KEYS = [
  "enabled", "quietStartMinute", "quietEndMinute", "timeZone", "maxCostMicrosPerDay", "config", "expectedRevision",
] as const;

export function createHttpClient(config: HttpClientConfig): HttpApi {
  const doFetch = config.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const base = config.baseUrl.replace(/\/+$/, "");

  async function send(
    spec: Omit<RequestSpec<z.ZodType>, "schema">, accept = "application/json",
  ): Promise<Response> {
    const search = new URLSearchParams();
    for (const [k, v] of Object.entries(spec.query ?? {})) if (v !== undefined && v !== "") search.set(k, String(v));
    const headers: Record<string, string> = { Accept: accept };
    const token = config.getToken?.() ?? null; if (token) headers.Authorization = `Bearer ${token}`;
    if (spec.body !== undefined) headers["Content-Type"] = "application/json";
    if (spec.raw !== undefined) headers["Content-Type"] = spec.raw.type;
    if (spec.method !== "GET" && !spec.keyless) {
      if (!spec.idempotencyKey) throw new TypeError(`${spec.method} ${spec.path} needs an Idempotency-Key from the caller`);
      headers["Idempotency-Key"] = spec.idempotencyKey;
    }
    let res: Response;
    try {
      res = await doFetch(`${base}${spec.path}${search.size > 0 ? `?${search}` : ""}`, {
        method: spec.method, headers, cache: "no-store",
        ...(spec.body !== undefined ? { body: JSON.stringify(spec.body) } : spec.raw !== undefined ? { body: spec.raw } : {}),
        ...(spec.signal ? { signal: spec.signal } : {}),
      });
    } catch (error) {
      if (spec.signal?.aborted) throw error;
      throw new ApiError("network", defaultMessage("network"));
    }
    if (!res.ok) throw errorFromBody(res.status, await res.json().catch(() => null));
    return res;
  }

  async function bytes(path: string, signal?: AbortSignal): Promise<Blob> {
    const res = await send({ method: "GET", path, signal }, "image/png, image/jpeg, image/webp");
    try { return await res.blob(); } catch (e) {
      if (signal?.aborted) throw e;
      throw new ApiError("network", defaultMessage("network"));
    }
  }

  async function request<T extends z.ZodType>(spec: RequestSpec<T>): Promise<z.output<T>> {
    const res = await send(spec);
    let json: unknown;
    if (res.status !== 204) {
      try { json = await res.json(); } catch { throw new ApiError("invalid_response", defaultMessage("invalid_response"), res.status); }
    }
    const parsed = spec.schema.safeParse(json);
    if (!parsed.success) {
      const issues = parsed.error.issues.slice(0, 5).map((i) => ({ path: i.path.join("."), message: i.message }));
      throw new ApiError("invalid_response", defaultMessage("invalid_response"), res.status, null, { issues });
    }
    return parsed.data;
  }

  const get = <T extends z.ZodType>(path: string, schema: T, options?: ReadOptions, query?: Query) =>
    request({ method: "GET", path, query, schema, signal: options?.signal });
  const items = async <T extends z.ZodType<{ items: unknown[] }>>(path: string, schema: T, options?: ReadOptions) =>
    (await get(path, schema, options)).items as z.output<T>["items"];
  const pageOf = async <T extends z.ZodType<{ items: unknown[]; nextCursor: string | null }>>(
    path: string, schema: T, q: { cursor?: string | undefined; limit?: number | undefined }, def: number, o?: ReadOptions, extra?: Query,
  ) => {
    const p = await get(path, schema, o, { ...extra, limit: q.limit ?? def, cursor: q.cursor });
    return { items: p.items as z.output<T>["items"], nextCursor: p.nextCursor };
  };
  const act = <T extends z.ZodType>(path: string, body: unknown, schema: T, options: WriteOptions, method: Method = "POST") =>
    request({ method, path, body, idempotencyKey: options?.idempotencyKey, schema });
  const actRes = async <T extends z.ZodType<{ result: unknown }>>(
    path: string, body: unknown, schema: T, options: WriteOptions, method: Method = "POST",
  ) => (await act(path, body, schema, options, method)).result as z.output<T>["result"];
  const kl = <T extends z.ZodType>(path: string, body: unknown, schema: T, keyless: Keyless, method: Method = "POST") =>
    request({ method, path, body, keyless, schema });
  const stage = (path: string, body: unknown, o: WriteOptions) => actRes(path, body, stageOutputSchema, o).then(byPosition);
  const g = <T extends z.ZodType>(path: string, s: T) => (o?: ReadOptions) => get(path, s, o);
  const l = <T extends z.ZodType<{ items: unknown[] }>>(path: string, s: T) => (o?: ReadOptions) => items(path, s, o);
  const toVoid = (p: Promise<unknown>) => p.then(() => undefined);
  const byId = <T extends z.ZodType>(pre: string, s: T, suf = "") => (id: string, o?: ReadOptions) => get(`${pre}${enc(id)}${suf}`, s, o);
  const resOut = <T extends z.ZodType<{ result: unknown }>>(path: string, s: T, m: Method = "POST") =>
    (body: unknown, o: WriteOptions) => actRes(path, body, s, o, m);
  const contentOf = (pre: string) => (id: string, o?: ReadOptions) => bytes(`${pre}${enc(id)}/content`, o?.signal);
  const disconnect = <T extends z.ZodType>(pre: string, s: T) => async (id: string, o: WriteOptions): Promise<z.output<T>> =>
    ((await act(`${pre}${enc(id)}/disconnect`, {}, actionOf(s), o)) as { result: z.output<T> }).result;
  const noteAct = <T extends z.ZodType<{ result: unknown }>>(path: string, s: T) =>
    (i: { note?: string }, o: WriteOptions) => actRes(path, i.note === undefined ? {} : { note: i.note }, s, o);
  const emptyAct = <T extends z.ZodType<{ result: unknown }>>(path: string, s: T) =>
    (o: WriteOptions) => actRes(path, {}, s, o);
  const chkUuid = <T extends z.ZodType>(pre: string, s: T, err: () => ApiError, suf = "") =>
    (id: string, o?: ReadOptions) => getChk(id, `${pre}${enc(id)}${suf}`, s, uuidSchema, err, o);

  async function listAll<T extends z.ZodType<{ items: unknown[]; nextCursor: string | null }>>(
    path: string, schema: T, query: Query, signal?: AbortSignal,
  ): Promise<ListResult<z.output<T>["items"][number]>> {
    const all: z.output<T>["items"] = [];
    let cursor: string | null | undefined;
    for (let i = 0; cursor !== null && i < MAX_PAGES; i += 1) {
      const r = await request({ method: "GET", path, query: { ...query, limit: PAGE_LIMIT, cursor: cursor ?? undefined }, schema, signal });
      all.push(...r.items); cursor = r.nextCursor;
    }
    return { items: all, incomplete: cursor !== null, loaded: all.length };
  }
  async function getChk<T extends z.ZodType>(id: string, path: string, s: T, valid: z.ZodType, err: () => ApiError, o?: ReadOptions) {
    if (!valid.safeParse(id).success) throw err();
    try { return await get(path, s, o); } catch (e) { throw isApiError(e, "not_found") ? err() : e; }
  }
  async function getNull<T extends z.ZodType>(path: string, s: T, o?: ReadOptions) {
    try { return await get(path, s, o); } catch (e) { if (isApiError(e, "not_found")) return null; throw e; }
  }

  const listBookings = async (q: Parameters<HttpApi["listBookings"]>[0] = {}, o?: ReadOptions) => {
    const f = { resourceId: q.resourceId, from: q.from, to: q.to, contactId: q.contactId, status: q.status };
    if (q.limit === undefined) return listAll("/v1/booking/bookings", bookingPageSchema, f, o?.signal);
    const { items: rows } = await get("/v1/booking/bookings", bookingPageSchema, o, { ...f, limit: q.limit });
    return { items: rows, incomplete: false, loaded: rows.length };
  };
  return {
    getBillingPlan: g("/v1/billing/plan?features=1&free=1", billingPlanSchema),
    getWallet: g("/v1/wallet", walletSummarySchema),
    startPlanCheckout: (i, o) => act("/v1/billing/plan/checkout", i, startPlanCheckoutResponseSchema, o),
    openBillingPortal: () => kl("/v1/billing/portal", {}, billingPortalResponseSchema, "read_only"),
    listResources: l("/v1/booking/resources", listOf(resourceSummarySchema)),
    getSlots: (q, o) =>
      get("/v1/booking/slots", slotsResponseSchema, o, { resourceId: q.resourceId, from: q.from, to: q.to, zone: q.zone }),
    listBookings,
    createBooking: ({ resourceId, startsAt }, o) =>
      actRes("/v1/booking/bookings", { resourceId, startsAt }, createBookingOutputSchema, o),
    getBooking: byId("/v1/booking/bookings/", bookingDetailSchema),
    linkBookingContact: ({ bookingId, contactId, expectedRevision }, o) =>
      actRes(bookUrl(bookingId, "/contact/link"), { contactId, expectedRevision }, bookingContactOutputSchema, o),
    unlinkBookingContact: ({ bookingId, expectedRevision }, o) =>
      actRes(bookUrl(bookingId, "/contact/unlink"), { expectedRevision }, bookingContactOutputSchema, o),
    cancelBooking: ({ bookingId, reason, notifyCustomer }, o) => actRes(bookUrl(bookingId, "/cancel"), {
      ...(reason !== undefined ? { reason } : {}), ...(notifyCustomer !== undefined ? { notifyCustomer } : {}),
    }, cancelBookingOutputSchema, o),
    setBookingOutcome: ({ bookingId, outcome }, o) => actRes(bookUrl(bookingId, "/outcome"), { outcome }, setBookingOutcomeOutputSchema, o),
    listPipelines: (o) => items("/v1/crm/pipelines", listOf(pipelineSummarySchema), o).then((xs) => xs.map(byPosition)),
    createStage: ({ pipelineId, name, outcome }, o) =>
      stage(`/v1/crm/pipelines/${enc(pipelineId)}/stages`, { name, ...(outcome ? { outcome } : {}) }, o),
    renameStage: ({ stageId, name }, o) => stage(`/v1/crm/stages/${enc(stageId)}/rename`, { name }, o),
    reorderStages: ({ pipelineId, stageIds }, o) => stage(`/v1/crm/pipelines/${enc(pipelineId)}/stages/order`, { stageIds }, o),
    archiveStage: ({ stageId, moveDealsTo }, o) => stage(`/v1/crm/stages/${enc(stageId)}/archive`, { moveDealsTo }, o),
    restoreStage: ({ stageId }, o) => stage(`/v1/crm/stages/${enc(stageId)}/restore`, {}, o),
    listContacts: (q = {}, o) => pageOf("/v1/crm/contacts", contactPageSchema, q, CONTACT_PAGE_SIZE, o, {
      sort: "name", search: q.search?.trim(), ids: q.ids?.join(","),
    }),
    getContact: chkUuid("/v1/crm/contacts/", contactRecordSchema, contactNotFound),
    createOrFindContact: (i, o) => actRes("/v1/crm/contacts", toUpsertContactRequest(i), createOrFindContactOutputSchema, o),
    listDeals: (q = {}, o) => listAll("/v1/crm/deals", dealPageSchema, { contactId: q.contactId, pipelineId: q.pipelineId }, o?.signal),
    moveDealStage: ({ dealId, pipelineId, stageId, expectedRevision }, o) =>
      actRes(`/v1/crm/deals/${enc(dealId)}/stage`, { pipelineId, stageId, expectedRevision }, moveDealStageOutputSchema, o),
    setDealDetails: ({ dealId, expectedRevision, value, leadSource }, o) =>
      actRes(`/v1/crm/deals/${enc(dealId)}/details`, { expectedRevision, value, leadSource }, setDealDetailsOutputSchema, o),
    createDeal: ({ contactId, pipelineId, stageId, title }, o) =>
      actRes("/v1/crm/deals", { contactId, pipelineId, stageId, title }, createDealOutputSchema, o),
    getSetup: g("/v1/setup", setupReadSchema),
    applyTemplate: ({ templateId, timeZone }) =>
      kl("/v1/setup/apply", { templateId, timeZone }, applyTemplateResponseSchema, "server_keyed"),
    setBookingPagePublished: (id, published, o) =>
      actRes(`/v1/setup/booking-pages/${enc(id)}/published`, { published }, setBookingPagePublishedResponseSchema, o),
    updateBookingPage: (id, changes, o) => actRes(`/v1/booking/pages/${enc(id)}`, { changes }, updateBookingPageResponseSchema, o, "PUT"),
    listIntakeItems: (q = {}, o) => listAll("/v1/intake/items", intakeItemPageSchema, { status: q.status }, o?.signal),
    linkIntakeItem: ({ itemId, contactId }, o) => actRes(`/v1/intake/items/${enc(itemId)}/link`, { contactId }, intakeItemOutputSchema, o),
    rejectIntakeItem: (id, o) => actRes(`/v1/intake/items/${enc(id)}/reject`, {}, intakeItemOutputSchema, o),
    listBookingPages: () => items("/v1/booking/pages", bookingPageListSchema),
    listActions: (q = {}, o) => pageOf("/v1/actions", actionLogPageSchema, q, ACTION_PAGE_SIZE, o),
    getAction: byId("/v1/actions/", actionLogEntrySchema),
    listThreads: (q = {}, o) => pageOf("/v1/inbox/threads", threadPageSchema, q, THREAD_PAGE_SIZE, o),
    getThread: (id, o) => getChk(id, `/v1/inbox/threads/${enc(id)}`, threadDetailSchema, threadIdSchema, threadNotFound, o),
    draftReply: ({ contactId, subject, body }, o) => actRes("/v1/inbox/replies", { contactId, subject, body }, replyOutputSchema, o),
    approveReply: (id, o, dest) => actRes(`/v1/inbox/replies/${enc(id)}/approve`, dest ? { destination: dest } : {}, replyOutputSchema, o),
    discardReply: (id, o) => actRes(`/v1/inbox/replies/${enc(id)}/discard`, {}, replyOutputSchema, o),
    getResults: (q, o) => get("/v1/home/results", homeResultsSchema, o, { zone: q.zone, weekStart: q.weekStart }),
    listTranscriptions: l("/v1/transcriptions", transcriptionListSchema),
    getTranscription: byId("/v1/transcriptions/", transcriptionDetailSchema),
    listIntakeJobs: l("/v1/document-intake/jobs", intakeJobListSchema),
    getIntakeJob: byId("/v1/document-intake/jobs/", intakeJobDetailSchema),
    proposeIntakeApply: async (id, i, o) => ({
      approvalId: (await act(`/v1/document-intake/jobs/${enc(id)}/apply`, i, approvalOutputSchema, o)).result.id,
    }),
    approveIntakeApply: (id, o) => toVoid(act(`/v1/approvals/${enc(id)}/approve`, {}, approveApprovalResponseSchema, o)),
    discardIntakeJob: (id, o) => toVoid(act(`/v1/document-intake/jobs/${enc(id)}/discard`, {}, intakeDiscardResultSchema, o)),
    listSites: l("/v1/sites", siteListSchema),
    createSite: (name, o) => actRes("/v1/sites", { name }, siteOutputSchema, o),
    listSiteReleases: (id, o) => items(siteUrl(id, "/releases"), siteReleaseListSchema, o),
    getSiteRelease: (id, rid, o) => get(siteUrl(id, `/releases/${enc(rid)}`), siteReleaseDetailSchema, o),
    previewSite: (id, spec) => kl(siteUrl(id, "/preview"), { spec }, sitePreviewSchema, "read_only"),
    publishSite: ({ siteId, spec, expectedCurrentReleaseId }, o) =>
      act(siteUrl(siteId, "/releases"), { spec, expectedCurrentReleaseId }, siteReleaseResponseSchema, o),
    activateSiteRelease: ({ siteId, releaseId, expectedCurrentReleaseId }, o) =>
      act(siteUrl(siteId, `/releases/${enc(releaseId)}/activate`), { expectedCurrentReleaseId }, siteReleaseResponseSchema, o),
    syncSite: (id) => kl(siteUrl(id, "/sync"), {}, siteSyncResponseSchema, "read_only"),
    listCalendarConnections: l("/v1/calendar/connections", calendarConnectionListSchema),
    startGoogleConnect: (resourceId, o) => act("/v1/calendar/google/connect", { resourceId }, connectGoogleCalendarResponseSchema, o),
    getPendingGoogleConnect: (o) => getNull("/v1/calendar/google/pending", pendingGoogleConnectSchema, o),
    confirmGoogleConnect: (grantId) => kl("/v1/calendar/google/confirm", { grantId }, calendarConnectionSchema, "server_keyed"),
    discardGoogleConnect: () => toVoid(kl("/calendar/google/pending", undefined, z.undefined(), "repeatable", "DELETE")),
    disconnectCalendar: disconnect("/v1/calendar/connections/", calendarConnectionSchema),
    listManagedConnections: l("/v1/connections", connectionListSchema),
    startManagedConnect: (tk, shopDomain) =>
      kl(`/connections/${enc(tk)}/connect`, { shopDomain }, connectConnectionResponseSchema, "attempt_scoped"),
    getPendingManagedConnect: (o) => getNull("/connections/pending", pendingConnectionSchema, o),
    confirmManagedConnect: (grantId) => kl("/connections/confirm", { grantId }, connectionSchema, "server_keyed"),
    async cancelManagedConnect() {
      try { return (await kl("/connections/pending", undefined, cancelManagedSchema, "repeatable", "DELETE")) ?? NOTHING_CANCELLED; }
      catch (e) { if (isApiError(e, "not_found")) return NOTHING_CANCELLED; throw e; }
    },
    checkManagedConnectStatus: g("/connections/callback/status", managedOutcomeSchema),
    disconnectManagedConnection: disconnect("/v1/connections/", connectionSchema),
    getBrowserStatus: g(BROWSER, browserStatusSchema),
    updateBrowserSettings: resOut(`${BROWSER}/settings`, browserStatusOutputSchema, "PUT"),
    killBrowser: noteAct(`${BROWSER}/kill`, browserStatusOutputSchema),
    resumeBrowser: emptyAct(`${BROWSER}/resume`, browserStatusOutputSchema),
    saveBrowserTarget: resOut(`${BROWSER}/targets`, browserTargetOutputSchema),
    requestBrowserRun: resOut(`${BROWSER}/runs`, browserRunOutputSchema),
    listBrowserRuns: l(`${BROWSER}/runs`, browserRunListSchema),
    getBrowserRun: chkUuid(`${BROWSER}/runs/`, browserRunDetailSchema, runNotFound),
    getBusiness: (o) => get("/v1/business", businessProfileReadSchema, o).then(withContent),
    updateBusiness: (i, o) => actRes("/v1/business", i, actionOf(businessProfileReadSchema), o, "PUT").then(withContent),
    getContactEnrichment: chkUuid("/v1/contacts/", contactEnrichmentSchema, contactNotFound, "/enrichment"),
    requestEnrichment: (contactId, o) =>
      actRes("/v1/enrichment/requests", { op: "company.enrich", contactId }, actionOf(enrichmentRequestRecordSchema), o),
    listEnrichmentProposals: l("/v1/enrichment/proposals", enrichmentProposalListSchema),
    async decideEnrichmentProposal(id, decision, o) {
      if (!uuidSchema.safeParse(id).success) throw proposalNotFound();
      const s = decision === "approve" ? approveApprovalResponseSchema : approvalOutputSchema;
      try { await act(`/v1/approvals/${enc(id)}/${decision}`, {}, s, o); }
      catch (e) { throw isApiError(e, "not_found") ? proposalNotFound() : e; }
    },
    listMediaAssets: l("/v1/media/assets", listOf(mediaAssetSchema)),
    uploadMediaAsset: (raw, o) => request(
      { method: "POST", path: "/v1/media/assets", raw, idempotencyKey: o?.idempotencyKey, schema: mediaAssetOutputSchema },
    ).then((r) => r.result),
    getMediaAssetContent: contentOf("/v1/media/assets/"),
    listImageVariants: l("/v1/media/variants", listOf(imageVariantSchema)),
    getImageVariant: byId("/v1/media/variants/", imageVariantSchema),
    getImageVariantContent: contentOf("/v1/media/variants/"),
    generateImageVariant: ({ sourceAssetId, preset, params }, o) =>
      actRes("/v1/media/variants", { sourceAssetId, preset, params: params ?? {} }, imageVariantOutputSchema, o),
    requestVariantApproval: ({ variantId, sha256 }, o) => act(varUrl(variantId, "/approval"), { sha256 }, variantApprovalSchema, o),
    rejectImageVariant: ({ variantId, sha256 }, o) => actRes(varUrl(variantId, "/reject"), { sha256 }, imageVariantOutputSchema, o),
    approveApproval: (id, o) => act(`/v1/approvals/${enc(id)}/approve`, {}, approveApprovalResponseSchema, o),
    getFollowUpStatus: g(FOLLOW_UP, followUpStatusSchema),
    updateFollowUpSettings: (i, o) => actRes(`${FOLLOW_UP}/settings`, pick(i, FOLLOW_UP_KEYS), followUpStatusOutputSchema, o, "PUT"),
    killFollowUp: noteAct(`${FOLLOW_UP}/kill`, followUpStatusOutputSchema),
    resumeFollowUp: emptyAct(`${FOLLOW_UP}/resume`, followUpStatusOutputSchema),
    startFollowUpRun: (o) => act(`${FOLLOW_UP}/runs`, {}, followUpRunDetailSchema, o),
    listFollowUpRuns: (q = {}, o) => pageOf(`${FOLLOW_UP}/runs`, followUpRunPageSchema, q, RUN_PAGE_SIZE, o),
    getFollowUpRun: chkUuid(`${FOLLOW_UP}/runs/`, followUpRunDetailSchema, runNotFound),
    getAgentKindStatus: (k, o) => get(kindUrl(k), agentKindStatusSchema, o),
    updateAgentKindSettings: (k, i, o) => actRes(kindUrl(k, "/settings"), pick(i, KIND_KEYS), agentKindStatusOutputSchema, o, "PUT"),
    getTemplate: (k, o) => get(kindUrl(k, "/template"), templateStateSchema, o),
    createTemplateRevision: (k, { expectedRevision, channel, subject, body, timingHours }, o) =>
      act(kindUrl(k, "/template/revisions"), { expectedRevision, channel, subject, body, timingHours }, templateStateSchema, o),
    approveTemplate: (k, { revision, contentDigest, expiresInMinutes }, o) => act(kindUrl(k, "/template/approve"), {
      revision, contentDigest, ...(expiresInMinutes !== undefined ? { expiresInMinutes } : {}),
    }, approveApprovalResponseSchema, o),
    suggestTemplate: (k, { channel }, o) => act(kindUrl(k, "/template-suggestion"), { channel }, templateSuggestionSchema, o),
    startKindRun: (k, o) => act(kindUrl(k, "/runs"), {}, kindRunDetailSchema, o),
  };
}
