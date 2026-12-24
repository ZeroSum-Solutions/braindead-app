"use client";

import {
  keepPreviousData, useInfiniteQuery, useQuery, useQueryClient,
  type InfiniteData, type QueryClient, type QueryKey, type UseQueryOptions,
} from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import type { ActionLogEntry, BillingPlan, BookingRecord, ImageVariant, SlotsResponse, TemplatedKind } from "@zs/contracts";
import { agentActorId } from "./agent-actor";
import { alertsHere, takesAlertsHere } from "./alerts";
import {
  CONTACT_IDS_PER_CALL, isApiError, type ApiErrorKind, type BookingListQuery, type CalendarConnection, type ContactRecord,
  type DealListQuery, type DealSummary, type HomeResultsQuery, type IntakeStatus, type ListResult, type ManagedConnection,
  type Page, type SlotQuery,
} from "./api";
import { useApi } from "./api/react";
import type { BusinessProfileView } from "./api/types";
import { newerProfile } from "./business-profile";
import { preferNewerDeals } from "./deal-merge";
import { useTenantId } from "./session";

/** Key suffixes. `useKeys` prefixes the tenant ID. */
export const keys = {
  resources: ["booking", "resources"] as const, bookingPages: ["booking", "pages"] as const,
  slotsAll: ["booking", "slots"] as const, slots: (query: SlotQuery) => ["booking", "slots", query] as const,
  bookingsAll: ["booking", "bookings"] as const, bookings: (query: BookingListQuery = {}) => ["booking", "bookings", query] as const,
  bookingDetailsAll: ["booking", "detail"] as const, booking: (id: string) => ["booking", "detail", id] as const,
  intakeAll: ["intake", "items"] as const, intake: (status?: IntakeStatus) => ["intake", "items", status ?? "all"] as const,
  pipelines: ["crm", "pipelines"] as const, contactsAll: ["crm", "contacts"] as const,
  contacts: (search = "") => ["crm", "contacts", "list", search] as const,
  contactNames: (ids: readonly string[]) => ["crm", "contacts", "names", ids] as const,
  contact: (id: string) => ["crm", "contact", id] as const,
  contactEnrichment: (id: string) => ["crm", "contact", id, "enrichment"] as const,
  enrichmentProposals: ["crm", "enrichment", "proposals"] as const,
  dealsAll: ["crm", "deals"] as const, deals: (query: DealListQuery = {}) => ["crm", "deals", query] as const,
  briefing: (zone: string) => ["home", "briefing", zone] as const,
  resultsAll: ["home", "results"] as const, results: (query: HomeResultsQuery) => ["home", "results", query] as const,
  actions: ["actions", "list"] as const, action: (id: string) => ["actions", "detail", id] as const,
  approvals: ["approvals", "list"] as const, approvalCount: ["approvals", "count"] as const,
  approvalDesk: ["approvals", "desk"] as const, approval: (id: string) => ["approvals", "detail", id] as const,
  alerts: ["alerts"] as const, othersAlerts: ["alerts", "others"] as const,
  inboxAll: ["inbox"] as const, threads: ["inbox", "threads"] as const, thread: (id: string) => ["inbox", "thread", id] as const,
  agentsAll: ["agents"] as const, agentActor: ["agents", "actor"] as const,
  followUp: ["agents", "followup", "status"] as const, followUpRuns: ["agents", "followup", "runs"] as const,
  followUpRun: (id: string) => ["agents", "followup", "run", id] as const,
  browser: ["agents", "browser", "status"] as const, browserRuns: ["agents", "browser", "runs"] as const,
  browserRun: (id: string) => ["agents", "browser", "run", id] as const,
  agentKind: (kind: TemplatedKind) => ["agents", "kind", kind] as const,
  template: (kind: TemplatedKind) => ["agents", "template", kind] as const,
  business: ["business"] as const, setup: ["setup"] as const, setupDraft: ["setupDraft"] as const, // Typed, never fetched.
  sitesAll: ["sites"] as const, sites: ["sites", "list"] as const,
  siteReleases: (siteId: string) => ["sites", "releases", siteId] as const,
  siteRelease: (siteId: string, releaseId: string) => ["sites", "release", siteId, releaseId] as const,
  siteEdge: (siteId: string, pointerVersion: number) => ["siteEdge", siteId, pointerVersion] as const, // Outside "sites"
  transcriptions: ["transcriptions", "list"] as const, transcription: (id: string) => ["transcriptions", "detail", id] as const,
  docIntakeAll: ["docIntake"] as const, intakeJobs: ["docIntake", "jobs"] as const,
  intakeJob: (id: string) => ["docIntake", "job", id] as const,
  calendarConnections: ["calendarSync", "connections"] as const, calendarPending: ["calendarSync", "pending"] as const,
  managedConnections: ["managedConnections", "list"] as const, managedPending: ["managedConnections", "pending"] as const,
  shopifyClaim: ["managedConnections", "claim"] as const,
  plan: ["ws", "plan"] as const, wallet: ["ws", "wallet"] as const,
  mediaAll: ["media"] as const, mediaAssets: ["media", "assets"] as const, imageVariants: ["media", "variants"] as const,
  mediaContent: (kind: "asset" | "variant", id: string) => ["mediaContent", kind, id] as const, // Outside "media"
};

type Keys = typeof keys;
type Scoped<K> = K extends (...args: infer A) => infer R
  ? (R extends readonly unknown[] ? (...args: A) => readonly [string, ...R] : never)
  : K extends readonly unknown[] ? readonly [string, ...K] : never;
export type ScopedKeys = { [P in keyof Keys]: Scoped<Keys[P]> };
type Api = ReturnType<typeof useApi>;
type QOpts<T> = Omit<UseQueryOptions<T, Error, T, QueryKey>, "queryKey" | "queryFn" | "enabled"> & { enabled?: boolean };

export const scopeKeys = (tenantId: string): ScopedKeys => Object.fromEntries(Object.entries(keys).map(([name, key]) => [
  name, typeof key === "function" ? (...args: unknown[]) => [tenantId, ...(key as (...a: unknown[]) => readonly unknown[])(...args)]
    : [tenantId, ...key],
])) as unknown as ScopedKeys;
export function useKeys(): { keys: ScopedKeys; enabled: boolean } {
  const tenantId = useTenantId();
  return { keys: scopeKeys(tenantId ?? "signed-out"), enabled: tenantId !== null };
}

function useApiQuery<T>(
  key: (k: ScopedKeys) => QueryKey, fn: (api: Api, signal: AbortSignal) => Promise<T>, { enabled = true, ...opts }: QOpts<T> = {},
) {
  const api = useApi(), { keys: k, enabled: signedIn } = useKeys();
  return useQuery({ ...opts, enabled: signedIn && enabled, queryKey: key(k), queryFn: ({ signal }) => fn(api, signal) });
}
function useCursorQuery<T>(
  key: (k: ScopedKeys) => QueryKey, fn: (api: Api, cursor: string | null, signal: AbortSignal) => Promise<Page<T>>,
  { enabled = true, ...opts }: { enabled?: boolean; staleTime?: number; gcTime?: number; placeholderData?: typeof keepPreviousData } = {},
) {
  const api = useApi(), { keys: k, enabled: signedIn } = useKeys();
  return useInfiniteQuery({
    ...opts, enabled: signedIn && enabled, queryKey: key(k), initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) => fn(api, pageParam, signal), getNextPageParam: (last: Page<T>) => last.nextCursor ?? undefined,
  });
}
const sq = <T>(k: keyof ScopedKeys, fn: (a: Api, s: AbortSignal) => Promise<T>, opts?: QOpts<T>) =>
  () => useApiQuery((sk) => sk[k] as QueryKey, fn, opts);
const gateQ = <T>(k: keyof ScopedKeys, fn: (a: Api, s: AbortSignal) => Promise<T>, opts?: QOpts<T>) =>
  (allowed: boolean) => useApiQuery((sk) => sk[k] as QueryKey, fn, { ...opts, enabled: allowed });
const idQ = <T>(key: (k: ScopedKeys, id: string) => QueryKey, fn: (a: Api, id: string, s: AbortSignal) => Promise<T>, opts?: QOpts<T>) =>
  (id: string | null) => useApiQuery((k) => key(k, id ?? "none"), (a, s) => fn(a, id!, s), { ...opts, enabled: id !== null });
const optQ = <P, T>(
  key: (k: ScopedKeys, p: P | null) => QueryKey, fn: (a: Api, p: P, s: AbortSignal) => Promise<T>, opts?: QOpts<T>,
) => (param: P | null) => useApiQuery((k) => key(k, param), (a, s) => fn(a, param!, s), { ...opts, enabled: param !== null });

const pollWhile = <T>(ms: number, pred: (data: NoInfer<T>) => boolean) =>
  (q: { state: { data?: T | undefined } }) => (q.state.data !== undefined && pred(q.state.data) ? ms : false);
const retryUnless = (...kinds: ApiErrorKind[]) => (n: number, err: unknown) => !kinds.some((k) => isApiError(err, k)) && n < 3;
const isActiveRun = (s: string) => s === "queued" || s === "running";
const isTransActive = (s: string) => isActiveRun(s) || s === "failed";
const FRESH_MIN = { staleTime: 0, refetchInterval: 60_000 } as const, NO_CACHE = { staleTime: 0, gcTime: 0 } as const;
const NO_NOT_FOUND_OR_FORBIDDEN = retryUnless("not_found", "forbidden", "unauthorized");

export const WALLET_POLL_MS = 60_000, CALENDAR_POLL_MS = 5_000, PLAN_IDLE_REFRESH_MS = 60_000;
export const PLAN_POLL_MS = 3_000, PLAN_WATCH_POLL_MS = 15_000, PLAN_WATCH_MS = 10 * 60_000, IMAGE_POLL_MS = 2_000;
const PLAN_SETTLED: ReadonlySet<string> = new Set(["trialing", "active", "past_due"]);

export const browserZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
export const useDisplayZone = () => useResources().data?.[0]?.timeZone ?? browserZone();
export const useResources = sq("resources", (a, s) => a.listResources({ signal: s }), { staleTime: Infinity });
export const useSlots = optQ<SlotQuery, SlotsResponse>((k, q) => (q ? k.slots(q) : [...k.slotsAll, "idle"]),
  (a, q, s) => a.getSlots(q, { signal: s }));
export const useBookings = (q: BookingListQuery = {}) => useApiQuery((k) => k.bookings(q), (a, s) => a.listBookings(q, { signal: s }));
export const useBooking = optQ((k, id: string | null) => (id ? k.booking(id) : [...k.bookingDetailsAll, "idle"]),
  (a, id, s) => a.getBooking(id, { signal: s }));
export const useIntakeItems = (status?: IntakeStatus) =>
  useApiQuery((k) => k.intake(status), (a, s) => a.listIntakeItems(status ? { status } : {}, { signal: s }));
export const useBookingPages = sq("bookingPages", (a) => a.listBookingPages(), { staleTime: 5 * 60_000 });
export const useSetup = sq("setup", (a, s) => a.getSetup({ signal: s }), { staleTime: 60_000 });
export const usePipelines = sq("pipelines", (a, s) => a.listPipelines({ signal: s }), { staleTime: 5 * 60_000 });

export function dropBookedTime(queryClient: QueryClient, slotsKey: QueryKey, booking: BookingRecord): void {
  const [taken, takenEnd] = [Date.parse(booking.occupiedStartsAt), Date.parse(booking.occupiedEndsAt)];
  queryClient.setQueriesData<SlotsResponse>({ queryKey: slotsKey }, (cur) => cur?.resourceId === booking.resourceId
    ? { ...cur, slots: cur.slots.filter((s) => Date.parse(s.endsAt) <= taken || Date.parse(s.startsAt) >= takenEnd) } : undefined);
}
export const refreshBookingCustomer = (qc: QueryClient, scoped: ScopedKeys): Promise<unknown> =>
  Promise.all([scoped.bookingsAll, scoped.bookingDetailsAll, scoped.resultsAll].map((queryKey) => qc.invalidateQueries({ queryKey })));
export function useDebouncedValue<T>(value: T, delayMs: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => { const t = setTimeout(() => setSettled(value), delayMs); return () => clearTimeout(t); }, [value, delayMs]);
  return settled;
}
function cachedContact(qc: QueryClient, listKey: QueryKey, id: string): { contact: ContactRecord; updatedAt: number } | undefined {
  for (const query of qc.getQueryCache().findAll({ queryKey: listKey })) {
    if (query.state.isInvalidated) continue;
    const data = query.state.data as InfiniteData<Page<ContactRecord>> | ContactRecord[] | undefined;
    const contact = (Array.isArray(data) ? data : data?.pages.flatMap((p) => p.items) ?? []).find((row) => row.id === id);
    if (contact) return { contact, updatedAt: query.state.dataUpdatedAt };
  }
  return undefined;
}
export const useContacts = (search = "") => useCursorQuery((k) => k.contacts(search),
  (a, c, s) => a.listContacts({ ...(search ? { search } : {}), ...(c ? { cursor: c } : {}) }, { signal: s }),
  { placeholderData: keepPreviousData });
export function useContact(id: string) {
  const qc = useQueryClient(), { keys: k } = useKeys();
  return useApiQuery((sk) => sk.contact(id), (a, s) => a.getContact(id, { signal: s }), {
    initialData: () => cachedContact(qc, k.contactsAll, id)?.contact,
    initialDataUpdatedAt: () => cachedContact(qc, k.contactsAll, id)?.updatedAt,
  });
}
export function useContactNames(ids: readonly string[]) {
  const sorted = useMemo(() => [...new Set(ids)].sort(), [ids]);
  return useApiQuery((k) => k.contactNames(sorted), async (a, signal) => {
    const chunks = Array.from({ length: Math.ceil(sorted.length / CONTACT_IDS_PER_CALL) }, (_, i) =>
      sorted.slice(i * CONTACT_IDS_PER_CALL, (i + 1) * CONTACT_IDS_PER_CALL));
    return (await Promise.all(chunks.map((c) => a.listContacts({ ids: c, limit: c.length }, { signal })))).flatMap((p) => p.items);
  }, { enabled: sorted.length > 0, placeholderData: keepPreviousData });
}
export const useDeals = (query: DealListQuery = {}, options: { enabled?: boolean } = {}) => useApiQuery(
  (k) => k.deals(query), (a, s) => a.listDeals(query, { signal: s }),
  {
    enabled: options.enabled ?? true,
    structuralSharing: (prev, next) => preferNewerDeals(prev as ListResult<DealSummary> | undefined, next as ListResult<DealSummary>),
  },
);
export const useResults = optQ((k, q: HomeResultsQuery | null) => (q ? k.results(q) : [...k.resultsAll, "idle"]),
  (a, q, s) => a.getResults(q, { signal: s }), { placeholderData: keepPreviousData });
/** Fresh on every visit and return. It never polls: H-10 starts the next window at a briefing that somebody saw. */
export const useBriefing = optQ((k, zone: string | null) => k.briefing(zone ?? "none"),
  (a, zone, s) => a.getBriefing(zone, { signal: s }), { staleTime: 0, refetchOnWindowFocus: true });
export const useWallet = gateQ("wallet", (a, s) => a.getWallet({ signal: s }),
  { refetchInterval: WALLET_POLL_MS, refetchOnWindowFocus: true });
export const useActionLog = (allowed: boolean) => useCursorQuery<ActionLogEntry>(
  (k) => k.actions, (a, c, s) => a.listActions(c ? { cursor: c } : {}, { signal: s }), { enabled: allowed, ...NO_CACHE });
export const useActionReceipt = (id: string, allowed: boolean) =>
  useApiQuery((k) => k.action(id), (a, s) => a.getAction(id, { signal: s }), { enabled: allowed, ...NO_CACHE });
export const useApprovals = () =>
  useCursorQuery((k) => k.approvals, (a, c, s) => a.listApprovals(c ? { cursor: c } : {}, { signal: s }), { staleTime: 0 });
export const useApprovalCount = gateQ("approvalCount", (a, s) => a.countApprovals({ signal: s }), FRESH_MIN);
export const useApproval = idQ((k, i) => k.approval(i), (a, i, s) => a.getApproval(i, { signal: s }), { staleTime: 0, retry: NO_NOT_FOUND_OR_FORBIDDEN });
/** The server's list joined with this browser's own state. Coming back from the phone's settings reads both again. */
export const useAlerts = gateQ("alerts", async (a, s) => alertsHere(await a.getAlerts({ signal: s })),
  { staleTime: 0, refetchOnWindowFocus: "always", retry: NO_NOT_FOUND_OR_FORBIDDEN });
/** Only this browser is asked: a member who does not approve has no list on the server. */
export const useOthersAlerts = gateQ("othersAlerts", () => takesAlertsHere(), { staleTime: 0, refetchOnWindowFocus: "always", networkMode: "always" });
export const useThreads = () => useCursorQuery((k) => k.threads, (a, c, s) => a.listThreads(c ? { cursor: c } : {}, { signal: s }));
export function useInboxCount(): number {
  const threads = useThreads();
  return useTenantId() === null ? 0 : threads.data?.pages[0]?.items.filter((t) => t.needsReply || t.needsReview).length ?? 0;
}
export const useThread = idQ((k, i) => k.thread(i), (a, i, s) => a.getThread(i, { signal: s }));
export const useFollowUpStatus = sq("followUp", (a, s) => a.getFollowUpStatus({ signal: s }), FRESH_MIN);
export const useBrowserStatus = sq("browser", (a, s) => a.getBrowserStatus({ signal: s }), { ...FRESH_MIN, retry: false });
export const useBrowserRuns = sq("browserRuns", (a, s) => a.listBrowserRuns({ signal: s }),
  { refetchInterval: pollWhile(5_000, (rows) => rows.some((r) => isActiveRun(r.status))) });
export const useBrowserRun = idQ((k, i) => k.browserRun(i), (a, i, s) => a.getBrowserRun(i, { signal: s }),
  { refetchInterval: pollWhile(5_000, (d) => isActiveRun(d.run.status)) });
export const useAgentKindStatus = (kind: TemplatedKind) =>
  useApiQuery((k) => k.agentKind(kind), (a, s) => a.getAgentKindStatus(kind, { signal: s }), FRESH_MIN);
export const useTemplate = (kind: TemplatedKind, allowed: boolean) =>
  useApiQuery((k) => k.template(kind), (a, s) => a.getTemplate(kind, { signal: s }), { enabled: allowed, staleTime: 0 });
export const useContactEnrichment = (id: string) => useApiQuery((k) => k.contactEnrichment(id),
  (a, s) => a.getContactEnrichment(id, { signal: s }),
  { refetchInterval: pollWhile(4_000, (d) => d.requests.some((r) => ["pending", "leased", "uncertain"].includes(r.status))) });
export const useEnrichmentProposals = sq("enrichmentProposals", (a, s) => a.listEnrichmentProposals({ signal: s }),
  { refetchInterval: 60_000 });
export function useBusinessProfile() {
  const qc = useQueryClient(), { keys: k } = useKeys();
  return useApiQuery((sk) => sk.business, async (a, s) =>
    newerProfile(qc.getQueryData<BusinessProfileView>(k.business), await a.getBusiness({ signal: s })), { staleTime: 60_000 });
}
export const useFollowUpRuns = () =>
  useCursorQuery((k) => k.followUpRuns, (a, c, s) => a.listFollowUpRuns(c ? { cursor: c } : {}, { signal: s }));
export const useFollowUpRun = idQ((k, i) => k.followUpRun(i), (a, i, s) => a.getFollowUpRun(i, { signal: s }));
export function useAgentActorId(): string | null {
  const tenantId = useTenantId();
  return useApiQuery((k) => k.agentActor, () => agentActorId(tenantId!), { staleTime: Infinity, gcTime: Infinity }).data ?? null;
}
export const useTranscriptions = sq("transcriptions", (a, s) => a.listTranscriptions({ signal: s }),
  { refetchInterval: pollWhile(5_000, (jobs) => jobs.some((j) => isTransActive(j.status))) });
export const useTranscription = idQ((k, i) => k.transcription(i), (a, i, s) => a.getTranscription(i, { signal: s }),
  { refetchInterval: pollWhile(5_000, (j) => isTransActive(j.status)) });
export const useIntakeJobs = (allowed = true) => gateQ("intakeJobs", (a, s) => a.listIntakeJobs({ signal: s }),
  { refetchInterval: pollWhile(5_000, (jobs) => jobs.some((j) => j.status === "queued" || j.status === "claimed")) })(allowed);
export const useIntakeJob = idQ((k, i) => k.intakeJob(i), (a, i, s) => a.getIntakeJob(i, { signal: s }));
export const useSites = sq("sites", (a, s) => a.listSites({ signal: s }));
export const useSiteReleases = idQ((k, i) => k.siteReleases(i), (a, i, s) => a.listSiteReleases(i, { signal: s }));
export const useSiteRelease = (siteId: string | null, releaseId: string | null) => useApiQuery(
  (k) => k.siteRelease(siteId ?? "none", releaseId ?? "none"), (a, s) => a.getSiteRelease(siteId!, releaseId!, { signal: s }),
  { enabled: siteId !== null && releaseId !== null, staleTime: Infinity });
export function useSiteEdge(siteId: string | null, pointerVersion: number, enabled = true) {
  const qc = useQueryClient(), { keys: k } = useKeys();
  return useApiQuery((sk) => sk.siteEdge(siteId ?? "none", pointerVersion), async (a) => {
    const answer = await a.syncSite(siteId!);
    qc.setQueryData(k.siteEdge(siteId!, answer.site.pointerVersion), answer.edge);
    if (answer.site.pointerVersion !== pointerVersion) void qc.invalidateQueries({ queryKey: k.sitesAll });
    return answer.edge;
  }, { enabled: enabled && siteId !== null, staleTime: Infinity, retry: false });
}

export const calendarWorkPending = (items: readonly CalendarConnection[] | undefined) =>
  items?.some((i) => i.status === "disconnecting" || (i.status === "active" && i.lastSyncedAt === null)) ?? false;
export const managedWorkPending = (items: readonly ManagedConnection[] | undefined) =>
  items?.some((i) => i.status === "disconnecting") ?? false;
export const imageWorkPending = (items: readonly ImageVariant[] | undefined) =>
  items?.some((i) => i.status === "queued" || i.status === "running" || i.status === "approved") ?? false;

export const useCalendarConnections = sq("calendarConnections", (a, s) => a.listCalendarConnections({ signal: s }),
  { refetchInterval: pollWhile(CALENDAR_POLL_MS, calendarWorkPending) });
export const usePendingGoogleConnect = gateQ("calendarPending", (a, s) => a.getPendingGoogleConnect({ signal: s }), NO_CACHE);
export const useManagedConnections = gateQ("managedConnections", (a, s) => a.listManagedConnections({ signal: s }),
  { refetchInterval: pollWhile(CALENDAR_POLL_MS, managedWorkPending), retry: NO_NOT_FOUND_OR_FORBIDDEN });
export const usePendingManagedConnect = gateQ("managedPending", (a, s) => a.getPendingManagedConnect({ signal: s }),
  { ...NO_CACHE, retry: NO_NOT_FOUND_OR_FORBIDDEN });

type PlanOpts = { poll?: boolean | undefined; watchUntil?: number | undefined };
export const planRefetchInterval = (data: Pick<BillingPlan, "status"> | undefined, opts: PlanOpts, now: number): number | false =>
  opts.watchUntil !== undefined && now < opts.watchUntil ? PLAN_WATCH_POLL_MS
    : opts.poll && !(data && PLAN_SETTLED.has(data.status)) ? PLAN_POLL_MS : false;
export const planReadBehavior = (opts: PlanOpts = {}) => ({
  staleTime: 0, refetchOnWindowFocus: true as const,
  refetchInterval: (q: { state: { data?: BillingPlan | undefined } }) =>
    planRefetchInterval(q.state.data, opts, Date.now()) || PLAN_IDLE_REFRESH_MS,
});
export const usePlan = (opts: PlanOpts = {}) =>
  useApiQuery((k) => k.plan, (a, s) => a.getBillingPlan({ signal: s }), planReadBehavior(opts));
export const useMediaAssets = sq("mediaAssets", (a, s) => a.listMediaAssets({ signal: s }), { retry: retryUnless("not_found") });
export const useImageVariants = sq("imageVariants", (a, s) => a.listImageVariants({ signal: s }),
  { refetchInterval: pollWhile(IMAGE_POLL_MS, imageWorkPending) });

export function useImageUrl(kind: "asset" | "variant", id: string | null) {
  const content = useApiQuery((k) => k.mediaContent(kind, id ?? "none"),
    (a, s) => (kind === "asset" ? a.getMediaAssetContent(id!, { signal: s }) : a.getImageVariantContent(id!, { signal: s })),
    { enabled: id !== null, staleTime: Infinity });
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!content.data) return undefined;
    const made = URL.createObjectURL(content.data); setUrl(made);
    return () => { URL.revokeObjectURL(made); setUrl(null); };
  }, [content.data]);
  return { url, isError: content.isError, error: content.error, refetch: content.refetch };
}
