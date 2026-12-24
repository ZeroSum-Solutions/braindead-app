/** In-memory booking/CRM demo API mirroring server validation, 400->403->409 ordering, and actor-bound canonical replays. */
import * as C from "@zs/contracts";
import type { z } from "zod";
import { newId as defaultNewId } from "../../id";
import { addDays, localIso, wallTimeInstants, weekdayOf, weekRanges, zonedDateKey } from "../../time";
import { contactNotFound, demoError, threadNotFound } from "../errors";
import * as T from "../types";
import { demoActionLog } from "./actions";
import { createDemoAlerts, type DemoAlertControls } from "./alerts";
import { createDemoApprovals } from "./approvals";
import { createDemoAgents, type DemoActor, type DemoAgentControls, type DemoRole } from "./agents";
import { createDemoBilling } from "./billing";
import { createDemoBriefing } from "./briefing";
import { createDemoBrowser, type DemoBrowserControls } from "./browser";
import { createDemoCalendar, type DemoCalendarControls } from "./calendar";
import { createDemoEnrichment } from "./enrichment";
import { createDemoExport, type DemoExportControls } from "./export";
import { createDemoManagedConnections, type DemoManagedConnectionsControls } from "./managed-connections";
import {
  buildSeed, DEMO_BOOKING_PAGE, DEMO_BUSINESS_SUBJECT, DEMO_OWNER, DEMO_PIPELINE, DEMO_RESOURCES,
  DEMO_STAFF, DEMO_TENANT_ID, type DemoBooking, type DemoResource,
} from "./seed";
import { createDemoSetup, type DemoSetupControls } from "./setup";
import * as S from "./shared";
import { createDemoStages } from "./stages";
import { createDemoTemplates, type DemoTemplateControls } from "./templates";

export type DemoClock = S.DemoClock;
export interface DemoAdapterOptions { clock?: DemoClock; newId?: () => string; latencyMs?: number; pipelines?: C.PipelineSummary[] }
export interface DemoControls extends
  DemoAgentControls, DemoTemplateControls, DemoBrowserControls, DemoCalendarControls, DemoManagedConnectionsControls, DemoSetupControls,
  DemoExportControls, DemoAlertControls {
  editBusinessElsewhere(changes?: C.BusinessProfileChanges): C.BusinessProfile;
  /** The server answers with facts that this dashboard cannot read. */
  hideFacts(): void;
  /** Another tab signs in to this company. `readSession` is what a tab reads to notice it. */
  signInElsewhere(tenantId: string): void;
  readSession(): Promise<{ status: "signed_in"; tenantId: string; userId: string; role: DemoRole }>;
  actAs(role: DemoRole): void; currentActor(): DemoActor; onActorChange(listener: () => void): () => void;
  bookAsSomeoneElse(resourceId: string, startsAt: string): C.BookingRecord;
  editDealElsewhere(dealId: string, details?: Partial<Pick<C.DealSummary, "value" | "leadSource">>): C.DealRecord;
  loseNextResponse(options?: { goOffline?: boolean; signInTo?: string }): void; setOffline(offline: boolean): void;
  failNextBookingLink(): void; raceNextBookingLink(): void; writeLog(): DemoWrite[]; expireSession(): void;
  delayNextWrite(ms: number): void; failDealReads(failing: boolean): void; failBookingReads(failing: boolean): void;
  setPipelines(pipelines: C.PipelineSummary[]): void; setOpenHours(weekday: number, hours: [number, number] | null): void;
  approveReplyElsewhere(replyId: string): C.ReplyRecord; changeEmailElsewhere(contactId: string, email: string): void;
}
export type DemoApi = Pick<T.ZsApi, Exclude<keyof T.ZsApi,
  | "listActions" | "getAction" | "listTranscriptions" | "getTranscription" | "listIntakeJobs" | "getIntakeJob"
  | "proposeIntakeApply" | "approveIntakeApply" | "discardIntakeJob" | "listSites" | "createSite" | "listSiteReleases"
  | "getSiteRelease" | "previewSite" | "publishSite" | "activateSiteRelease" | "syncSite" | "listMediaAssets" | "uploadMediaAsset"
  | "getMediaAssetContent" | "listImageVariants" | "getImageVariant" | "getImageVariantContent" | "generateImageVariant"
  | "requestVariantApproval" | "rejectImageVariant">> & DemoControls;
export interface DemoWrite { operation: string; idempotencyKey: string; payload: unknown; outcome: "applied" | "replayed" | "rejected" }

const PREVIEW_LENGTH = 140;
const BUSINESS_SCALARS = [
  "displayName", "legalName", "phoneE164", "timeZone", "currency", "postalAddress", "description", "services", "hours", "tone",
] as const;
const clip = (t: string | null) => t === null ? null : t.length <= PREVIEW_LENGTH ? t : `${t.slice(0, PREVIEW_LENGTH - 1)}…`;
const latest = (...vals: (string | null | undefined)[]) => vals.reduce<string | null>((b, v) => (v && (!b || v > b) ? v : b), null);
const toDealRec = ({ value: _v, leadSource: _s, wonAt: _w, ...r }: C.DealSummary): C.DealRecord => r;
const toBookRec = ({ title: _t, contactName: _c, source: _s, intakeItemId: _i, ...r }: DemoBooking): C.BookingRecord => r;
const byWeekTotals = <X extends { thisWeek: number; lastWeek: number }>(key: (i: X) => string) => (a: X, b: X) =>
  b.thisWeek - a.thisWeek || b.lastWeek - a.lastWeek || key(a).localeCompare(key(b));

const byIdMap = <X extends { id: string }>(xs: X[]) => new Map(xs.map((i) => [i.id, i]));
export function createDemoAdapter(options: DemoAdapterOptions = {}): DemoApi {
  const clock = S.clockOf(options.clock), newId = options.newId ?? defaultNewId, delay = S.createWait(options.latencyMs ?? 0);
  const seed = buildSeed(clock.now());
  const contacts = byIdMap(seed.contacts), deals = byIdMap(seed.deals), bookings = byIdMap<DemoBooking>(seed.bookings);
  const intakeItems = byIdMap(seed.intakeItems), replies = byIdMap(seed.replies);
  const cancellations = new Map<string, { cancelledAt: string; reason: string | null }>();
  const outcomes = new Map<string, { outcome: "completed" | "no_show"; at: string }>();
  const links = new Map<string, { contactId: string | null; revision: number }>();
  const replays = new Map<string, { fingerprint: string; result: unknown }>();
  const writes: DemoWrite[] = [];
  let offline = false, expired = false, delayNext = 0, dealReadsFail = false, bookingReadsFail = false;
  let loseNext: { goOffline: boolean; signInTo: string | undefined } | null = null, factsHidden = false, nextLinkFails = false, nextLinkRaced = false;
  let pipelines = S.clone(options.pipelines ?? [DEMO_PIPELINE]);
  const resources = S.clone(DEMO_RESOURCES), bookingPages = [S.clone(DEMO_BOOKING_PAGE)];
  let actor: DemoActor = { role: "owner", userId: DEMO_OWNER.userId };
  let signedInTo = DEMO_TENANT_ID;
  const actorListeners = new Set<() => void>();
  const nowIso = () => clock.now().toISOString();
  const wait = async () => { await delay(); if (offline) throw S.networkError(); if (expired) throw demoError("Unauthorized"); };

  const waitToWrite = async () => {
    await wait();
    if (delayNext > 0) { const ms = delayNext; delayNext = 0; await new Promise((r) => setTimeout(r, ms)); }
  };
  const answer = <R>(result: R): R => {
    if (loseNext) { offline = loseNext.goOffline; signedInTo = loseNext.signInTo ?? signedInTo; loseNext = null; throw S.networkError(); }
    return S.clone(result);
  };
  async function idempotent<R>(operation: string, payload: unknown, opts: T.WriteOptions, run: () => R): Promise<R> {
    const key = opts?.idempotencyKey;
    if (!key) throw new TypeError(`${operation} needs an Idempotency-Key from the caller`);
    await waitToWrite();
    const log = (outcome: DemoWrite["outcome"]) => writes.push({ operation, idempotencyKey: key, payload: S.clone(payload), outcome });
    const fp = S.canonicalFingerprint(actor.userId, operation, payload), prev = replays.get(key);
    if (prev) {
      if (prev.fingerprint !== fp) { log("rejected"); throw S.conflict("idempotency_key_reused"); }
      log("replayed"); return answer(prev.result as R);
    }
    let result: R;
    try { result = run(); } catch (err) { log("rejected"); throw err; }
    log("applied"); replays.set(key, { fingerprint: fp, result: S.clone(result) }); return answer(result);
  }
  const ctx: S.DemoCtx = { now: () => clock.now(), newId, wait, waitToWrite, answer, idempotent, parse: S.parseWith, actor: () => actor };

  // Business profile state (formerly demo/business.ts).
  let profile: C.BusinessProfile = {
    displayName: S.DEMO_BUSINESS, legalName: null, phoneE164: null, timeZone: null, currency: "USD",
    postalAddress: null, description: null, services: [], hours: null, tone: null, policies: [], factMarks: {},
    revision: 1, updatedAt: nowIso(),
  };
  const factVal = (fact: (typeof C.MARKED_FACTS)[number], from: C.BusinessProfile) =>
    fact === "policies" ? from.policies.map(({ title, text }) => ({ title, text })) : from[fact];
  function applyBusiness(changes: C.BusinessProfileChanges, marked = true): void {
    const next: C.BusinessProfile = { ...profile, revision: profile.revision + 1, updatedAt: nowIso() };
    const mark: C.FactMark = { setBy: actor.userId, setAt: next.updatedAt, revision: next.revision };
    for (const k of BUSINESS_SCALARS) if (changes[k] !== undefined) (next as Record<string, unknown>)[k] = changes[k];
    if (changes.policies !== undefined) {
      next.policies = changes.policies.map((p) =>
        profile.policies.find((o) => o.title === p.title && o.text === p.text) ?? { ...p, ...mark });
    }
    const marks = { ...profile.factMarks };
    for (const fact of C.MARKED_FACTS) {
      if (JSON.stringify(factVal(fact, next)) === JSON.stringify(factVal(fact, profile))) continue;
      if (marked) marks[fact] = mark; else delete marks[fact];
    }
    next.factMarks = marks; profile = next;
  }

  const resourceOrThrow = (id: string) => { const r = resources.find((i) => i.id === id); if (!r) throw S.forbidden(); return r; };
  const horizonOf = (r: DemoResource) =>
    r.bookingHorizonMinutes === undefined ? Infinity : clock.now().getTime() + r.bookingHorizonMinutes * S.MIN_MS;
  const clashes = (r: DemoResource, occStart: number, occEnd: number) => [...bookings.values()].some((b) =>
    b.resourceId === r.id && b.status !== "cancelled"
    && Date.parse(b.occupiedStartsAt) < occEnd && occStart < Date.parse(b.occupiedEndsAt));
  function gridStarts(r: DemoResource, dateKey: string): number[] {
    const hours = r.hours[weekdayOf(dateKey)];
    if (!hours) return [];
    const [y, m, d] = dateKey.split("-").map(Number) as [number, number, number], starts: number[] = [];
    for (let min = Math.ceil(hours[0] / r.slotStepMinutes) * r.slotStepMinutes; min + r.slotLengthMinutes <= hours[1]; min += r.slotStepMinutes) {
      starts.push(...wallTimeInstants(y, m, d, min, r.timeZone));
    }
    return starts.sort((a, b) => a - b);
  }
  function insertBooking(r: DemoResource, startsAt: string, id: string, title: string | null): DemoBooking {
    const slot = S.occupiedSlot(r, Date.parse(startsAt));
    if (clashes(r, slot.occStart, slot.occEnd)) throw S.conflict("overlap");
    const rec: DemoBooking = {
      id, tenantId: DEMO_TENANT_ID, resourceId: r.id, startsAt: S.isoAt(slot.startsMs), endsAt: S.isoAt(slot.endsMs),
      occupiedStartsAt: S.isoAt(slot.occStart), occupiedEndsAt: S.isoAt(slot.occEnd),
      bufferBeforeMinutes: r.bufferBeforeMinutes, bufferAfterMinutes: r.bufferAfterMinutes,
      status: "confirmed", createdAt: nowIso(), title, contactName: null, source: "owner", intakeItemId: null,
    };
    bookings.set(rec.id, rec); return rec;
  }
  function toView(b: DemoBooking): T.BookingView {
    const item = b.intakeItemId ? intakeItems.get(b.intakeItemId) : undefined;
    const contact = item?.contactId ? contacts.get(item.contactId) : undefined;
    const link = links.get(b.id), linked = link?.contactId ? contacts.get(link.contactId) : undefined;
    return {
      ...b, ...(outcomes.has(b.id) ? { outcome: outcomes.get(b.id)!.outcome } : {}), ...(link ? { contactName: null } : {}),
      customer: item ? { contactId: item.contactId, name: contact?.displayName ?? item.submitted.name, status: item.status }
        : link?.contactId ? { contactId: link.contactId, name: linked?.displayName ?? null, status: "linked" } : null,
    };
  }
  const contactResult = (bookingId: string, contactId: string | null, revision: number): C.BookingContactResult => ({
    bookingId, revision,
    customer: contactId ? { contactId, name: contacts.get(contactId)?.displayName ?? null, status: "linked" } : null,
  });
  const setLink = (bookingId: string, expected: number, nextId: string | null, skipIfNull: boolean) => {
    const link = links.get(bookingId), rev = link?.revision ?? 0;
    S.checkRevision(rev, expected);
    if ((skipIfNull && !link) || (link?.contactId ?? null) === nextId) return contactResult(bookingId, nextId, rev);
    links.set(bookingId, { contactId: nextId, revision: rev + 1 });
    return contactResult(bookingId, nextId, rev + 1);
  };
  const withLiveBooking = (i: C.IntakeItemRecord): C.IntakeItemRecord =>
    i.booking && bookings.get(i.booking.id)?.status === "cancelled" ? { ...i, booking: null } : i;
  const pendingItem = (id: string) => S.requireStatus(intakeItems, id, "possible_match", "already_reviewed");
  const draftOrThrow = (id: string) => S.requireStatus(replies, id, "draft", "not_draft", true);
  const saveDeal = (deal: C.DealSummary, patch: Partial<C.DealSummary>) => {
    const updated: C.DealSummary = { ...deal, ...patch, revision: deal.revision + 1, updatedAt: nowIso() };
    deals.set(updated.id, updated); return updated;
  };
  const setReply = (draft: C.ReplyRecord, status: C.ReplyRecord["status"], extra: Partial<C.ReplyRecord>) => {
    const updated: C.ReplyRecord = { ...draft, status, ...extra }; replies.set(draft.id, updated); return updated;
  };
  const writableStage = (pipelineId: string, stageId: string) => {
    const pipeline = pipelines.find((p) => p.id === pipelineId);
    const archived = pipeline?.archivedStages.some((s) => s.id === stageId) ?? false;
    const stage = pipeline?.stages.find((s) => s.id === stageId);
    if (!pipeline || (!stage && !archived)) throw S.forbidden();
    if (archived) throw S.conflict("stage_archived");
    return { pipeline, stage: stage! };
  };
  const parseBookOp = <Sch extends z.ZodType>(input: { bookingId: string }, schema: Sch) => {
    const { bookingId: rawId, ...rest } = input;
    return { req: S.parseWith(schema, rest), bookingId: S.parseWith(C.uuidSchema, rawId) };
  };
  const pageRes = <X extends { id: string }>(rows: X[], limit: number, cursor?: string) => {
    const page = S.paginate(rows, limit, cursor);
    return { items: S.clone(page.items), nextCursor: page.nextCursor };
  };
  const customerData = (id: string) => ({
    contact: contacts.get(id)!, reqs: [...intakeItems.values()].filter((i) => i.contactId === id),
    sent: [...replies.values()].filter((r) => r.contactId === id && r.status !== "discarded"),
  });
  function allThreads(): C.ThreadSummary[] {
    const cids = new Set<string>();
    for (const i of intakeItems.values()) if (i.contactId) cids.add(i.contactId);
    for (const r of replies.values()) if (r.status !== "discarded") cids.add(r.contactId);
    const threads: C.ThreadSummary[] = [...cids].map((id) => {
      const { contact: c, reqs, sent } = customerData(id);
      const lastIn = latest(...reqs.map((i) => i.createdAt)), lastApproved = latest(...sent.map((r) => r.approvedAt));
      const texts = [
        ...reqs.flatMap((i) => (i.submitted.notes === null ? [] : [{ at: i.createdAt, id: i.id, text: i.submitted.notes }])),
        ...sent.map((r) => ({ at: r.createdAt, id: r.id, text: r.body })),
      ].sort(S.newestFirst((x) => x.at));
      return {
        id: `c_${id}`, kind: "customer", contactId: id, intakeItemId: null, name: c.displayName ?? c.email ?? c.phone ?? "Customer",
        email: c.email, preview: clip(texts[0]?.text ?? null),
        lastActivityAt: latest(lastIn, ...sent.flatMap((r) => [r.createdAt, r.approvedAt, r.settledAt]))!,
        needsReply: lastIn !== null && (lastApproved === null || lastApproved < lastIn),
        needsReview: false, drafts: sent.filter((r) => r.status === "draft").length,
      };
    });
    for (const i of intakeItems.values()) if (!i.contactId) threads.push({
      id: `v_${i.id}`, kind: "visitor", contactId: null, intakeItemId: i.id, name: i.submitted.name, email: i.submitted.email,
      preview: clip(i.submitted.notes), lastActivityAt: i.createdAt, needsReply: false,
      needsReview: i.status === "possible_match", drafts: 0,
    });
    const key = (t: C.ThreadSummary) => t.contactId ?? t.intakeItemId!;
    return threads.sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt) || key(a).localeCompare(key(b)));
  }

  const { companyBudget, ...agents } = createDemoAgents({
    ...ctx, contacts, intakeItems, replies, seed: seed.followUp, suggestionSpend: (now) => suggestionSpend(now),
    browserSpend: (now) => browserSpend(now),
  });
  const { seedWording, suggestionSpend, ...templates } = createDemoTemplates({
    ...ctx, globalKilled: () => agents.globalAgentKill(), companyBudget,
  });
  const { browserSpend, ...browser } = createDemoBrowser({ ...ctx, companyBudget });
  const stages = createDemoStages({ ...ctx, deals, pipelines: () => pipelines, setPipelines: (next) => { pipelines = next; } });
  const enrichment = createDemoEnrichment({
    ...ctx, hasContact: (id) => contacts.has(id),
    contactName: (id) => contacts.get(id)?.displayName ?? null,
    contactDomain: (id) => contacts.get(id)?.email?.split("@")[1] ?? null,
  });
  const approveDraft = (replyId: string, expected?: string | null) => {
    S.requireOwner(ctx.actor);
    const draft = draftOrThrow(replyId), email = contacts.get(draft.contactId)?.email;
    if (!email) throw S.conflict("no_email");
    if (expected && expected !== email) throw S.conflict("destination_changed");
    return setReply(draft, "approved", { approvedBy: DEMO_OWNER, approvedAt: nowIso() });
  };
  const approvals = createDemoApprovals({
    ...ctx, enrichment, drafts: () => [...replies.values()].filter((r) => r.status === "draft"),
    contact: (id) => contacts.get(id), sendDraft: approveDraft,
  });
  const calendar = createDemoCalendar({ ...ctx, resources });
  const setup = createDemoSetup({
    ...ctx, profileTimeZone: () => profile.timeZone, confirmTimeZone: (zone) => applyBusiness({ timeZone: zone }, false),
    confirmFacts: ({ expectedRevision, ...facts }, timeZone) => {
      S.checkRevision(profile.revision, expectedRevision); applyBusiness({ ...facts, timeZone });
    },
    seedWording, resources, bookingPages, addPipeline: (p) => { pipelines = [...pipelines, p]; },
  });
  const briefing = createDemoBriefing({
    ...ctx, bookings, contacts, replies, threads: allThreads, approvalCount: () => approvals.countApprovals(),
  });
  const managedConnections = createDemoManagedConnections(ctx);
  const billing = createDemoBilling({
    clock, wait, actor: () => actor,
    switches: async (offer) => {
      const [followUp, reminder, review] = await Promise.all([
        agents.getFollowUpStatus(), templates.getAgentKindStatus("appointment_reminder"), templates.getAgentKindStatus("review_request"),
      ]);
      const of = (s: { blockedBy: C.FollowUpStopReason | null }, approved: boolean) =>
        C.planFeatureSwitch({ readOnly: false, running: true, approved, equipped: true, blockedBy: C.planFeatureBlock(s.blockedBy) });
      // As the server does (PL-26, PL-27): the daily draft cap is no reason, and an offer decides the company budget again.
      const company = companyBudget(clock.now()), budget = offer ? C.companyDailyBudgetMicros(offer.plan) : company.capMicros;
      const own = followUp.blockedBy === "daily_cap" || followUp.blockedBy === "company_budget" ? null : followUp.blockedBy;
      const blockedBy = own ?? (company.spentMicros >= budget ? "company_budget" : null);
      return {
        appointment_reminder: of(reminder, templates.hasUsableApproval("appointment_reminder")),
        review_request: of(review, templates.hasUsableApproval("review_request")),
        inquiry_followup: of({ blockedBy }, true), missed_call_textback: "disabled",
      };
    },
  });

  const actions = demoActionLog(clock.now().getTime());
  const exporting = createDemoExport(ctx, () => ({
    contacts, deals, bookings, intakeItems, replies, links, outcomes, cancellations, pipelines, profile, actions,
  }));

  return {
    ...agents, ...templates, ...browser, ...stages, ...enrichment, ...approvals, ...calendar, ...setup, ...managedConnections, ...billing,
    ...exporting, ...briefing, ...createDemoAlerts(ctx),
    getBusiness: async () => {
      await wait();
      return { ...S.clone(profile), ...(factsHidden ? { hours: null, factsUnavailable: true as const } : {}) };
    },
    async updateBusiness(input, opts) {
      await S.ensureOwner(ctx);
      return idempotent("business.profile.update", input, opts, () => {
        const req = S.parseWith(C.updateBusinessProfileRequestSchema, input);
        S.checkRevision(profile.revision, req.expectedRevision);
        applyBusiness(req.changes); return S.clone(profile);
      });
    },
    editBusinessElsewhere(changes = { legalName: `${profile.displayName} Ltd` }) { applyBusiness(changes); return S.clone(profile); },
    listResources: async () => {
      await wait(); return resources.map(({ id, name, timeZone, slotLengthMinutes }) => ({ id, name, timeZone, slotLengthMinutes }));
    },
    async getSlots({ resourceId, from, to, zone }) {
      await wait();
      const q = S.parseWith(C.slotsQuerySchema, { resourceId, from, to, ...(zone ? { zone } : {}) }), r = resourceOrThrow(q.resourceId);
      const [fromMs, toMs] = [Date.parse(q.from), Date.parse(q.to)], labelZone = q.zone ?? r.timeZone;
      const earliest = clock.now().getTime() + r.minimumNoticeMinutes * S.MIN_MS, horizon = horizonOf(r);
      const slots: { startsAt: string; endsAt: string; localStart: string }[] = [];
      for (let day = zonedDateKey(fromMs, r.timeZone), last = zonedDateKey(toMs, r.timeZone); day <= last; day = addDays(day, 1)) {
        for (const start of gridStarts(r, day)) {
          const slot = S.occupiedSlot(r, start);
          const off = start < fromMs || slot.endsMs > toMs || start < earliest || start >= horizon;
          if (off || clashes(r, slot.occStart, slot.occEnd)) continue;
          slots.push({ startsAt: S.isoAt(slot.startsMs), endsAt: S.isoAt(slot.endsMs), localStart: localIso(slot.startsMs, labelZone) });
        }
      }
      return { resourceId: r.id, timeZone: r.timeZone, zone: labelZone, slots };
    },
    async listBookings(q = {}) {
      await wait(); if (bookingReadsFail) throw S.networkError();
      const [fromMs, toMs] = [q.from ? Date.parse(q.from) : -Infinity, q.to ? Date.parse(q.to) : Infinity];
      const rows = [...bookings.values()].filter((i) => (!q.resourceId || i.resourceId === q.resourceId) && Date.parse(i.endsAt) > fromMs
        && Date.parse(i.startsAt) < toMs && (q.status === "all" || i.status === (q.status ?? "confirmed"))
        && (!q.contactId || toView(i).customer?.contactId === q.contactId))
        .sort((a, b) => a.startsAt.localeCompare(b.startsAt)).map(toView);
      return T.completeList(S.clone(q.limit === undefined ? rows : rows.slice(0, q.limit)));
    },
    createBooking: (input, opts) => S.runMutation(ctx, "booking.create", input, opts, C.createBookingRequestSchema, (req) => {
      const r = resourceOrThrow(req.resourceId), ms = Date.parse(req.startsAt);
      const onGrid = !Number.isNaN(ms) && gridStarts(r, zonedDateKey(ms, r.timeZone)).includes(ms);
      if (!onGrid || ms < clock.now().getTime() + r.minimumNoticeMinutes * S.MIN_MS || ms >= horizonOf(r)) {
        throw S.conflict("slot_unavailable");
      }
      return toBookRec(insertBooking(r, req.startsAt, newId(), null));
    }),
    async getBooking(id) {
      await wait(); if (bookingReadsFail) throw S.networkError();
      S.parseWith(C.uuidSchema, id);
      const cancelled = cancellations.get(id);
      return S.clone({
        ...toView(S.findOwned(bookings, id)), customerRevision: links.get(id)?.revision ?? 0,
        ...(cancelled ? { cancelledAt: cancelled.cancelledAt, cancellationReason: cancelled.reason } : {}),
        ...(outcomes.has(id) ? { outcomeAt: outcomes.get(id)!.at } : {}),
      });
    },
    async linkBookingContact(input, opts) {
      if (nextLinkFails) { nextLinkFails = false; await wait(); throw S.networkError(); }
      return S.runMutation(ctx, "booking.contact.link", input, opts, C.linkBookingContactInputSchema, (req) => {
        const booking = S.findOwned(bookings, req.bookingId);
        if (booking.source !== "owner") throw S.conflict("intake_booking");
        if (!contacts.has(req.contactId)) throw S.notFound();
        if (nextLinkRaced) {
          nextLinkRaced = false;
          const other = [...contacts.keys()].find((id) => id !== req.contactId);
          if (other) links.set(booking.id, { contactId: other, revision: (links.get(booking.id)?.revision ?? 0) + 1 });
        }
        return setLink(booking.id, req.expectedRevision, req.contactId, false);
      });
    },
    unlinkBookingContact: (input, opts) => S.runMutation(ctx, "booking.contact.unlink", input, opts, C.unlinkBookingContactInputSchema,
      (req) => setLink(S.findOwned(bookings, req.bookingId).id, req.expectedRevision, null, true)),
    async cancelBooking(input, opts) {
      const { req, bookingId } = parseBookOp(input, C.cancelBookingRequestSchema);
      const canonical = { bookingId, reason: req.reason ?? null, notifyCustomer: req.notifyCustomer ?? true };
      return idempotent("booking.cancel", canonical, opts, (): C.CancelBookingResult => {
        const booking = S.findOwned(bookings, bookingId), done = cancellations.get(bookingId);
        if (booking.status === "cancelled" && done) {
          return { booking: toBookRec(booking), cancelledAt: done.cancelledAt, reason: done.reason, customerNotice: "already_cancelled" };
        }
        if (Date.parse(booking.endsAt) <= clock.now().getTime()) throw S.conflict("booking_over");
        booking.status = "cancelled"; outcomes.delete(bookingId);
        const rec = { cancelledAt: nowIso(), reason: canonical.reason }; cancellations.set(bookingId, rec);
        const customer = toView(booking).customer, email = customer?.contactId ? contacts.get(customer.contactId)?.email : undefined;
        const notice: C.CancelNotice = !canonical.notifyCustomer ? "off"
          : !customer?.contactId ? "no_customer" : email && !/[@.]invalid$/i.test(email) ? "queued" : "no_email";
        return { booking: toBookRec(booking), cancelledAt: rec.cancelledAt, reason: rec.reason, customerNotice: notice };
      });
    },
    async setBookingOutcome(input, opts) {
      const { req, bookingId } = parseBookOp(input, C.setBookingOutcomeRequestSchema);
      return idempotent("booking.outcome.set", { bookingId, outcome: req.outcome }, opts, (): C.SetBookingOutcomeResult => {
        const booking = S.findOwned(bookings, bookingId);
        if (booking.status === "cancelled") throw S.conflict("booking_cancelled");
        if (Date.parse(booking.startsAt) > clock.now().getTime()) throw S.conflict("booking_not_started");
        const cur = outcomes.get(bookingId);
        if (cur?.outcome === req.outcome) return { booking: toBookRec(booking), outcome: cur.outcome, outcomeAt: cur.at, changed: false };
        const mark = { outcome: req.outcome, at: nowIso() }; outcomes.set(bookingId, mark);
        return { booking: toBookRec(booking), outcome: mark.outcome, outcomeAt: mark.at, changed: true };
      });
    },
    listPipelines: async () => { await wait(); return S.clone(pipelines); },
    async listContacts(q = {}) {
      await wait();
      const ids = q.ids ? new Set(q.ids) : null;
      const rows = [...contacts.values()].filter((i) => T.matchesSearch(i, q.search) && (!ids || ids.has(i.id))).sort(T.byContactName);
      return pageRes(rows, q.limit ?? T.CONTACT_PAGE_SIZE, q.cursor);
    },
    getContact: async (id) => { await wait(); return S.clone(S.findOwned(contacts, id, contactNotFound)); },
    createOrFindContact: (input, opts) => idempotent("crm.contact.create-or-find", input, opts, (): T.ContactWriteResult => {
      const { email, phone, displayName } = S.parseWith(C.upsertContactRequestSchema, T.toUpsertContactRequest(input));
      const all = [...contacts.values()];
      const byEmail = email ? all.find((i) => i.email === email) : undefined;
      const byPhone = phone ? all.find((i) => i.phone === phone) : undefined;
      if (byEmail && byPhone && byEmail.id !== byPhone.id) throw S.conflict("split_identity");
      if (byEmail ?? byPhone) return { contact: (byEmail ?? byPhone)!, created: false };
      const at = nowIso(), contact: C.ContactRecord = {
        id: newId(), tenantId: DEMO_TENANT_ID, displayName: displayName?.trim() || null, email, phone,
        consent: { email: null, sms: null }, createdAt: at, updatedAt: at,
      };
      contacts.set(contact.id, contact); return { contact, created: true };
    }),
    async listDeals(q = {}) {
      await wait(); if (dealReadsFail) throw S.networkError();
      const rows = [...deals.values()]
        .filter((i) => (!q.contactId || i.contactId === q.contactId) && (!q.pipelineId || i.pipelineId === q.pipelineId))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      return T.completeList(S.clone(rows));
    },
    moveDealStage: (input, opts) => idempotent("crm.deal.move-stage", input, opts, () => {
      const { dealId, ...body } = input, move = S.parseWith(C.moveDealStageRequestSchema, body), deal = deals.get(dealId);
      if (!deal || deal.pipelineId !== move.pipelineId) throw S.forbidden();
      const { pipeline, stage } = writableStage(move.pipelineId, move.stageId);
      S.checkRevision(deal.revision, move.expectedRevision);
      const at = nowIso(), wasWon = pipeline.stages.find((s) => s.id === deal.stageId)?.outcome === "won";
      return toDealRec(saveDeal(deal, { stageId: move.stageId, wonAt: stage.outcome === "won" ? (wasWon ? deal.wonAt : at) ?? at : null }));
    }),
    createDeal: (input, opts) => S.runMutation(ctx, "crm.deal.create", input, opts, C.createDealRequestSchema, (req): C.DealRecord => {
      if (!contacts.has(req.contactId)) throw S.forbidden();
      const { stage } = writableStage(req.pipelineId, req.stageId);
      const at = nowIso(), deal: C.DealSummary = {
        id: newId(), tenantId: DEMO_TENANT_ID, contactId: req.contactId, pipelineId: req.pipelineId, stageId: req.stageId,
        title: req.title, revision: 1, createdAt: at, updatedAt: at, value: null, leadSource: null,
        wonAt: stage.outcome === "won" ? at : null,
      };
      deals.set(deal.id, deal); return toDealRec(deal);
    }),
    setDealDetails: (input, opts) => idempotent("crm.deal.set-details", input, opts, () => {
      const { dealId, ...body } = input, change = S.parseWith(C.setDealDetailsRequestSchema, body);
      const deal = S.findOwned(deals, dealId, S.forbidden);
      S.checkRevision(deal.revision, change.expectedRevision);
      return saveDeal(deal, { value: change.value, leadSource: change.leadSource });
    }),
    async listIntakeItems(q = {}) {
      await wait();
      const { status } = S.parseWith(C.listIntakeItemsQuerySchema, q);
      const rows = [...intakeItems.values()].map(withLiveBooking).filter((i) => !status || i.status === status)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
      return T.completeList(S.clone(rows));
    },
    linkIntakeItem: (input, opts) => idempotent("intake.item.link", input, opts, () => {
      const { contactId } = S.parseWith(C.linkIntakeItemRequestSchema, { contactId: input.contactId }), item = pendingItem(input.itemId);
      const contact = S.findOwned(contacts, contactId, S.forbidden);
      const fill = (ch: "email" | "sms") => {
        const g = item.consent[ch];
        return contact.consent[ch] ?? (g ? { status: g.status, source: `intake:${item.id}`, recordedAt: g.recordedAt } : null);
      };
      const consent = { email: fill("email"), sms: fill("sms") };
      if (JSON.stringify(consent) !== JSON.stringify(contact.consent)) {
        contacts.set(contact.id, { ...contact, consent, updatedAt: nowIso() });
      }
      const linked: C.IntakeItemRecord = { ...item, status: "linked", contactId, reviewedAt: nowIso() };
      intakeItems.set(item.id, linked); return linked;
    }),
    rejectIntakeItem: (itemId, opts) => idempotent("intake.item.reject", { itemId }, opts, () => {
      const rejected: C.IntakeItemRecord = { ...pendingItem(itemId), status: "rejected", reviewedAt: nowIso() };
      intakeItems.set(itemId, rejected); return rejected;
    }),
    listBookingPages: async () => { await wait(); S.requireOwner(ctx.actor); return S.clone(bookingPages); },
    async listThreads(q = {}) {
      await wait();
      return pageRes(allThreads(), S.parseWith(C.listThreadsQuerySchema, { limit: q.limit ?? T.THREAD_PAGE_SIZE }).limit, q.cursor);
    },
    async getThread(id) {
      await wait();
      const parsed = C.threadIdSchema.safeParse(id), summary = parsed.success ? allThreads().find((t) => t.id === parsed.data) : undefined;
      if (!summary) throw threadNotFound();
      const cd = summary.kind === "customer" ? customerData(summary.contactId!) : null;
      const reqs = cd ? cd.reqs : [...intakeItems.values()].filter((i) => i.id === summary.intakeItemId);
      const entries: C.ThreadEntry[] = [
        ...reqs.map((i): C.ThreadEntry => ({
          type: "request", id: i.id, at: i.createdAt, channel: i.channel, status: i.status,
          name: i.submitted.name, notes: i.submitted.notes, booking: withLiveBooking(i).booking,
        })),
        ...(cd ? cd.sent.map((reply): C.ThreadEntry => ({ type: "reply", at: reply.createdAt, reply })) : []),
      ].sort((a, b) => a.at.localeCompare(b.at));
      return S.clone<C.ThreadDetail>({
        ...summary, phone: cd ? cd.contact.phone ?? null : reqs[0]?.submitted.phone ?? null,
        entries: entries.slice(-C.THREAD_ENTRY_LIMIT), olderEntries: entries.length > C.THREAD_ENTRY_LIMIT,
      });
    },
    draftReply: (input, opts) => S.runMutation(ctx, "inbox.reply.draft", input, opts, C.draftReplyRequestSchema, (req) => {
      if (!contacts.has(req.contactId)) throw S.forbidden();
      const reply = S.makeReply({
        id: newId(), contactId: req.contactId, subject: req.subject ?? DEMO_BUSINESS_SUBJECT,
        body: req.body, status: "draft", draftedBy: actor.role === "owner" ? DEMO_OWNER : DEMO_STAFF, createdAt: nowIso(),
      });
      replies.set(reply.id, reply); return reply;
    }),
    approveReply: (replyId, opts, dest) => idempotent("inbox.reply.approve", { replyId, destination: dest ?? null }, opts,
      () => approveDraft(replyId, dest)),
    discardReply: (replyId, opts) => idempotent("inbox.reply.discard", { replyId }, opts,
      () => setReply(draftOrThrow(replyId), "discarded", { discardedAt: nowIso() })),
    async getResults(query) {
      await wait();
      const parsed = S.parseWith(C.resultsQuerySchema, query);
      const { thisWeek, lastWeek } = weekRanges(clock.now().getTime(), parsed.zone, parsed.weekStart);
      const weekOf = (instant: string | null) => {
        if (!instant) return null;
        const ms = Date.parse(instant);
        return ms >= thisWeek.from && ms < thisWeek.to ? "thisWeek" : ms >= lastWeek.from && ms < lastWeek.to ? "lastWeek" : null;
      };
      const tally = () => ({ thisWeek: 0, lastWeek: 0 });
      const tallyBy = <X, Src extends string>(items: Iterable<X>, a: Src, b: Src, at: (x: X) => string, isA: (x: X) => boolean) => {
        const out = { ...tally(), bySource: [{ source: a, ...tally() }, { source: b, ...tally() }] };
        for (const x of items) { const w = weekOf(at(x)); if (!w) continue; out[w] += 1; out.bySource[isA(x) ? 0 : 1]![w] += 1; }
        return out;
      };
      const leads = tallyBy(contacts.values(), "website", "manual", (c) => c.createdAt,
        (c) => [...intakeItems.values()].some((i) => i.contactId === c.id && i.status === "new_contact"));
      const taken = tallyBy(bookings.values(), "website", "owner", (b) => b.createdAt, (b) => b.source === "website");
      const wonDeals = tally();
      const revenue = new Map<string, {
        thisWeek: number; lastWeek: number; bySource: Map<C.RevenueSource, { thisWeek: number; lastWeek: number }>;
      }>();
      for (const d of deals.values()) {
        const w = weekOf(d.wonAt); if (!w) continue;
        wonDeals[w] += 1; if (!d.value) continue;
        const entry = revenue.get(d.value.currency) ?? { ...tally(), bySource: new Map() };
        const src = d.leadSource ?? "unset", s = entry.bySource.get(src) ?? tally();
        entry[w] += d.value.amountMinor; s[w] += d.value.amountMinor; entry.bySource.set(src, s); revenue.set(d.value.currency, entry);
      }
      return S.clone<C.HomeResults>({
        zone: parsed.zone, weekStart: parsed.weekStart,
        thisWeek: { from: S.isoAt(thisWeek.from), to: S.isoAt(thisWeek.to) },
        lastWeek: { from: S.isoAt(lastWeek.from), to: S.isoAt(lastWeek.to) },
        leads, bookings: taken, wonDeals,
        revenue: [...revenue].map(([currency, e]) => ({
          currency, thisWeek: e.thisWeek, lastWeek: e.lastWeek,
          bySource: [...e.bySource].map(([source, sums]) => ({ source, ...sums })).sort(byWeekTotals((i) => i.source)),
        })).sort(byWeekTotals((i) => i.currency)),
      });
    },
    bookAsSomeoneElse: (resourceId, startsAt) =>
      toBookRec(insertBooking(resourceOrThrow(resourceId), startsAt, newId(), "Booked by phone")),
    editDealElsewhere: (dealId, details = {}) => toDealRec(S.clone(saveDeal(S.findOwned(deals, dealId, S.forbidden), details))),
    approveReplyElsewhere: (replyId) =>
      S.clone(setReply(draftOrThrow(replyId), "approved", { approvedBy: DEMO_OWNER, approvedAt: nowIso() })),
    changeEmailElsewhere(id, email) { contacts.set(id, { ...S.findOwned(contacts, id), email, updatedAt: nowIso() }); },
    loseNextResponse(opts = {}) { loseNext = { goOffline: opts.goOffline ?? false, signInTo: opts.signInTo }; },
    hideFacts() { factsHidden = true; },
    setOffline(v) { offline = v; }, failNextBookingLink() { nextLinkFails = true; }, raceNextBookingLink() { nextLinkRaced = true; },
    writeLog: () => S.clone(writes), expireSession() { expired = true; }, delayNextWrite(ms) { delayNext = ms; },
    failDealReads(v) { dealReadsFail = v; }, failBookingReads(v) { bookingReadsFail = v; },
    setPipelines(next) { pipelines = S.clone(next).map((p) => ({ ...p, archivedStages: p.archivedStages ?? [] })); },
    setOpenHours(weekday, hours) { for (const r of resources) if (hours) r.hours[weekday] = [...hours]; else delete r.hours[weekday]; },
    actAs(role) { actor = { role, userId: (role === "owner" ? DEMO_OWNER : DEMO_STAFF).userId }; for (const l of actorListeners) l(); },
    currentActor: () => ({ ...actor }),
    signInElsewhere(id) { signedInTo = id; },
    readSession: async () => { await wait(); return { status: "signed_in", tenantId: signedInTo, ...actor }; },
    onActorChange(l) { actorListeners.add(l); return () => { actorListeners.delete(l); }; },
  };
}
