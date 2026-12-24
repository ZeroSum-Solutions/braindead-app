import type * as C from "@zs/contracts";

export type {
  AgentKindStatus, BookingOutcome, BookingPageChanges, BookingPageSummary, BookingRecord, BusinessProfile,
  CalendarConnection, CancelBookingResult, ConsentEvidence, ContactRecord, DealRecord, DealSummary, DealValue,
  EmailEntry, EnrichmentProposal, FollowUpRun, FollowUpRunDetail, FollowUpStatus, HomeResults, ImageVariant,
  IntakeItemRecord, IntakeStatus, LeadSource, PipelineSummary, ReplyRecord, ReplyStatus, RequestEntry,
  ResourceSummary, SitePreview, SiteRecord, SiteReleaseRecord, SiteReleaseResponse, SiteSpec, SlotsResponse,
  TemplateState, TemplatedKind, ThreadDetail, ThreadSummary, UpdateFollowUpSettingsRequest, WalletSummary,
  Connection as ManagedConnection, PendingConnection as PendingManagedConnection,
} from "@zs/contracts";

/** Caller-owned Idempotency-Key (see `useIntentKey`); reused across retries of the same write. */
export interface WriteOptions { idempotencyKey: string }
export interface ReadOptions { signal?: AbortSignal }
export interface ListResult<T> { items: T[]; incomplete: boolean; loaded: number }
export interface Page<T> { items: T[]; nextCursor: string | null }
export interface CursorQuery { cursor?: string; limit?: number }
export const completeList = <T>(items: T[]): ListResult<T> => ({ items, incomplete: false, loaded: items.length });

export type BookingView = C.BookingRecord & {
  title?: string | null; contactName?: string | null; source?: C.BookingSummary["source"];
  intakeItemId?: string | null; customer?: C.BookingSummary["customer"]; outcome?: C.BookingSummary["outcome"];
};
export const bookingCustomerName = (b: BookingView): string | null => b.customer?.name ?? b.contactName ?? null;
export interface SlotQuery { resourceId: string; from: string; to: string; zone?: string }
export interface ContactListQuery extends CursorQuery { search?: string; ids?: readonly string[] }
export interface DealListQuery { contactId?: string; pipelineId?: string }
export interface BookingListQuery {
  resourceId?: string; from?: string; to?: string; contactId?: string;
  status?: "confirmed" | "cancelled" | "all"; limit?: number;
}
export type NewDeal = C.CreateDealRequest;
export interface NewContact { displayName: string | null; email: string | null; phone: string | null }
export interface ContactWriteResult { contact: C.ContactRecord; created: boolean }
export type DealDetailsChange = Omit<C.SetDealDetailsRequest, "value"> & { dealId: string; value: C.DealValue | null };
export interface NewReply { contactId: string; subject: string | null; body: string }
export interface HomeResultsQuery { zone: string; weekStart: C.WeekStart }
export type KindRunDetail = C.FollowUpRun & { decisions: C.KindDecision[] };
/** `factsUnavailable` marks missing/unrecognized company facts (BP-16..BP-19) so saves never wipe them. */
export type BusinessProfileView = C.BusinessProfile & { factsUnavailable?: true };
export type EnrichmentDecision = "approve" | "reject";
export interface ManagedConnectOutcome { connection: "connected" | "confirm" | "pending" | "error"; reason?: string | undefined }
export interface CancelManagedConnectResult { cancelled: boolean; revokeFailed: boolean }

export const RUN_PAGE_SIZE = 20, THREAD_PAGE_SIZE = 30, ACTION_PAGE_SIZE = 30, APPROVAL_PAGE_SIZE = 20;
export const CONTACT_PAGE_SIZE = 50, CONTACT_IDS_PER_CALL = 100;

export interface ZsApi {
  listResources(o?: ReadOptions): Promise<C.ResourceSummary[]>;
  getSlots(q: SlotQuery, o?: ReadOptions): Promise<C.SlotsResponse>;
  listBookings(q?: BookingListQuery, o?: ReadOptions): Promise<ListResult<BookingView>>;
  createBooking(i: C.CreateBookingRequest, o: WriteOptions): Promise<C.BookingRecord>;
  getBooking(id: string, o?: ReadOptions): Promise<BookingView & { customerRevision: number }>;
  linkBookingContact(
    i: { bookingId: string; contactId: string; expectedRevision: number }, o: WriteOptions,
  ): Promise<C.BookingContactResult>;
  unlinkBookingContact(i: { bookingId: string; expectedRevision: number }, o: WriteOptions): Promise<C.BookingContactResult>;
  cancelBooking(
    i: { bookingId: string; reason?: string | null; notifyCustomer?: boolean }, o: WriteOptions,
  ): Promise<C.CancelBookingResult>;
  setBookingOutcome(i: { bookingId: string; outcome: C.BookingOutcome }, o: WriteOptions): Promise<C.SetBookingOutcomeResult>;
  listPipelines(o?: ReadOptions): Promise<C.PipelineSummary[]>;
  createStage(i: { pipelineId: string; name: string; outcome?: C.StageOutcome }, o: WriteOptions): Promise<C.PipelineSummary>;
  renameStage(i: { stageId: string; name: string }, o: WriteOptions): Promise<C.PipelineSummary>;
  reorderStages(i: { pipelineId: string; stageIds: string[] }, o: WriteOptions): Promise<C.PipelineSummary>;
  archiveStage(i: { stageId: string; moveDealsTo: string | null }, o: WriteOptions): Promise<C.PipelineSummary>;
  restoreStage(i: { stageId: string }, o: WriteOptions): Promise<C.PipelineSummary>;
  listContacts(q?: ContactListQuery, o?: ReadOptions): Promise<Page<C.ContactRecord>>;
  getContact(id: string, o?: ReadOptions): Promise<C.ContactRecord>;
  createOrFindContact(i: NewContact, o: WriteOptions): Promise<ContactWriteResult>;
  listDeals(q?: DealListQuery, o?: ReadOptions): Promise<ListResult<C.DealSummary>>;
  moveDealStage(i: C.MoveDealStageRequest & { dealId: string }, o: WriteOptions): Promise<C.DealRecord>;
  setDealDetails(i: DealDetailsChange, o: WriteOptions): Promise<C.DealSummary>;
  createDeal(i: C.CreateDealRequest, o: WriteOptions): Promise<C.DealRecord>;
  listIntakeItems(q?: { status?: C.IntakeStatus }, o?: ReadOptions): Promise<ListResult<C.IntakeItemRecord>>;
  linkIntakeItem(i: { itemId: string; contactId: string }, o: WriteOptions): Promise<C.IntakeItemRecord>;
  rejectIntakeItem(itemId: string, o: WriteOptions): Promise<C.IntakeItemRecord>;
  listBookingPages(): Promise<C.BookingPageSummary[]>;
  listThreads(q?: CursorQuery, o?: ReadOptions): Promise<Page<C.ThreadSummary>>;
  getThread(id: string, o?: ReadOptions): Promise<C.ThreadDetail>;
  draftReply(i: NewReply, o: WriteOptions): Promise<C.ReplyRecord>;
  approveReply(replyId: string, o: WriteOptions, destination?: string | null): Promise<C.ReplyRecord>;
  discardReply(replyId: string, o: WriteOptions): Promise<C.ReplyRecord>;
  getResults(q: HomeResultsQuery, o?: ReadOptions): Promise<C.HomeResults>;
  getBriefing(zone: string, o?: ReadOptions): Promise<C.HomeBriefing>;
  openBriefing(i: { asOf: string }, o: WriteOptions): Promise<C.OpenBriefingOutput["result"]>;
  getFollowUpStatus(o?: ReadOptions): Promise<C.FollowUpStatus>;
  updateFollowUpSettings(i: C.UpdateFollowUpSettingsRequest, o: WriteOptions): Promise<C.FollowUpStatus>;
  killFollowUp(i: C.KillFollowUpRequest, o: WriteOptions): Promise<C.FollowUpStatus>;
  resumeFollowUp(o: WriteOptions): Promise<C.FollowUpStatus>;
  startFollowUpRun(o: WriteOptions): Promise<C.FollowUpRunDetail>;
  listFollowUpRuns(q?: CursorQuery, o?: ReadOptions): Promise<Page<C.FollowUpRun>>;
  getFollowUpRun(id: string, o?: ReadOptions): Promise<C.FollowUpRunDetail>;
  getAgentKindStatus(k: C.TemplatedKind, o?: ReadOptions): Promise<C.AgentKindStatus>;
  updateAgentKindSettings(k: C.TemplatedKind, i: C.UpdateAgentKindSettingsRequest, o: WriteOptions): Promise<C.AgentKindStatus>;
  getTemplate(k: C.TemplatedKind, o?: ReadOptions): Promise<C.TemplateState>;
  createTemplateRevision(k: C.TemplatedKind, i: C.CreateTemplateRevisionRequest, o: WriteOptions): Promise<C.TemplateState>;
  approveTemplate(k: C.TemplatedKind, i: C.ApproveTemplateRequest, o: WriteOptions): Promise<C.ApproveApprovalResponse>;
  suggestTemplate(k: C.TemplatedKind, i: C.SuggestTemplateRequest, o: WriteOptions): Promise<C.TemplateSuggestion>;
  startKindRun(k: C.TemplatedKind, o: WriteOptions): Promise<KindRunDetail>;
  getBrowserStatus(o?: ReadOptions): Promise<C.BrowserStatus>;
  updateBrowserSettings(i: C.UpdateBrowserSettingsRequest, o: WriteOptions): Promise<C.BrowserStatus>;
  killBrowser(i: { note?: string }, o: WriteOptions): Promise<C.BrowserStatus>;
  resumeBrowser(o: WriteOptions): Promise<C.BrowserStatus>;
  saveBrowserTarget(i: C.SaveBrowserTargetRequest, o: WriteOptions): Promise<C.BrowserTarget>;
  requestBrowserRun(i: Pick<C.RequestBrowserRunRequest, "targetId" | "month">, o: WriteOptions): Promise<C.BrowserRun>;
  listBrowserRuns(o?: ReadOptions): Promise<C.BrowserRun[]>;
  getBrowserRun(id: string, o?: ReadOptions): Promise<C.BrowserRunDetail>;
  getBusiness(o?: ReadOptions): Promise<BusinessProfileView>;
  updateBusiness(i: C.UpdateBusinessProfileRequest, o: WriteOptions): Promise<BusinessProfileView>;
  getContactEnrichment(contactId: string, o?: ReadOptions): Promise<C.ContactEnrichment>;
  requestEnrichment(contactId: string, o: WriteOptions): Promise<C.EnrichmentRequestRecord>;
  listEnrichmentProposals(o?: ReadOptions): Promise<C.EnrichmentProposal[]>;
  decideEnrichmentProposal(approvalId: string, d: EnrichmentDecision, o: WriteOptions): Promise<void>;
  listSites(o?: ReadOptions): Promise<C.SiteRecord[]>;
  createSite(name: string, o: WriteOptions): Promise<C.SiteRecord>;
  listSiteReleases(siteId: string, o?: ReadOptions): Promise<C.SiteReleaseRecord[]>;
  getSiteRelease(siteId: string, releaseId: string, o?: ReadOptions): Promise<C.SiteReleaseDetail>;
  previewSite(siteId: string, spec: C.SiteSpec): Promise<C.SitePreview>;
  publishSite(
    i: { siteId: string; spec: C.SiteSpec; expectedCurrentReleaseId: string | null }, o: WriteOptions,
  ): Promise<C.SiteReleaseResponse>;
  activateSiteRelease(
    i: { siteId: string; releaseId: string; expectedCurrentReleaseId: string | null }, o: WriteOptions,
  ): Promise<C.SiteReleaseResponse>;
  syncSite(siteId: string): Promise<C.SiteSyncResponse>;
  listCalendarConnections(o?: ReadOptions): Promise<C.CalendarConnection[]>;
  startGoogleConnect(resourceId: string, o: WriteOptions): Promise<{ authorizeUrl: string }>;
  getPendingGoogleConnect(o?: ReadOptions): Promise<C.PendingGoogleConnect | null>;
  confirmGoogleConnect(grantId: string): Promise<C.CalendarConnection>;
  discardGoogleConnect(): Promise<void>;
  disconnectCalendar(connectionId: string, o: WriteOptions): Promise<C.CalendarConnection>;
  listManagedConnections(o?: ReadOptions): Promise<C.Connection[]>;
  startManagedConnect(toolkit: string, shopDomain: string): Promise<{ authorizeUrl: string }>;
  getPendingManagedConnect(o?: ReadOptions): Promise<C.PendingConnection | null>;
  confirmManagedConnect(grantId: string): Promise<C.Connection>;
  cancelManagedConnect(): Promise<CancelManagedConnectResult>;
  checkManagedConnectStatus(o?: ReadOptions): Promise<ManagedConnectOutcome>;
  disconnectManagedConnection(connectionId: string, o: WriteOptions): Promise<C.Connection>;
  listTranscriptions(o?: ReadOptions): Promise<C.TranscriptionSummary[]>;
  getTranscription(id: string, o?: ReadOptions): Promise<C.TranscriptionDetail>;
  listMediaAssets(o?: ReadOptions): Promise<C.MediaAsset[]>;
  uploadMediaAsset(file: Blob, o: WriteOptions): Promise<C.MediaAsset>;
  getMediaAssetContent(assetId: string, o?: ReadOptions): Promise<Blob>;
  listImageVariants(o?: ReadOptions): Promise<C.ImageVariant[]>;
  getImageVariant(variantId: string, o?: ReadOptions): Promise<C.ImageVariant>;
  getImageVariantContent(variantId: string, o?: ReadOptions): Promise<Blob>;
  generateImageVariant(i: C.GenerateVariantRequest, o: WriteOptions): Promise<C.ImageVariant>;
  requestVariantApproval(i: { variantId: string; sha256: string }, o: WriteOptions): Promise<C.ApprovalRecord>;
  rejectImageVariant(i: { variantId: string; sha256: string }, o: WriteOptions): Promise<C.ImageVariant>;
  listActions(q?: { cursor?: string | undefined; limit?: number | undefined }, o?: ReadOptions): Promise<Page<C.ActionLogEntry>>;
  getAction(id: string, o?: ReadOptions): Promise<C.ActionLogEntry>;
  /** What can still be decided, newest first (approvals.md A-11). */
  listApprovals(q?: CursorQuery, o?: ReadOptions): Promise<Page<C.ApprovalView>>;
  countApprovals(o?: ReadOptions): Promise<C.ApprovalSummary>;
  approveApproval(approvalId: string, o: WriteOptions): Promise<C.ApproveApprovalResponse>;
  rejectApproval(approvalId: string, o: WriteOptions): Promise<C.ApprovalRecord>;
  getApproval(approvalId: string, o?: ReadOptions): Promise<C.ApprovalView>;
  /** Alerts for waiting approvals (approvals.md A-18). `publicKey` null: the server sends none. */
  getAlerts(o?: ReadOptions): Promise<C.AlertStatus>;
  addAlertDevice(i: C.AlertSubscription, o: WriteOptions): Promise<C.AlertDevice>;
  removeAlertDevice(deviceId: string, o: WriteOptions): Promise<void>;
  startExport(o: WriteOptions): Promise<{ actionId: string; result: C.ExportStartRead }>;
  getExportPage(exportId: string, file: C.ExportFile, after?: string | null, o?: ReadOptions): Promise<C.ExportPage>;
  listIntakeJobs(o?: ReadOptions): Promise<C.IntakeJob[]>;
  getIntakeJob(id: string, o?: ReadOptions): Promise<C.IntakeJobDetail>;
  proposeIntakeApply(id: string, i: C.IntakeApplyRequest, o: WriteOptions): Promise<{ approvalId: string }>;
  approveIntakeApply(approvalId: string, o: WriteOptions): Promise<void>;
  discardIntakeJob(id: string, o: WriteOptions): Promise<void>;
  getSetup(o?: ReadOptions): Promise<C.SetupRead>;
  applyTemplate(i: C.ApplyTemplateRequest): Promise<C.ApplyTemplateResponse>;
  setBookingPagePublished(pageId: string, published: boolean, o: WriteOptions): Promise<C.BookingPagePublished>;
  updateBookingPage(pageId: string, changes: C.BookingPageChanges, o: WriteOptions): Promise<C.BookingPageUpdated>;
  getBillingPlan(o?: ReadOptions): Promise<C.BillingPlan>;
  getWallet(o?: ReadOptions): Promise<C.WalletSummary>;
  startPlanCheckout(i: C.StartPlanCheckoutRequest, o: WriteOptions): Promise<C.StartPlanCheckoutResponse>;
  openBillingPortal(): Promise<C.BillingPortalResponse>;
}

export type EnrichmentApi = Pick<
  ZsApi, "getContactEnrichment" | "requestEnrichment" | "listEnrichmentProposals" | "decideEnrichmentProposal"
>;

/** Strip formatting people type into phone fields; the API expects E.164. */
export const normalizePhone = (phone: string): string => phone.replace(/[\s().-]/g, "");
export const toUpsertContactRequest = (input: NewContact): C.UpsertContactRequest => ({
  displayName: input.displayName, email: input.email,
  phone: input.phone === null ? null : normalizePhone(input.phone),
  mode: "interactive", consent: { email: null, sms: null },
});
export const matchesSearch = (c: C.ContactRecord, search: string | undefined): boolean => {
  const needle = search?.trim().toLowerCase() ?? "";
  return !needle || [c.displayName, c.email, c.phone].some((f) => f?.toLowerCase().includes(needle));
};
export const byContactName = (a: C.ContactRecord, b: C.ContactRecord) =>
  (a.displayName ?? a.email ?? a.phone ?? "").localeCompare(b.displayName ?? b.email ?? b.phone ?? "");
