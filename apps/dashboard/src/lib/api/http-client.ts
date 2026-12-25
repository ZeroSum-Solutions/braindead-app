import * as C from "@zs/contracts";
import { z } from "zod";
import { noteReason, openedForHeader } from "../opened-for";
import {
  ApiError, contactNotFound, defaultMessage, errorFromBody, isApiError, proposalNotFound, runNotFound, threadNotFound,
} from "./errors";
import {
  ACTION_PAGE_SIZE, APPROVAL_PAGE_SIZE, CONTACT_PAGE_SIZE, RUN_PAGE_SIZE, THREAD_PAGE_SIZE, toUpsertContactRequest,
  type BusinessProfileView, type ListResult, type ReadOptions, type WriteOptions, type ZsApi,
} from "./types";

export interface HttpClientConfig { baseUrl: string; getToken?: () => string | null; fetch?: typeof fetch }
type Method = "GET" | "POST" | "PUT" | "DELETE";
type Keyless = "read_only" | "server_keyed" | "repeatable" | "attempt_scoped";
type Query = Record<string, string | number | undefined>;
interface RequestSpec<T extends z.ZodType> {
  method: Method; path: string; query?: Query | undefined; body?: unknown; raw?: Blob;
  idempotencyKey?: string; keyless?: Keyless; schema: T; signal?: AbortSignal | undefined;
}

// Loose wrappers strip unknown keys from newer APIs (BP-10, P-24).
const listOf = <S extends z.ZodType>(item: S) => z.object({ items: z.array(item) });
const actionOf = <S extends z.ZodType>(result: S) => z.object({ actionId: C.uuidSchema, result });
const bookingPageListSchema = listOf(C.bookingPageSummarySchema.extend({ description: z.string().nullable().default(null) }));
const kindRunDetailSchema = C.followUpRunSchema.extend({ decisions: z.array(C.kindDecisionSchema) });
const variantApprovalSchema = z.union([C.approvalOutputSchema.transform((o) => o.result), C.approvalRecordSchema]);
const managedOutcomeSchema = z.object({
  connection: z.enum(["connected", "confirm", "pending", "error"]), reason: z.string().max(40).optional(),
});
const cancelManagedSchema = z.union([z.undefined(), z.strictObject({ cancelled: z.boolean(), revokeFailed: z.boolean() })]);
const NOTHING_CANCELLED = { cancelled: false, revokeFailed: false };
const policiesRead = z.array(C.businessPolicySchema);
const COMPANY_FACT_KEYS = ["hours", "tone", "policies"] as const;
const sortStages = <T extends { position: number }>(list: T[]) => [...list].sort((a, b) => a.position - b.position);
const byPosition = (p: C.PipelineSummary): C.PipelineSummary => ({
  ...p, stages: sortStages(p.stages), archivedStages: sortStages(p.archivedStages),
});

/** Unreadable or absent company facts set `factsUnavailable` so Settings never wipes stored values on save. */
function withContent(profile: z.output<typeof C.businessProfileReadSchema>): BusinessProfileView {
  const { description, services, hours, tone, policies, factMarks, ...rest } = profile;
  const [wk, nt, ls] = [
    C.businessHoursSchema.nullable().safeParse(hours), z.string().nullable().safeParse(tone), policiesRead.safeParse(policies),
  ];
  const raw = factMarks !== null && typeof factMarks === "object" && !Array.isArray(factMarks)
    ? (factMarks as Record<string, unknown>) : null;
  const marks: C.FactMarks = {};
  for (const fact of C.MARKED_FACTS) { const m = C.factMarkSchema.safeParse(raw?.[fact]); if (m.success) marks[fact] = m.data; }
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

export const MAX_PAGES = 20;
export type HttpApi = ZsApi;
const PAGE_LIMIT = 100, enc = encodeURIComponent;
const FOLLOW_UP = "/v1/agents/followup", BROWSER = "/v1/browser", BOOK = "/v1/booking/bookings", CRM = "/v1/crm";
const INTAKE = "/v1/intake/items", INBOX = "/v1/inbox", DOC = "/v1/document-intake/jobs", APP = "/v1/approvals";
const MEDIA = "/v1/media", SITE = "/v1/sites", CAL = "/v1/calendar";
const kindUrl = (k: string, r = "") => `/v1/agents/${enc(k)}${r}`;
const varUrl = (id: string, r = "") => `${MEDIA}/variants/${enc(id)}${r}`;
const bookUrl = (id: string, r = "") => `${BOOK}/${enc(id)}${r}`;
const siteUrl = (id: string, r = "") => `${SITE}/${enc(id)}${r}`;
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

  async function send(spec: Omit<RequestSpec<z.ZodType>, "schema">, accept = "application/json"): Promise<Response> {
    const search = new URLSearchParams();
    for (const [k, v] of Object.entries(spec.query ?? {})) if (v !== undefined && v !== "") search.set(k, String(v));
    const headers: Record<string, string> = { Accept: accept, ...openedForHeader() };
    const token = config.getToken?.() ?? null;
    if (token) headers.Authorization = `Bearer ${token}`;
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
    if (!res.ok) {
      const error = errorFromBody(res.status, await res.json().catch(() => null));
      noteReason(error.reason);
      throw error;
    }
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
  const st = (r: string, body: unknown, o: WriteOptions) => actRes(`${CRM}${r}`, body, C.stageOutputSchema, o).then(byPosition);
  const g = <T extends z.ZodType>(path: string, s: T) => (o?: ReadOptions) => get(path, s, o);
  const l = <T extends z.ZodType<{ items: unknown[] }>>(path: string, s: T) => (o?: ReadOptions) => items(path, s, o);
  const toVoid = (p: Promise<unknown>) => p.then(() => undefined);
  const byId = <T extends z.ZodType>(pre: string, s: T) => (id: string, o?: ReadOptions) => get(`${pre}${enc(id)}`, s, o);
  const resOut = <T extends z.ZodType<{ result: unknown }>>(path: string, s: T, m: Method = "POST") =>
    (body: unknown, o: WriteOptions) => actRes(path, body, s, o, m);
  const contentOf = (pre: string) => (id: string, o?: ReadOptions) => bytes(`${pre}${enc(id)}/content`, o?.signal);
  const disconnect = <T extends z.ZodType>(pre: string, s: T) => async (id: string, o: WriteOptions): Promise<z.output<T>> =>
    ((await act(`${pre}${enc(id)}/disconnect`, {}, actionOf(s), o)) as { result: z.output<T> }).result;
  const noteAct = <T extends z.ZodType<{ result: unknown }>>(path: string, s: T) =>
    (i: { note?: string }, o: WriteOptions) => actRes(path, i.note === undefined ? {} : { note: i.note }, s, o);
  const emptyAct = <T extends z.ZodType<{ result: unknown }>>(path: string, s: T) => (o: WriteOptions) => actRes(path, {}, s, o);
  const chkUuid = <T extends z.ZodType>(pre: string, s: T, err: () => ApiError, suf = "") =>
    (id: string, o?: ReadOptions) => getChk(id, `${pre}${enc(id)}${suf}`, s, C.uuidSchema, err, o);
  const bAct = <T extends z.ZodType<{ result: unknown }>>(id: string, r: string, body: unknown, s: T, o: WriteOptions) =>
    actRes(bookUrl(id, r), body, s, o);

  async function listAll<T extends z.ZodType<{ items: unknown[]; nextCursor: string | null }>>(
    path: string, schema: T, query: Query, signal?: AbortSignal,
  ): Promise<ListResult<z.output<T>["items"][number]>> {
    const all: z.output<T>["items"] = [];
    let cursor: string | null | undefined;
    for (let i = 0; cursor !== null && i < MAX_PAGES; i += 1) {
      const r = await request({ method: "GET", path, query: { ...query, limit: PAGE_LIMIT, cursor: cursor ?? undefined }, schema, signal });
      all.push(...r.items);
      cursor = r.nextCursor;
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
  const listBookings: HttpApi["listBookings"] = async (q = {}, o) => {
    const f = { resourceId: q.resourceId, from: q.from, to: q.to, contactId: q.contactId, status: q.status };
    if (q.limit === undefined) return listAll(BOOK, C.bookingPageSchema, f, o?.signal);
    const { items: rows } = await get(BOOK, C.bookingPageSchema, o, { ...f, limit: q.limit });
    return { items: rows, incomplete: false, loaded: rows.length };
  };
  return {
    getBillingPlan: g("/v1/billing/plan?features=1&free=1", C.billingPlanSchema),
    getWallet: g("/v1/wallet", C.walletSummarySchema),
    startPlanCheckout: (i, o) => act("/v1/billing/plan/checkout", i, C.startPlanCheckoutResponseSchema, o),
    openBillingPortal: () => kl("/v1/billing/portal", {}, C.billingPortalResponseSchema, "read_only"),
    listResources: l("/v1/booking/resources", listOf(C.resourceSummarySchema)),
    getSlots: (q, o) => get("/v1/booking/slots", C.slotsResponseSchema, o, { ...q }),
    listBookings,
    createBooking: ({ resourceId, startsAt }, o) => actRes(BOOK, { resourceId, startsAt }, C.createBookingOutputSchema, o),
    getBooking: byId(`${BOOK}/`, C.bookingDetailSchema),
    linkBookingContact: ({ bookingId, ...b }, o) => bAct(bookingId, "/contact/link", b, C.bookingContactOutputSchema, o),
    unlinkBookingContact: ({ bookingId, ...b }, o) => bAct(bookingId, "/contact/unlink", b, C.bookingContactOutputSchema, o),
    cancelBooking: ({ bookingId, reason, notifyCustomer }, o) => bAct(bookingId, "/cancel", {
      ...(reason !== undefined ? { reason } : {}), ...(notifyCustomer !== undefined ? { notifyCustomer } : {}),
    }, C.cancelBookingOutputSchema, o),
    setBookingOutcome: ({ bookingId, outcome }, o) => bAct(bookingId, "/outcome", { outcome }, C.setBookingOutcomeOutputSchema, o),
    listPipelines: (o) => items(`${CRM}/pipelines`, listOf(C.pipelineSummarySchema), o).then((xs) => xs.map(byPosition)),
    createStage: ({ pipelineId, name, outcome }, o) =>
      st(`/pipelines/${enc(pipelineId)}/stages`, { name, ...(outcome ? { outcome } : {}) }, o),
    renameStage: ({ stageId, name }, o) => st(`/stages/${enc(stageId)}/rename`, { name }, o),
    reorderStages: ({ pipelineId, stageIds }, o) => st(`/pipelines/${enc(pipelineId)}/stages/order`, { stageIds }, o),
    archiveStage: ({ stageId, moveDealsTo }, o) => st(`/stages/${enc(stageId)}/archive`, { moveDealsTo }, o),
    restoreStage: ({ stageId }, o) => st(`/stages/${enc(stageId)}/restore`, {}, o),
    listContacts: (q = {}, o) => pageOf(`${CRM}/contacts`, C.contactPageSchema, q, CONTACT_PAGE_SIZE, o, {
      sort: "name", search: q.search?.trim(), ids: q.ids?.join(","),
    }),
    getContact: chkUuid(`${CRM}/contacts/`, C.contactRecordSchema, contactNotFound),
    createOrFindContact: (i, o) => actRes(`${CRM}/contacts`, toUpsertContactRequest(i), C.createOrFindContactOutputSchema, o),
    listDeals: (q = {}, o) => listAll(`${CRM}/deals`, C.dealPageSchema, { contactId: q.contactId, pipelineId: q.pipelineId }, o?.signal),
    moveDealStage: ({ dealId, ...b }, o) => actRes(`${CRM}/deals/${enc(dealId)}/stage`, b, C.moveDealStageOutputSchema, o),
    setDealDetails: ({ dealId, ...b }, o) => actRes(`${CRM}/deals/${enc(dealId)}/details`, b, C.setDealDetailsOutputSchema, o),
    createDeal: (b, o) => actRes(`${CRM}/deals`, b, C.createDealOutputSchema, o),
    getSetup: g("/v1/setup?general=1", C.setupReadSchema),
    applyTemplate: (i) => kl("/v1/setup/apply", i, C.applyTemplateResponseSchema, "server_keyed"),
    setBookingPagePublished: (id, published, o) =>
      actRes(`/v1/setup/booking-pages/${enc(id)}/published`, { published }, C.setBookingPagePublishedResponseSchema, o),
    updateBookingPage: (id, changes, o) => actRes(`/v1/booking/pages/${enc(id)}`, { changes }, C.updateBookingPageResponseSchema, o, "PUT"),
    listIntakeItems: (q = {}, o) => listAll(INTAKE, C.intakeItemPageSchema, { status: q.status }, o?.signal),
    linkIntakeItem: ({ itemId, contactId }, o) => actRes(`${INTAKE}/${enc(itemId)}/link`, { contactId }, C.intakeItemOutputSchema, o),
    rejectIntakeItem: (id, o) => actRes(`${INTAKE}/${enc(id)}/reject`, {}, C.intakeItemOutputSchema, o),
    listBookingPages: () => items("/v1/booking/pages", bookingPageListSchema),
    listActions: (q = {}, o) => pageOf("/v1/actions", C.actionLogPageSchema, q, ACTION_PAGE_SIZE, o),
    getAction: byId("/v1/actions/", C.actionLogEntrySchema),
    startExport: (o) => act("/v1/exports", {}, actionOf(C.exportStartReadSchema), o),
    getExportPage: (id, file, after, o) =>
      get(`/v1/exports/${enc(id)}/files/${enc(file)}`, C.exportPageSchema, o, { after: after ?? undefined }),
    listThreads: (q = {}, o) => pageOf(`${INBOX}/threads`, C.threadPageSchema, q, THREAD_PAGE_SIZE, o),
    getThread: (id, o) => getChk(id, `${INBOX}/threads/${enc(id)}`, C.threadDetailSchema, C.threadIdSchema, threadNotFound, o),
    draftReply: ({ contactId, subject, body }, o) => actRes(`${INBOX}/replies`, { contactId, subject, body }, C.replyOutputSchema, o),
    approveReply: (id, o, dest) => actRes(`${INBOX}/replies/${enc(id)}/approve`, dest ? { destination: dest } : {}, C.replyOutputSchema, o),
    discardReply: (id, o) => actRes(`${INBOX}/replies/${enc(id)}/discard`, {}, C.replyOutputSchema, o),
    getResults: (q, o) => get("/v1/home/results", C.homeResultsSchema, o, { ...q }),
    getBriefing: (zone, o) => get("/v1/home/briefing", C.homeBriefingSchema, o, { zone }),
    openBriefing: (i, o) => actRes("/v1/home/briefing/open", i, C.openBriefingOutputSchema, o),
    listTranscriptions: l("/v1/transcriptions", C.transcriptionListSchema),
    getTranscription: byId("/v1/transcriptions/", C.transcriptionDetailSchema),
    listIntakeJobs: l(DOC, C.intakeJobListSchema),
    getIntakeJob: byId(`${DOC}/`, C.intakeJobDetailSchema),
    proposeIntakeApply: async (id, i, o) => ({
      approvalId: (await act(`${DOC}/${enc(id)}/apply`, i, C.approvalOutputSchema, o)).result.id,
    }),
    approveIntakeApply: (id, o) => toVoid(act(`${APP}/${enc(id)}/approve`, {}, C.approveApprovalResponseSchema, o)),
    discardIntakeJob: (id, o) => toVoid(act(`${DOC}/${enc(id)}/discard`, {}, C.intakeDiscardResultSchema, o)),
    listSites: l(SITE, C.siteListSchema),
    createSite: (name, o) => actRes(SITE, { name }, C.siteOutputSchema, o),
    listSiteReleases: (id, o) => items(siteUrl(id, "/releases"), C.siteReleaseListSchema, o),
    getSiteRelease: (id, rid, o) => get(siteUrl(id, `/releases/${enc(rid)}`), C.siteReleaseDetailSchema, o),
    previewSite: (id, spec) => kl(siteUrl(id, "/preview"), { spec }, C.sitePreviewSchema, "read_only"),
    publishSite: ({ siteId, ...b }, o) => act(siteUrl(siteId, "/releases"), b, C.siteReleaseResponseSchema, o),
    activateSiteRelease: ({ siteId, releaseId, expectedCurrentReleaseId }, o) =>
      act(siteUrl(siteId, `/releases/${enc(releaseId)}/activate`), { expectedCurrentReleaseId }, C.siteReleaseResponseSchema, o),
    syncSite: (id) => kl(siteUrl(id, "/sync"), {}, C.siteSyncResponseSchema, "read_only"),
    listCalendarConnections: l(`${CAL}/connections`, C.calendarConnectionListSchema),
    startGoogleConnect: (resourceId, o) => act(`${CAL}/google/connect`, { resourceId }, C.connectGoogleCalendarResponseSchema, o),
    getPendingGoogleConnect: (o) => getNull(`${CAL}/google/pending`, C.pendingGoogleConnectSchema, o),
    confirmGoogleConnect: (grantId) => kl(`${CAL}/google/confirm`, { grantId }, C.calendarConnectionSchema, "server_keyed"),
    discardGoogleConnect: () => toVoid(kl("/calendar/google/pending", undefined, z.undefined(), "repeatable", "DELETE")),
    disconnectCalendar: disconnect(`${CAL}/connections/`, C.calendarConnectionSchema),
    listManagedConnections: l("/v1/connections", C.connectionListSchema),
    startManagedConnect: (tk, shopDomain) =>
      kl(`/connections/${enc(tk)}/connect`, { shopDomain }, C.connectConnectionResponseSchema, "attempt_scoped"),
    getPendingManagedConnect: (o) => getNull("/connections/pending", C.pendingConnectionSchema, o),
    confirmManagedConnect: (grantId) => kl("/connections/confirm", { grantId }, C.connectionSchema, "server_keyed"),
    async cancelManagedConnect() {
      try { return (await kl("/connections/pending", undefined, cancelManagedSchema, "repeatable", "DELETE")) ?? NOTHING_CANCELLED; }
      catch (e) { if (isApiError(e, "not_found")) return NOTHING_CANCELLED; throw e; }
    },
    checkManagedConnectStatus: g("/connections/callback/status", managedOutcomeSchema),
    disconnectManagedConnection: disconnect("/v1/connections/", C.connectionSchema),
    getBrowserStatus: g(BROWSER, C.browserStatusSchema),
    updateBrowserSettings: resOut(`${BROWSER}/settings`, C.browserStatusOutputSchema, "PUT"),
    killBrowser: noteAct(`${BROWSER}/kill`, C.browserStatusOutputSchema),
    resumeBrowser: emptyAct(`${BROWSER}/resume`, C.browserStatusOutputSchema),
    saveBrowserTarget: resOut(`${BROWSER}/targets`, C.browserTargetOutputSchema),
    requestBrowserRun: resOut(`${BROWSER}/runs`, C.browserRunOutputSchema),
    listBrowserRuns: l(`${BROWSER}/runs`, C.browserRunListSchema),
    getBrowserRun: chkUuid(`${BROWSER}/runs/`, C.browserRunDetailSchema, runNotFound),
    getBusiness: (o) => get("/v1/business", C.businessProfileReadSchema, o).then(withContent),
    updateBusiness: (i, o) => actRes("/v1/business", i, actionOf(C.businessProfileReadSchema), o, "PUT").then(withContent),
    getContactEnrichment: chkUuid("/v1/contacts/", C.contactEnrichmentSchema, contactNotFound, "/enrichment"),
    requestEnrichment: (contactId, o) =>
      actRes("/v1/enrichment/requests", { op: "company.enrich", contactId }, actionOf(C.enrichmentRequestRecordSchema), o),
    listEnrichmentProposals: l("/v1/enrichment/proposals", C.enrichmentProposalListSchema),
    async decideEnrichmentProposal(id, decision, o) {
      if (!C.uuidSchema.safeParse(id).success) throw proposalNotFound();
      const s = decision === "approve" ? C.approveApprovalResponseSchema : C.approvalOutputSchema;
      try { await act(`${APP}/${enc(id)}/${decision}`, {}, s, o); } catch (e) { throw isApiError(e, "not_found") ? proposalNotFound() : e; }
    },
    listMediaAssets: l(`${MEDIA}/assets`, listOf(C.mediaAssetSchema)),
    uploadMediaAsset: (raw, o) => request(
      { method: "POST", path: `${MEDIA}/assets`, raw, idempotencyKey: o?.idempotencyKey, schema: C.mediaAssetOutputSchema },
    ).then((r) => r.result),
    getMediaAssetContent: contentOf(`${MEDIA}/assets/`),
    listImageVariants: l(`${MEDIA}/variants`, listOf(C.imageVariantSchema)),
    getImageVariant: byId(`${MEDIA}/variants/`, C.imageVariantSchema),
    getImageVariantContent: contentOf(`${MEDIA}/variants/`),
    generateImageVariant: ({ sourceAssetId, preset, params }, o) =>
      actRes(`${MEDIA}/variants`, { sourceAssetId, preset, params: params ?? {} }, C.imageVariantOutputSchema, o),
    requestVariantApproval: ({ variantId, sha256 }, o) => act(varUrl(variantId, "/approval"), { sha256 }, variantApprovalSchema, o),
    rejectImageVariant: ({ variantId, sha256 }, o) => actRes(varUrl(variantId, "/reject"), { sha256 }, C.imageVariantOutputSchema, o),
    listApprovals: (q = {}, o) => pageOf(APP, C.approvalPageSchema, q, APPROVAL_PAGE_SIZE, o, { status: "pending" }),
    countApprovals: g(`${APP}/summary`, C.approvalSummarySchema),
    rejectApproval: (id, o) => actRes(`${APP}/${enc(id)}/reject`, {}, C.approvalOutputSchema, o),
    approveApproval: (id, o) => act(`${APP}/${enc(id)}/approve`, {}, C.approveApprovalResponseSchema, o),
    getApproval: byId(`${APP}/`, C.approvalViewSchema),
    getAlerts: g("/v1/alerts", C.alertStatusSchema),
    addAlertDevice: resOut("/v1/alerts/devices", C.alertDeviceOutputSchema),
    removeAlertDevice: (id, o) => toVoid(request(
      { method: "DELETE", path: `/v1/alerts/devices/${enc(id)}`, idempotencyKey: o?.idempotencyKey, schema: C.alertDeviceRemovedOutputSchema })),
    getFollowUpStatus: g(FOLLOW_UP, C.followUpStatusSchema),
    updateFollowUpSettings: (i, o) => actRes(`${FOLLOW_UP}/settings`, pick(i, FOLLOW_UP_KEYS), C.followUpStatusOutputSchema, o, "PUT"),
    killFollowUp: noteAct(`${FOLLOW_UP}/kill`, C.followUpStatusOutputSchema),
    resumeFollowUp: emptyAct(`${FOLLOW_UP}/resume`, C.followUpStatusOutputSchema),
    startFollowUpRun: (o) => act(`${FOLLOW_UP}/runs`, {}, C.followUpRunDetailSchema, o),
    listFollowUpRuns: (q = {}, o) => pageOf(`${FOLLOW_UP}/runs`, C.followUpRunPageSchema, q, RUN_PAGE_SIZE, o),
    getFollowUpRun: chkUuid(`${FOLLOW_UP}/runs/`, C.followUpRunDetailSchema, runNotFound),
    getAgentKindStatus: (k, o) => get(kindUrl(k), C.agentKindStatusSchema, o),
    updateAgentKindSettings: (k, i, o) => actRes(kindUrl(k, "/settings"), pick(i, KIND_KEYS), C.agentKindStatusOutputSchema, o, "PUT"),
    getTemplate: (k, o) => get(kindUrl(k, "/template"), C.templateStateSchema, o),
    createTemplateRevision: (k, b, o) => act(kindUrl(k, "/template/revisions"), b, C.templateStateSchema, o),
    approveTemplate: (k, { revision, contentDigest, expiresInMinutes }, o) => act(kindUrl(k, "/template/approve"), {
      revision, contentDigest, ...(expiresInMinutes !== undefined ? { expiresInMinutes } : {}),
    }, C.approveApprovalResponseSchema, o),
    suggestTemplate: (k, b, o) => act(kindUrl(k, "/template-suggestion"), b, C.templateSuggestionSchema, o),
    startKindRun: (k, o) => act(kindUrl(k, "/runs"), {}, kindRunDetailSchema, o),
  };
}
