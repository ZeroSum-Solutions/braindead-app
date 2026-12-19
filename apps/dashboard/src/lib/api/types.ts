import type {
  ActionLogEntry, AgentKindStatus, ApplyTemplateResponse, ApprovalRecord, ApproveApprovalResponse,
  ApproveTemplateRequest, BillingPlan, BillingPortalResponse, BookingContactResult, BookingOutcome,
  BookingPageChanges, BookingPagePublished, BookingPageSummary, BookingPageUpdated, BookingRecord,
  BookingSummary, BrowserRun, BrowserRunDetail, BrowserStatus, BrowserTarget, BusinessProfile,
  CalendarConnection, CancelBookingResult, Connection, ContactEnrichment, ContactRecord,
  CreateBookingRequest, CreateDealRequest, CreateTemplateRevisionRequest, DealRecord, DealSummary,
  DealValue, EnrichmentProposal, EnrichmentRequestRecord, FollowUpRun, FollowUpRunDetail,
  FollowUpStatus, GenerateVariantRequest, HomeResults, ImageVariant, IntakeApplyRequest,
  IntakeItemRecord, IntakeJob, IntakeJobDetail, IntakeStatus, KillFollowUpRequest, KindDecision,
  LeadSource, MediaAsset, MoveDealStageRequest, PendingConnection, PendingGoogleConnect,
  PipelineSummary, ReplyRecord, RequestBrowserRunRequest, ResourceSummary, SaveBrowserTargetRequest,
  SetBookingOutcomeResult, SetDealDetailsRequest, SetupRead, SitePreview, SiteRecord,
  SiteReleaseDetail, SiteReleaseRecord, SiteReleaseResponse, SiteSpec, SiteSyncResponse,
  SlotsResponse, StageOutcome, StartPlanCheckoutRequest, StartPlanCheckoutResponse,
  SuggestTemplateRequest, TemplateState, TemplateSuggestion, TemplatedKind, ThreadDetail,
  ThreadSummary, TranscriptionDetail, TranscriptionSummary, UpdateAgentKindSettingsRequest,
  UpdateBrowserSettingsRequest, UpdateBusinessProfileRequest, UpdateFollowUpSettingsRequest,
  UpsertContactRequest, WalletSummary, WeekStart,
} from "@zs/contracts";

export type {
  AgentKindStatus, ApprovalRecord, ApproveApprovalResponse, BookingContactResult, BookingOutcome,
  BookingPageChanges, BookingPageSummary, BookingPageUpdated, BookingRecord, BusinessProfile,
  CalendarConnection, CalendarConnectionStatus, CancelBookingResult, ConsentEvidence, ContactEnrichment,
  ContactRecord, DealRecord, DealSummary, DealValue, EmailEntry, EnrichmentProposal,
  EnrichmentRequestRecord, FollowUpDecision, FollowUpRun, FollowUpRunDetail, FollowUpSettings,
  FollowUpSkipReason, FollowUpStatus, FollowUpStopReason, GenerateVariantRequest, HomeResults,
  ImageVariant, IntakeApplyRequest, IntakeItemRecord, IntakeJob, IntakeJobDetail, IntakeStatus,
  LeadSource, MediaAsset, PendingGoogleConnect, PipelineSummary, ReplyEntry, ReplyRecord, ReplyStatus,
  RequestEntry, ResourceSummary, SetBookingOutcomeResult, SitePreview, SiteRecord, SiteReleaseDetail,
  SiteReleaseRecord, SiteReleaseResponse, SiteSpec, SiteSyncResponse, SlotsResponse, StageOutcome,
  TemplateState, TemplateSuggestion, TemplatedKind, ThreadDetail, ThreadEntry, ThreadSummary,
  UpdateFollowUpSettingsRequest, WalletSummary, WeekStart,
  Connection as ManagedConnection, ConnectionStatus as ManagedConnectionStatus,
  PendingConnection as PendingManagedConnection,
} from "@zs/contracts";

/** Caller-owned Idempotency-Key (see `useIntentKey`); reused across retries of the same write. */
export interface WriteOptions { idempotencyKey: string } export interface ReadOptions { signal?: AbortSignal }
export interface ListResult<T> { items: T[]; incomplete: boolean; loaded: number }
export interface Page<T> { items: T[]; nextCursor: string | null } export interface CursorQuery { cursor?: string; limit?: number }
export const completeList = <T>(items: T[]): ListResult<T> => ({ items, incomplete: false, loaded: items.length });

export type BookingView = BookingRecord & {
  title?: string | null; contactName?: string | null; source?: BookingSummary["source"];
  intakeItemId?: string | null; customer?: BookingSummary["customer"]; outcome?: BookingSummary["outcome"];
};
export type BookingDetailView = BookingView & { customerRevision: number };
export interface BookingContactLink { bookingId: string; contactId: string; expectedRevision: number }
export type BookingContactUnlink = Omit<BookingContactLink, "contactId">;
export const bookingCustomerName = (b: BookingView): string | null => b.customer?.name ?? b.contactName ?? null;
export interface SlotQuery { resourceId: string; from: string; to: string; zone?: string }
export interface BookingCancel { bookingId: string; reason?: string | null; notifyCustomer?: boolean }
export interface BookingOutcomeInput { bookingId: string; outcome: BookingOutcome }
export interface ContactListQuery extends CursorQuery { search?: string; ids?: readonly string[] }
export interface DealListQuery { contactId?: string; pipelineId?: string }
export interface BookingListQuery {
  resourceId?: string; from?: string; to?: string; contactId?: string;
  status?: "confirmed" | "cancelled" | "all"; limit?: number;
}
export type NewBooking = CreateBookingRequest; export type NewDeal = CreateDealRequest;
export interface NewContact { displayName: string | null; email: string | null; phone: string | null }
export interface ContactWriteResult { contact: ContactRecord; created: boolean }
export type StageMove = MoveDealStageRequest & { dealId: string };
export interface NewStage { pipelineId: string; name: string; outcome?: StageOutcome }
export interface StageRename { stageId: string; name: string } export interface StageRestore { stageId: string }
export interface StageOrder { pipelineId: string; stageIds: string[] }
export interface StageArchive { stageId: string; moveDealsTo: string | null }
export type DealDetailsChange = Omit<SetDealDetailsRequest, "value"> & { dealId: string; value: DealValue | null };
export interface IntakeLink { itemId: string; contactId: string }
export type ThreadListQuery = CursorQuery; export type FollowUpRunQuery = CursorQuery;
export interface NewReply { contactId: string; subject: string | null; body: string }
export interface HomeResultsQuery { zone: string; weekStart: WeekStart }
export type KindRunDetail = FollowUpRun & { decisions: KindDecision[] };
/** `factsUnavailable` marks missing/unrecognized company facts (BP-16..BP-19) so saves never wipe them. */
export type BusinessProfileView = BusinessProfile & { factsUnavailable?: true };
export type EnrichmentDecision = "approve" | "reject";
export interface SitePublish { siteId: string; spec: SiteSpec; expectedCurrentReleaseId: string | null }
export type ReleaseActivation = Omit<SitePublish, "spec"> & { releaseId: string };
export interface ManagedConnectOutcome { connection: "connected" | "confirm" | "pending" | "error"; reason?: string | undefined }
export interface CancelManagedConnectResult { cancelled: boolean; revokeFailed: boolean }
export interface VariantDecision { variantId: string; sha256: string }

export const RUN_PAGE_SIZE = 20; export const THREAD_PAGE_SIZE = 30; export const ACTION_PAGE_SIZE = 30;
export const CONTACT_PAGE_SIZE = 50; export const CONTACT_IDS_PER_CALL = 100;

export interface BookingApi {
  listResources(options?: ReadOptions): Promise<ResourceSummary[]>;
  getSlots(query: SlotQuery, options?: ReadOptions): Promise<SlotsResponse>;
  listBookings(query?: BookingListQuery, options?: ReadOptions): Promise<ListResult<BookingView>>;
  createBooking(input: NewBooking, options: WriteOptions): Promise<BookingRecord>;
  getBooking(id: string, options?: ReadOptions): Promise<BookingDetailView>;
  linkBookingContact(input: BookingContactLink, options: WriteOptions): Promise<BookingContactResult>;
  unlinkBookingContact(input: BookingContactUnlink, options: WriteOptions): Promise<BookingContactResult>;
  cancelBooking(input: BookingCancel, options: WriteOptions): Promise<CancelBookingResult>;
  setBookingOutcome(input: BookingOutcomeInput, options: WriteOptions): Promise<SetBookingOutcomeResult>;
}
export interface CrmApi {
  listPipelines(options?: ReadOptions): Promise<PipelineSummary[]>;
  createStage(input: NewStage, options: WriteOptions): Promise<PipelineSummary>;
  renameStage(input: StageRename, options: WriteOptions): Promise<PipelineSummary>;
  reorderStages(input: StageOrder, options: WriteOptions): Promise<PipelineSummary>;
  archiveStage(input: StageArchive, options: WriteOptions): Promise<PipelineSummary>;
  restoreStage(input: StageRestore, options: WriteOptions): Promise<PipelineSummary>;
  listContacts(query?: ContactListQuery, options?: ReadOptions): Promise<Page<ContactRecord>>;
  getContact(id: string, options?: ReadOptions): Promise<ContactRecord>;
  createOrFindContact(input: NewContact, options: WriteOptions): Promise<ContactWriteResult>;
  listDeals(query?: DealListQuery, options?: ReadOptions): Promise<ListResult<DealSummary>>;
  moveDealStage(input: StageMove, options: WriteOptions): Promise<DealRecord>;
  setDealDetails(input: DealDetailsChange, options: WriteOptions): Promise<DealSummary>;
  createDeal(input: NewDeal, options: WriteOptions): Promise<DealRecord>;
}
export interface IntakeApi {
  listIntakeItems(query?: { status?: IntakeStatus }, options?: ReadOptions): Promise<ListResult<IntakeItemRecord>>;
  linkIntakeItem(input: IntakeLink, options: WriteOptions): Promise<IntakeItemRecord>;
  rejectIntakeItem(itemId: string, options: WriteOptions): Promise<IntakeItemRecord>;
  listBookingPages(): Promise<BookingPageSummary[]>;
}
export interface InboxApi {
  listThreads(query?: ThreadListQuery, options?: ReadOptions): Promise<Page<ThreadSummary>>;
  getThread(id: string, options?: ReadOptions): Promise<ThreadDetail>;
  draftReply(input: NewReply, options: WriteOptions): Promise<ReplyRecord>;
  approveReply(replyId: string, options: WriteOptions, destination?: string | null): Promise<ReplyRecord>;
  discardReply(replyId: string, options: WriteOptions): Promise<ReplyRecord>;
}
export interface HomeApi { getResults(query: HomeResultsQuery, options?: ReadOptions): Promise<HomeResults> }
export interface FollowUpApi {
  getFollowUpStatus(options?: ReadOptions): Promise<FollowUpStatus>;
  updateFollowUpSettings(input: UpdateFollowUpSettingsRequest, options: WriteOptions): Promise<FollowUpStatus>;
  killFollowUp(input: KillFollowUpRequest, options: WriteOptions): Promise<FollowUpStatus>;
  resumeFollowUp(options: WriteOptions): Promise<FollowUpStatus>;
  startFollowUpRun(options: WriteOptions): Promise<FollowUpRunDetail>;
  listFollowUpRuns(query?: FollowUpRunQuery, options?: ReadOptions): Promise<Page<FollowUpRun>>;
  getFollowUpRun(id: string, options?: ReadOptions): Promise<FollowUpRunDetail>;
}
export interface TemplatedKindsApi {
  getAgentKindStatus(kind: TemplatedKind, options?: ReadOptions): Promise<AgentKindStatus>;
  updateAgentKindSettings(kind: TemplatedKind, input: UpdateAgentKindSettingsRequest, options: WriteOptions): Promise<AgentKindStatus>;
  getTemplate(kind: TemplatedKind, options?: ReadOptions): Promise<TemplateState>;
  createTemplateRevision(kind: TemplatedKind, input: CreateTemplateRevisionRequest, options: WriteOptions): Promise<TemplateState>;
  approveTemplate(kind: TemplatedKind, input: ApproveTemplateRequest, options: WriteOptions): Promise<ApproveApprovalResponse>;
  suggestTemplate(kind: TemplatedKind, input: SuggestTemplateRequest, options: WriteOptions): Promise<TemplateSuggestion>;
  startKindRun(kind: TemplatedKind, options: WriteOptions): Promise<KindRunDetail>;
}
export interface AgentsApi extends FollowUpApi, TemplatedKindsApi {}
export interface BrowserApi {
  getBrowserStatus(options?: ReadOptions): Promise<BrowserStatus>;
  updateBrowserSettings(input: UpdateBrowserSettingsRequest, options: WriteOptions): Promise<BrowserStatus>;
  killBrowser(input: { note?: string }, options: WriteOptions): Promise<BrowserStatus>;
  resumeBrowser(options: WriteOptions): Promise<BrowserStatus>;
  saveBrowserTarget(input: SaveBrowserTargetRequest, options: WriteOptions): Promise<BrowserTarget>;
  requestBrowserRun(input: Pick<RequestBrowserRunRequest, "targetId" | "month">, options: WriteOptions): Promise<BrowserRun>;
  listBrowserRuns(options?: ReadOptions): Promise<BrowserRun[]>;
  getBrowserRun(id: string, options?: ReadOptions): Promise<BrowserRunDetail>;
}
export interface BusinessApi {
  getBusiness(options?: ReadOptions): Promise<BusinessProfileView>;
  updateBusiness(input: UpdateBusinessProfileRequest, options: WriteOptions): Promise<BusinessProfileView>;
}
export interface EnrichmentApi {
  getContactEnrichment(contactId: string, options?: ReadOptions): Promise<ContactEnrichment>;
  requestEnrichment(contactId: string, options: WriteOptions): Promise<EnrichmentRequestRecord>;
  listEnrichmentProposals(options?: ReadOptions): Promise<EnrichmentProposal[]>;
  decideEnrichmentProposal(approvalId: string, decision: EnrichmentDecision, options: WriteOptions): Promise<void>;
}
export interface SitesApi {
  listSites(options?: ReadOptions): Promise<SiteRecord[]>;
  createSite(name: string, options: WriteOptions): Promise<SiteRecord>;
  listSiteReleases(siteId: string, options?: ReadOptions): Promise<SiteReleaseRecord[]>;
  getSiteRelease(siteId: string, releaseId: string, options?: ReadOptions): Promise<SiteReleaseDetail>;
  previewSite(siteId: string, spec: SiteSpec): Promise<SitePreview>;
  publishSite(input: SitePublish, options: WriteOptions): Promise<SiteReleaseResponse>;
  activateSiteRelease(input: ReleaseActivation, options: WriteOptions): Promise<SiteReleaseResponse>;
  syncSite(siteId: string): Promise<SiteSyncResponse>;
}
export interface CalendarSyncApi {
  listCalendarConnections(options?: ReadOptions): Promise<CalendarConnection[]>;
  startGoogleConnect(resourceId: string, options: WriteOptions): Promise<{ authorizeUrl: string }>;
  getPendingGoogleConnect(options?: ReadOptions): Promise<PendingGoogleConnect | null>;
  confirmGoogleConnect(grantId: string): Promise<CalendarConnection>;
  discardGoogleConnect(): Promise<void>;
  disconnectCalendar(connectionId: string, options: WriteOptions): Promise<CalendarConnection>;
}
export interface ManagedConnectionsApi {
  listManagedConnections(options?: ReadOptions): Promise<Connection[]>;
  startManagedConnect(toolkit: string, shopDomain: string): Promise<{ authorizeUrl: string }>;
  getPendingManagedConnect(options?: ReadOptions): Promise<PendingConnection | null>;
  confirmManagedConnect(grantId: string): Promise<Connection>;
  cancelManagedConnect(): Promise<CancelManagedConnectResult>;
  checkManagedConnectStatus(options?: ReadOptions): Promise<ManagedConnectOutcome>;
  disconnectManagedConnection(connectionId: string, options: WriteOptions): Promise<Connection>;
}
export interface TranscriptionApi {
  listTranscriptions(options?: ReadOptions): Promise<TranscriptionSummary[]>;
  getTranscription(id: string, options?: ReadOptions): Promise<TranscriptionDetail>;
}
export interface MediaApi {
  listMediaAssets(options?: ReadOptions): Promise<MediaAsset[]>;
  uploadMediaAsset(file: Blob, options: WriteOptions): Promise<MediaAsset>;
  getMediaAssetContent(assetId: string, options?: ReadOptions): Promise<Blob>;
  listImageVariants(options?: ReadOptions): Promise<ImageVariant[]>;
  getImageVariant(variantId: string, options?: ReadOptions): Promise<ImageVariant>;
  getImageVariantContent(variantId: string, options?: ReadOptions): Promise<Blob>;
  generateImageVariant(input: GenerateVariantRequest, options: WriteOptions): Promise<ImageVariant>;
  requestVariantApproval(input: VariantDecision, options: WriteOptions): Promise<ApprovalRecord>;
  rejectImageVariant(input: VariantDecision, options: WriteOptions): Promise<ImageVariant>;
}
export interface ActionLogApi {
  listActions(query?: { cursor?: string | undefined; limit?: number | undefined }, options?: ReadOptions): Promise<Page<ActionLogEntry>>;
  getAction(id: string, options?: ReadOptions): Promise<ActionLogEntry>;
}
export interface ApprovalsApi { approveApproval(approvalId: string, options: WriteOptions): Promise<ApproveApprovalResponse> }
export interface DocumentIntakeApi {
  listIntakeJobs(options?: ReadOptions): Promise<IntakeJob[]>;
  getIntakeJob(id: string, options?: ReadOptions): Promise<IntakeJobDetail>;
  proposeIntakeApply(id: string, input: IntakeApplyRequest, options: WriteOptions): Promise<{ approvalId: string }>;
  approveIntakeApply(approvalId: string, options: WriteOptions): Promise<void>;
  discardIntakeJob(id: string, options: WriteOptions): Promise<void>;
}
export interface SetupApi {
  getSetup(options?: ReadOptions): Promise<SetupRead>;
  applyTemplate(input: { templateId: string; timeZone: string }): Promise<ApplyTemplateResponse>;
  setBookingPagePublished(pageId: string, published: boolean, options: WriteOptions): Promise<BookingPagePublished>;
  updateBookingPage(pageId: string, changes: BookingPageChanges, options: WriteOptions): Promise<BookingPageUpdated>;
}
export interface BillingApi {
  getBillingPlan(options?: ReadOptions): Promise<BillingPlan>;
  getWallet(options?: ReadOptions): Promise<WalletSummary>;
  startPlanCheckout(input: StartPlanCheckoutRequest, options: WriteOptions): Promise<StartPlanCheckoutResponse>;
  openBillingPortal(): Promise<BillingPortalResponse>;
}

export type ZsApi = ActionLogApi & BillingApi & BookingApi & CrmApi & IntakeApi & InboxApi & HomeApi & AgentsApi & BrowserApi
  & BusinessApi & EnrichmentApi & SitesApi & CalendarSyncApi & ManagedConnectionsApi & TranscriptionApi
  & DocumentIntakeApi & MediaApi & ApprovalsApi & SetupApi;

/** Strip formatting people type into phone fields; the API expects E.164. */
export const normalizePhone = (phone: string): string => phone.replace(/[\s().-]/g, "");
export const toUpsertContactRequest = (input: NewContact): UpsertContactRequest => ({
  displayName: input.displayName, email: input.email,
  phone: input.phone === null ? null : normalizePhone(input.phone),
  mode: "interactive", consent: { email: null, sms: null },
});
export const matchesSearch = (c: ContactRecord, search: string | undefined): boolean => {
  const needle = search?.trim().toLowerCase() ?? "";
  return !needle || [c.displayName, c.email, c.phone].some((f) => f?.toLowerCase().includes(needle));
};
export const byContactName = (a: ContactRecord, b: ContactRecord) =>
  (a.displayName ?? a.email ?? a.phone ?? "").localeCompare(b.displayName ?? b.email ?? b.phone ?? "");
