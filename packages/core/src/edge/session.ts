// M1/M2a/M3b edge session: binds verified principals to the shared dispatcher under live RBAC.
import * as C from "@zs/contracts";
import type { ScopedDatabase, Transaction, TransactionOptions } from "@zs/db";
import type { KeyObject } from "node:crypto";
import { createDispatcher, type DispatchConfig, type DispatchContext } from "../actions/dispatch.js";
import { getActionReceipt, listActionLog } from "../actions/log.js";
import * as agents from "../agents/index.js";
import * as approvals from "../approvals/index.js";
import { automationHandlers } from "../automation/handlers.js";
import type { StripePlansClient } from "../billing/plan-stripe.js";
import * as plansMod from "../billing/plans.js";
import type { StripeClient } from "../billing/stripe.js";
import * as topUpsMod from "../billing/topups.js";
import * as booking from "../booking/index.js";
import { readClock } from "../booking/slots.js";
import { BROWSER_MEMBER_PERMISSIONS, browserHandlers } from "../browser/handlers.js";
import { businessHandlers, getBusinessProfile } from "../business/index.js";
import * as cal from "../calendar/index.js";
import * as conn from "../connections/index.js";
import * as crm from "../crm/index.js";
import { dealDetailsHandlers, setDealDetails } from "../deals/details.js";
import { smsStatusHandlers } from "../delivery/sms-status.js";
import { suppressionHandlers } from "../delivery/suppression.js";
import { documentIntakeHandlers } from "../document-intake/handlers.js";
import { enrichmentHandlers } from "../enrichment/handlers.js";
import { imageHandlers, type ImageDependencies } from "../images/handlers.js";
import { pngIsComplete, readImageInfo, sizeAllowed } from "../images/png.js";
import { sha256Hex } from "../images/port.js";
import { assetColumns, findVariant, listAssets, listVariants, variantRecord, type AssetRow } from "../images/records.js";
import { inboundEmailHandlers } from "../inbound-email/actions.js";
import { inboxHandlers } from "../inbox/index.js";
import * as intake from "../intake/index.js";
import { memberProfile, requireMember, type MemberAccess } from "../members/access.js";
import { listMembers, memberHandlers } from "../members/handlers.js";
import { outreachHandlers } from "../outreach/handlers.js";
import * as rBook from "../reads/booking.js";
import * as rCrm from "../reads/crm.js";
import { homeResults } from "../reads/home.js";
import { getThread, listThreads, type InboxReadOptions } from "../reads/inbox.js";
import { listBookingPages, listIntakeItems } from "../reads/intake.js";
import * as setup from "../setup/index.js";
import type { ShopifyPort } from "../shopify/port.js";
import { createSite, listSites, siteHandlers, type SiteCompiler } from "../sites/index.js";
import * as src from "../sources/index.js";
import { templateHandlers } from "../templates/handlers.js";
import { templatedKindHandlers } from "../templates/send.js";
import { transcriptionHandlers } from "../transcription/handlers.js";
import { voiceHandlers } from "../voice/actions.js";
import { getWallet } from "../wallet/index.js";
import { keyedEnvelope, mustFind, parsePrincipal, toJson } from "./dispatch-util.js";
import { validationError } from "./errors.js";
import { derivedId } from "./ids.js";
import { createReplyMethods } from "./reply-flow.js";
import { createSiteMethods } from "./site-methods.js";

export interface EdgeDependencies {
  readonly db: ScopedDatabase; readonly clock: { now(): Date }; readonly generateId: () => string;
  readonly bookingKeys?: { readonly secret: string; readonly publicBaseUrl: string };
  readonly billing?: { readonly stripe: StripeClient; readonly plans?: StripePlansClient };
  readonly shopifyBilling?: { readonly appHandle: string }; readonly voiceWebhook?: boolean;
  readonly calendar?: {
    readonly google: cal.GoogleClient; readonly stateSecrets: cal.OAuthStateSecrets; readonly tokenPublicKey: KeyObject;
  };
  readonly connections?: {
    readonly connector: conn.ConnectorPort; readonly stateSecrets: conn.ConnectionStateSecrets;
    readonly limiter: conn.ConnectionLimiter; readonly report?: (e: conn.ConnectionsQuotaReport) => void;
    readonly shopify?: ShopifyPort;
  };
  readonly sites?: { readonly store: C.SiteObjectStore; readonly compiler: SiteCompiler; readonly syncTimeoutMs?: number };
  readonly images?: ImageDependencies; readonly timeLeft?: () => number;
  readonly outreach?: { readonly tenants: readonly string[] };
}
export interface StoredImage { readonly bytes: Uint8Array; readonly contentType: string }
export interface Principal { readonly tenantId: string; readonly actorId: string }
type Parser<T> = {
  safeParse(v: unknown): { success: true; data: T }
    | { success: false; error: { issues: readonly { path: readonly PropertyKey[]; message: string }[] } };
};
export function parseInput<T>(schema: Parser<T>, value: unknown, what = "request"): T {
  const p = schema.safeParse(value);
  if (!p.success) throw validationError(`Invalid ${what}`, p.error.issues);
  return p.data;
}
const SHOWN_VARIANT_STATUSES: ReadonlySet<string> = new Set(["staged", "approved", "promoted"]);
async function storedImage(store: C.SiteObjectStore, key: string, sha256: string): Promise<StoredImage | null> {
  const obj = await store.get(key);
  if (!obj) return null;
  if (sha256Hex(obj.body) !== sha256) throw new Error("A stored image does not match its digest");
  const info = readImageInfo(obj.body);
  if (!info) throw new Error("A stored image is not readable");
  return { bytes: obj.body, contentType: info.contentType };
}
const dispatch = createDispatcher({
  ...booking.bookingHandlers, ...booking.bookingCancelHandlers, ...booking.bookingOutcomeHandlers,
  ...booking.bookingContactHandlers, ...booking.bookingSelfServiceHandlers, ...crm.crmHandlers, ...crm.stageHandlers,
  ...dealDetailsHandlers, ...intake.intakeHandlers, ...inboxHandlers, ...memberHandlers, ...approvals.approvalHandlers,
  ...src.sourceHandlers, ...suppressionHandlers, ...smsStatusHandlers, ...voiceHandlers, ...inboundEmailHandlers,
  ...topUpsMod.topUpHandlers, ...plansMod.planHandlers, ...cal.calendarHandlers, ...conn.connectionHandlers,
  ...automationHandlers, ...siteHandlers, ...agents.agentHandlers, ...templateHandlers, ...templatedKindHandlers,
  ...browserHandlers, ...businessHandlers, ...enrichmentHandlers, ...outreachHandlers, ...transcriptionHandlers,
  ...imageHandlers, ...documentIntakeHandlers, ...setup.setupHandlers,
});
const permMap = (entries: ReadonlyArray<readonly [C.Permission, readonly string[]]>) =>
  Object.fromEntries(entries.flatMap(([p, list]) => list.map((a) => [a, p] as const))) as Record<string, C.Permission>;
/** Actions omitted here cannot be invoked from a member session. */
export const ACTION_PERMISSIONS: Readonly<Record<string, C.Permission>> = Object.freeze({
  ...permMap([
    ["calendar", ["booking.create", "booking.cancel", "booking.outcome.set", "booking.contact.link", "booking.contact.unlink"]],
    ["customers", ["crm.contact.create-or-find", "crm.deal.create", "crm.deal.move-stage", "crm.deal.set-details",
      "crm.stage.create", "crm.stage.rename", "crm.stage.reorder", "crm.stage.archive", "crm.stage.restore",
      "contact.enrichment.block"]],
    ["inbox.drafts", ["inbox.reply.draft", "inbox.reply.discard", "inbox.reply.send"]],
    ["approve", ["inbox.reply.resume", "approval.approve", "approval.reject"]],
    ["intake", ["intake.item.link", "intake.item.reject"]],
    ["members", ["member.invite", "member.change-role", "member.remove"]],
    ["publish", ["site.create", "site.release.publish", "site.release.activate", "media.asset.upload",
      "media.variant.generate", "media.variant.approve", "media.variant.reject", "calendar.google.connect",
      "calendar.google.disconnect", "catalog.intake.upload", "catalog.intake.apply", "catalog.intake.discard"]],
    ["billing", ["wallet.topup.create", C.PLAN_CHECKOUT_CREATE_ACTION]],
    ["integrations", ["connection.connect", "connection.disconnect"]],
    ["business", ["business.profile.update", C.TEMPLATE_APPLY_ACTION,
      C.BOOKING_PAGE_SET_PUBLISHED_ACTION, C.BOOKING_PAGE_UPDATE_ACTION]],
    ["enrich", ["enrichment.request", "contact.enrichment.unblock", "contact.region.attest", "contact.profile.apply"]],
    ["outreach", [C.OUTREACH_CAMPAIGN_CREATE_ACTION, C.OUTREACH_PROSPECTS_IMPORT_ACTION,
      C.OUTREACH_CAMPAIGN_ACTIVATE_ACTION, C.OUTREACH_CAMPAIGN_PAUSE_ACTION, C.OUTREACH_PROSPECT_STOP_ACTION]],
  ]),
  ...agents.AGENT_MEMBER_PERMISSIONS, ...BROWSER_MEMBER_PERMISSIONS,
});
export const ALSO_REQUIRED_PERMISSIONS: Readonly<Record<string, C.Permission>> = Object.freeze({
  "booking.contact.link": "customers", "booking.contact.unlink": "customers",
});
export const PAYLOAD_PERMISSION_ACTIONS: readonly string[] = Object.freeze(["approval.request", "approval.revoke", "source.observe"]);
function payloadPermission(b: C.ActionBinding, policies: Readonly<Record<string, approvals.ApprovalPolicy>>) {
  if (b.actionType === "approval.revoke") return null;
  if (b.actionType === "approval.request") {
    const p = C.requestApprovalInputSchema.safeParse(b.payload);
    if (!p.success) throw new C.ValidationFailed(p.error.message);
    const pol = approvals.approvalPolicy(p.data.action.actionType, ACTION_PERMISSIONS, policies);
    if (!pol) throw new C.ValidationFailed("That action cannot be approved");
    return pol.request;
  }
  if (b.actionType === "source.observe") {
    const t = (b.payload as { subject?: { type?: unknown } } | null)?.subject?.type;
    if (typeof t !== "string" || !Object.hasOwn(src.SOURCE_SUBJECTS, t)) throw new C.ValidationFailed("Unknown source subject");
    return src.SOURCE_SUBJECTS[t as keyof typeof src.SOURCE_SUBJECTS].permission;
  }
  return undefined;
}
export type Authorize = NonNullable<DispatchContext["authorize"]>;
const requirePerms = async (
  tx: Transaction, tId: string, actorId: string, action: string, perm: C.Permission | null, alsoFor = action,
) => {
  await requireMember(tx, tId, actorId, perm, action.startsWith("member.") ? "exclusive" : "shared");
  const also = ALSO_REQUIRED_PERMISSIONS[alsoFor];
  if (also) await requireMember(tx, tId, actorId, also, "shared");
};
export const memberAuthorize = (
  tId: string, actorId: string, policies: Readonly<Record<string, approvals.ApprovalPolicy>> = approvals.APPROVAL_POLICIES,
): Authorize => async (tx, b) => {
  const dyn = payloadPermission(b, policies), perm = dyn === undefined ? ACTION_PERMISSIONS[b.actionType] : dyn;
  if (perm === undefined || (Object.hasOwn(policies, b.actionType) && policies[b.actionType]!.required))
    throw new C.TenantDenied();
  const proposed = b.actionType === "approval.request"
    ? (C.requestApprovalInputSchema.safeParse(b.payload).data?.action.actionType ?? b.actionType) : b.actionType;
  await requirePerms(tx, tId, actorId, b.actionType, perm, proposed);
};
export const approvedDispatch = (deps: EdgeDependencies, tenantId: string, actorId: string) =>
  async (approvalId: string): Promise<C.ActionResult> => {
    const row = mustFind(await deps.db.tenant(tenantId, async (tx) => {
      const a = await requireMember(tx, tenantId, actorId, null);
      const found = await approvals.loadApproval(tx, tenantId, approvalId);
      return found && (C.roleCan(a.role, "approve") || found.requested_by === actorId) ? found : null;
    }));
    const ctx: DispatchContext = {
      tenantId, actor: { id: actorId, tenantId }, db: deps.db, clock: deps.clock,
      config: deps.outreach ? { outreach: deps.outreach } : {}, generateId: deps.generateId,
      resolveApproval: async (tx, ref) => ref.tenantId === tenantId && ref.id === row.id
        ? approvals.resolveStoredApproval(tx, tenantId, row.id, () => new Date(readClock(deps.clock))) : null,
      authorize: async (tx, b) => {
        const perm = ACTION_PERMISSIONS[b.actionType];
        if (!perm) throw new C.TenantDenied();
        await requirePerms(tx, tenantId, actorId, b.actionType, perm);
      },
    };
    return dispatch(ctx, {
      actionType: row.action_type, target: { tenantId, type: row.target_type, id: row.target_id },
      payload: row.payload, approvalReference: { tenantId, id: row.id }, idempotencyKey: `approval:${row.id}`,
    });
  };
export const directDispatch = (
  deps: EdgeDependencies, tenantId: string, actorId: string, authorize: Authorize, config: DispatchConfig = {},
) => (cmd: C.ActionCommand): Promise<C.ActionResult> => {
  const { idempotencyKey: _key, ...fields } = cmd;
  const approved: C.ActionBinding = { ...fields, tenantId, actorId };
  return dispatch({
    tenantId, actor: { id: actorId, tenantId }, db: deps.db, clock: deps.clock, config, generateId: deps.generateId,
    resolveApproval: async (_tx, ref) => ref.tenantId === tenantId && ref.id === cmd.approvalReference.id ? approved : null,
    authorize,
  }, cmd);
};
export const memberDispatch = (deps: EdgeDependencies, principal: Principal) => {
  const { tenantId, actorId } = parsePrincipal(principal);
  return directDispatch(deps, tenantId, actorId, memberAuthorize(tenantId, actorId));
};
export function trimTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url.charCodeAt(end - 1) === 47) end -= 1;
  return url.slice(0, end);
}
export function bookingPageSnippets(publicBaseUrl: string, publicKey: string) {
  const base = trimTrailingSlashes(publicBaseUrl), url = `${base}/book/${publicKey}`;
  const style = "width:100%;min-height:640px;border:0";
  return {
    bookingUrl: url,
    embedScript: `<div data-zs-booking="${publicKey}"></div>\n<script src="${base}/embed.js" async></script>`,
    embedIframe: `<iframe src="${url}?embed=1" title="Book an appointment" style="${style}" loading="lazy"></iframe>`,
  };
}
export function createSession(deps: EdgeDependencies, principal: Principal) {
  const { tenantId, actorId } = parsePrincipal(principal), authz = memberAuthorize(tenantId, actorId);
  const run = directDispatch(deps, tenantId, actorId, authz), runApproved = approvedDispatch(deps, tenantId, actorId);
  const runWith = (cfg: DispatchConfig) => directDispatch(deps, tenantId, actorId, authz, cfg);
  const writeCtx = { dispatch: run }, nowDate = () => new Date(readClock(deps.clock));
  const idOf = (raw: unknown, what: string) => parseInput(C.uuidSchema, raw, what);
  const env = <T extends string>(k: unknown, t: T, id?: string) =>
    keyedEnvelope(tenantId, parseInput(C.idempotencyKeySchema, k, "Idempotency-Key"), t, id);
  const read = <T>(p: C.Permission | null, work: (tx: Transaction, a: MemberAccess) => Promise<T>, o?: TransactionOptions) =>
    deps.db.tenant(tenantId, async (tx) => {
      const a = await requireMember(tx, tenantId, actorId, p);
      // Repeatable-read snapshots precede lock waits; lock own row so mid-wait demotion fails with 40001.
      if (o?.isolation === "repeatable read")
        await tx.query("SELECT 1 FROM tenant_members WHERE tenant_id=$1 AND user_id=$2 FOR SHARE", [tenantId, actorId]);
      return work(tx, a);
    }, o);
  const readAt = <T>(p: C.Permission | null, work: (tx: Transaction, now: Date, a: MemberAccess) => Promise<T>) => {
    const now = nowDate();
    return read(p, (tx, a) => work(tx, now, a));
  };
  const readSnap = async <T>(p: C.Permission | null, work: (tx: Transaction) => Promise<T>): Promise<T> => {
    for (let i = 1; ; i += 1) {
      try { return await read(p, work, { isolation: "repeatable read" }); }
      catch (err) { if (i >= 3 || (err as { code?: unknown } | null)?.code !== "40001") throw err; }
    }
  };
  const exec = async <O>(cmd: C.ActionCommand, outS: Parser<O>, runner = run) => parseInput(outS, await runner(cmd), "result");
  const wrap = <O>(fn: (c: never, ctx: typeof writeCtx) => Promise<O>, a: string, rest: object, payload: object) =>
    fn({ actionType: a, ...rest, payload } as never, writeCtx);
  const wc = <R, O>(a: string, t: string, idK: string, reqS: Parser<R>, fn: (c: never, ctx: typeof writeCtx) => Promise<O>) =>
    async (body: unknown, key: unknown) => {
      const req = parseInput(reqS, body) as object;
      const { id, ...rest } = env(key, t);
      return wrap(fn, a, rest, { [idK]: id, ...req });
    };
  const wt = <R, O>(
    a: string, t: string, idK: string, what: string, reqS: Parser<R>, fn: (c: never, ctx: typeof writeCtx) => Promise<O>,
  ) => async (rawId: unknown, body: unknown, key: unknown) => {
    const id = idOf(rawId, what), req = parseInput(reqS, body) as object;
    const { id: _id, ...rest } = env(key, t, id);
    return wrap(fn, a, rest, { [idK]: id, ...req });
  };
  const cc = <R, O>(a: string, t: string, idK: string, reqS: Parser<R>, outS: Parser<O>, runner = () => run) =>
    async (body: unknown, key: unknown) => {
      const r = runner(), req = parseInput(reqS, body) as object, { id, ...rest } = env(key, t);
      return exec({ actionType: a, ...rest, payload: toJson({ [idK]: id, ...req }) }, outS, r);
    };
  const ct = <R, O>(
    a: string, t: string, idK: string, what: string, reqS: Parser<R> | null, outS: Parser<O>, map?: (id: string, r: R) => unknown,
  ) => async (rawId: unknown, x: unknown, y?: unknown) => {
    const id = idOf(rawId, what), req = reqS ? parseInput(reqS, x === undefined ? {} : x) : ({} as R);
    const { id: _id, ...rest } = env(reqS ? y : x, t, id);
    return exec({ actionType: a, ...rest, payload: toJson(map ? map(id, req) : { [idK]: id, ...(req as object) }) }, outS);
  };
  const ck = <R, O>(a: string, reqS: Parser<R>, outS: Parser<O>, isKind = false) =>
    async (p1: unknown, p2: unknown, p3?: unknown) => {
      const [body, key] = isKind ? [p2, p3] : [p1, p2];
      const kind = isKind ? { agentKind: parseInput(C.agentKindSchema, p1, "agent kind") } : {};
      const req = parseInput(reqS, body) as object;
      const { id: _id, ...rest } = env(key, a.startsWith("agent.") ? "agent_settings" : "business_profile", tenantId);
      return exec({ actionType: a, ...rest, payload: toJson({ ...req, ...kind }) }, outS);
    };
  const rQ = <Q, O>(p: C.Permission, s: Parser<Q>, fn: (tx: Transaction, q: Q) => Promise<O>) =>
    (q: unknown) => { const v = parseInput(s, q, "query"); return read(p, (tx) => fn(tx, v)); };
  const rId = <O>(p: C.Permission, what: string, fn: (tx: Transaction, id: string) => Promise<O>) =>
    (raw: unknown) => { const id = idOf(raw, what); return read(p, (tx) => fn(tx, id)); };
  const rItems = <O>(p: C.Permission, fn: (tx: Transaction) => Promise<O>, guard?: () => unknown) =>
    async () => (guard?.(), { items: await read(p, fn) });
  const runTracked = async (cmd: C.ActionCommand) => {
    const minted = new Set<string>();
    const gen = () => { const id = deps.generateId(); minted.add(id); return id; };
    const output = await directDispatch({ ...deps, generateId: gen }, tenantId, actorId, authz)(cmd);
    return { output, replayed: !minted.has(output.actionId) };
  };
  const appliedAnswer = (templateId: string, tz: string) =>
    read("business", async (tx): Promise<C.ApplyTemplateResponse | null> => {
      if (!C.isIndustryTemplateId(templateId)) throw new C.NotFound("No such template");
      if (!C.bookingTimeZoneSchema.safeParse(tz).success || !(await setup.zoneKnown(tx, tz)))
        throw new C.Refused(422, "invalid_time_zone", "Unknown time zone");
      const stored = await setup.loadSetup(tx, tenantId);
      if (!stored) return null;
      if (stored.setup.templateId !== templateId)
        throw new C.Conflict("Another template is already applied", { reason: "template_already_applied" });
      const result = await setup.storedApplyResult(tx, tenantId, stored.actionId);
      return parseInput(C.applyTemplateResponseSchema, { actionId: stored.actionId, result, replayed: true }, "result");
    });
  const stagedGrant = (token: unknown): cal.PendingGrant & { readonly grantId: string } => {
    const c = mustFind(deps.calendar);
    const g = cal.verifyPendingGrant(c.stateSecrets, typeof token === "string" ? token : undefined, nowDate());
    if (!g || g.tenantId !== tenantId.toLowerCase() || g.actorId !== actorId.toLowerCase())
      throw new C.NotFound("No Google Calendar connection waits for you");
    return { ...g, grantId: cal.pendingGrantId(token as string) };
  };
  const pageWrite = async <R, O>(
    pageId: unknown, body: unknown, key: unknown, reqS: Parser<R>, outS: Parser<O>,
    actionType: string, payloadOf: (id: string, r: R) => unknown,
  ) => {
    await read("business", async () => undefined); // Owner 403 precedes 404/400.
    const page = C.uuidSchema.safeParse(pageId);
    if (!page.success) throw new C.NotFound("No such booking page");
    if (body instanceof conn.UnreadBody) throw body.error;
    const req = parseInput(reqS, body), { id: _id, ...rest } = env(key, "booking_page", page.data);
    const { output, replayed } = await runTracked({ actionType, ...rest, payload: toJson(payloadOf(page.data, req)) });
    return parseInput(outS, { ...output, replayed }, "result");
  };
  const stripeCheckout = async <R, O>(
    enabled: unknown, reqS: Parser<R>, type: string, actionType: string, idK: string,
    body: unknown, key: unknown, start: (cmd: C.ActionCommand) => Promise<O>,
  ) => {
    if (!enabled) throw new C.NotFound();
    const req = parseInput(reqS, body) as object, { id, ...rest } = env(key, type);
    return start({ actionType, ...rest, payload: toJson({ [idK]: id, ...req }) });
  };
  const imgGuard = () => mustFind(deps.images);
  const readVar = (rawId: unknown) => {
    const id = idOf(rawId, "variant ID");
    return { id, row: read("publish", (tx) => findVariant(tx, tenantId, id)) };
  };
  const inboxRead = <O>(
    schema: Parser<O>, what: string, fn: (tx: Transaction, v: O, opts: InboxReadOptions) => Promise<unknown>,
  ) => (raw: unknown, opts: InboxReadOptions = {}) => {
    const v = parseInput(schema, raw, what);
    return read("inbox.drafts", (tx) => fn(tx, v, { includeEmail: opts.includeEmail === true }));
  };
  const { requireSites, publishSite, previewSite, ...siteRest } = createSiteMethods({
    deps, tenantId, read: (_s, work) => read("publish", work), dispatch: run,
    syncAuthorize: () => async (tx) => { await requireMember(tx, tenantId, actorId, "publish"); },
    envelope: (key, siteId) => { const { id: _id, ...rest } = env(key, "site", siteId); return rest; },
  });
  const replyMethods = createReplyMethods({ tenantId, actorId, clock: deps.clock, run, runApproved, read });
  const decide = (a: string) => ct(a, "approval", "approvalId", "approval ID", C.decideApprovalRequestSchema, C.approvalOutputSchema);

  return {
    principal: { tenantId, actorId } as Principal,
    createBooking: wc("booking.create", "booking", "bookingId", C.createBookingRequestSchema, booking.createBooking),
    cancelBooking: ct(C.CANCEL_BOOKING_ACTION, "booking", "bookingId", "booking ID",
      C.cancelBookingRequestSchema, C.cancelBookingOutputSchema,
      (id, r) => ({ bookingId: id, reason: r.reason ?? null, notifyCustomer: r.notifyCustomer ?? true })),
    setBookingOutcome: ct(C.SET_BOOKING_OUTCOME_ACTION, "booking", "bookingId", "booking ID",
      C.setBookingOutcomeRequestSchema, C.setBookingOutcomeOutputSchema),
    linkBookingContact: ct("booking.contact.link", "booking", "bookingId", "booking ID",
      C.linkBookingContactRequestSchema, C.bookingContactOutputSchema),
    unlinkBookingContact: ct("booking.contact.unlink", "booking", "bookingId", "booking ID",
      C.unlinkBookingContactRequestSchema, C.bookingContactOutputSchema),
    upsertContact: wc("crm.contact.create-or-find", "contact", "contactId", C.upsertContactRequestSchema, crm.createOrFindContact),
    createDeal: wc("crm.deal.create", "deal", "dealId", C.createDealRequestSchema, crm.createDeal),
    moveDealStage: wt("crm.deal.move-stage", "deal", "dealId", "deal ID", C.moveDealStageRequestSchema, crm.moveDealStage),
    createStage: async (pipelineId: unknown, body: unknown, key: unknown) => {
      const pId = idOf(pipelineId, "pipeline ID"), req = parseInput(C.createStageRequestSchema, body);
      const { id, ...rest } = env(key, "stage");
      return wrap(crm.createStage, "crm.stage.create", rest, { stageId: id, pipelineId: pId, ...req });
    },
    renameStage: wt("crm.stage.rename", "stage", "stageId", "stage ID", C.renameStageRequestSchema, crm.renameStage),
    reorderStages: wt("crm.stage.reorder", "pipeline", "pipelineId", "pipeline ID", C.reorderStagesRequestSchema, crm.reorderStages),
    archiveStage: wt("crm.stage.archive", "stage", "stageId", "stage ID", C.archiveStageRequestSchema, crm.archiveStage),
    restoreStage: async (stageId: unknown, key: unknown) => {
      const id = idOf(stageId, "stage ID"), { id: _id, ...rest } = env(key, "stage", id);
      return wrap(crm.restoreStage, "crm.stage.restore", rest, { stageId: id });
    },
    setDealDetails: wt("crm.deal.set-details", "deal", "dealId", "deal ID", C.setDealDetailsRequestSchema, setDealDetails),
    linkIntakeItem: wt("intake.item.link", "intake_item", "intakeItemId", "intake item ID",
      C.linkIntakeItemRequestSchema, intake.linkIntakeItem),
    rejectIntakeItem: wt("intake.item.reject", "intake_item", "intakeItemId", "intake item ID",
      C.rejectIntakeItemRequestSchema, intake.rejectIntakeItem),
    ...replyMethods,
    // IE-24/IE-33: email threads included only when caller asks.
    listThreads: inboxRead(C.listThreadsQuerySchema, "query",
      (tx, q, opts) => listThreads(tx, tenantId, q, opts)) as (q: unknown, opts?: InboxReadOptions) => ReturnType<typeof listThreads>,
    getThread: inboxRead(C.threadIdSchema, "thread ID",
      (tx, id, opts) => getThread(tx, tenantId, id, opts)) as (id: unknown, opts?: InboxReadOptions) => ReturnType<typeof getThread>,
    homeResults: (q: unknown) => {
      const p = parseInput(C.resultsQuerySchema, q, "query"), now = readClock(deps.clock);
      return read("reports", (tx) => homeResults(tx, tenantId, p, now));
    },
    getBooking: rId("calendar", "booking ID", (tx, id) => rBook.getBooking(tx, tenantId, id)),
    listBookings: rQ("calendar", C.listBookingsQuerySchema, (tx, q) => rBook.listBookings(tx, tenantId, q)),
    listContacts: rQ("customers", C.listContactsQuerySchema, (tx, q) => rCrm.listContacts(tx, tenantId, q)),
    getContact: rId("customers", "contact ID", (tx, id) => rCrm.getContact(tx, tenantId, id)),
    listDeals: rQ("customers", C.listDealsQuerySchema, (tx, q) => rCrm.listDeals(tx, tenantId, q)),
    listIntakeItems: rQ("intake", C.listIntakeItemsQuerySchema, (tx, q) => listIntakeItems(tx, tenantId, q)),
    listBookingPages: async (): Promise<C.BookingPageSummary[]> => {
      const keys = mustFind(deps.bookingKeys), pages = await read("publish", (tx) => listBookingPages(tx, tenantId));
      return pages.map((p) => {
        const pk = intake.signBookingKey(keys.secret, { tenantId, pageId: p.id });
        return { ...p, publicKey: pk, ...bookingPageSnippets(keys.publicBaseUrl, pk) };
      });
    },
    listPipelines: () => read("customers", (tx) => rCrm.listPipelines(tx, tenantId)),
    listResources: () => read("calendar", (tx) => rBook.listResources(tx, tenantId)),
    findSlots: (q: unknown) => {
      const p = parseInput(C.slotsQuerySchema, q, "query");
      return readAt("calendar", (tx, now) => rBook.findSlots(tx, tenantId, p, now));
    },
    listSites: rItems("publish", (tx) => listSites(tx, tenantId), requireSites),
    createSite: async (body: unknown, key: unknown) =>
      (requireSites(), wc("site.create", "site", "siteId", C.createSiteRequestSchema, createSite)(body, key)),
    ...siteRest, publishSite: (id: unknown, body: unknown, key: unknown) => publishSite(id, body, key),
    previewSite: (id: unknown, body: unknown) => previewSite(id, body),
    async uploadMediaAsset(bytes: Uint8Array, contentType: unknown, key: unknown) {
      const images = imgGuard(), type = parseInput(C.mediaContentTypeSchema, contentType, "content type");
      await read("publish", async () => undefined);
      if (bytes.byteLength < 1 || bytes.byteLength > C.MEDIA_LIMITS.fileBytes)
        throw new C.ValidationFailed("Image size is not allowed");
      const info = readImageInfo(bytes);
      if (!info || info.contentType !== type || !sizeAllowed(info.width, info.height)
        || (type === "image/png" && !pngIsComplete(bytes))) throw new C.ValidationFailed("Not a supported image");
      const sha256 = sha256Hex(bytes), objKey = C.mediaObjectKeys.asset(tenantId, sha256);
      if (!(await images.store.put(objKey, bytes, { contentType: type, onlyIf: { absent: true } }))) {
        const existing = await images.store.get(objKey);
        if (!existing || sha256Hex(existing.body) !== sha256) throw new Error("A stored image does not match its digest");
      }
      const { id, ...rest } = env(key, "media_asset");
      const payload = { assetId: id, sha256, contentType: type, byteLength: bytes.byteLength, width: info.width, height: info.height };
      return exec({ actionType: "media.asset.upload", ...rest, payload }, C.mediaAssetOutputSchema, runWith({ images }));
    },
    generateImageVariant: cc("media.variant.generate", "media_variant", "variantId",
      C.generateVariantRequestSchema, C.imageVariantOutputSchema, () => runWith({ images: imgGuard() })),
    listMediaAssets: rItems("publish", (tx) => listAssets(tx, tenantId), imgGuard),
    listImageVariants: rItems("publish", (tx) => listVariants(tx, tenantId), imgGuard),
    getImageVariant: async (vId: unknown) => (imgGuard(),
      rId("publish", "variant ID", async (tx, id) => variantRecord(mustFind(await findVariant(tx, tenantId, id))))(vId)),
    async readMediaAssetContent(assetId: unknown): Promise<StoredImage> {
      const images = imgGuard(), id = idOf(assetId, "asset ID");
      const row = mustFind(await read("publish", async (tx) => (await tx.query<AssetRow>(
        `SELECT ${assetColumns} FROM media_assets WHERE tenant_id=$1 AND id=$2`, [tenantId, id])).rows[0]));
      const obj = mustFind(await storedImage(images.store, C.mediaObjectKeys.asset(tenantId, row.sha256), row.sha256));
      return { bytes: obj.bytes, contentType: row.content_type };
    },
    async readImageVariantContent(variantId: unknown): Promise<StoredImage> {
      const images = imgGuard(), { id, row: pRow } = readVar(variantId), row = await pRow;
      if (!row?.sha256 || !SHOWN_VARIANT_STATUSES.has(row.status)) throw new C.NotFound();
      const image = await storedImage(images.store, C.mediaObjectKeys.staging(tenantId, id, row.sha256), row.sha256)
        ?? (row.status === "promoted"
          ? await storedImage(images.store, C.mediaObjectKeys.asset(tenantId, row.sha256), row.sha256) : null);
      return mustFind(image);
    },
    async requestImageVariantApproval(variantId: unknown, body: unknown, key: unknown) {
      imgGuard();
      const { id, row: pRow } = readVar(variantId), { sha256 } = parseInput(C.variantDecisionRequestSchema, body);
      const { id: approvalId, ...rest } = env(key, "approval"), row = mustFind(await pRow);
      if (row.status === "expired") throw new C.Conflict("The staged image expired", { reason: "variant_expired" });
      if (!SHOWN_VARIANT_STATUSES.has(row.status))
        throw new C.Conflict("The image is not ready to approve", { reason: "variant_not_staged", status: row.status });
      if (row.sha256 !== sha256) throw new C.Conflict("The image changed since it was shown", { reason: "variant_changed" });
      const req = C.requestApprovalRequestSchema.parse({
        action: { actionType: "media.variant.approve", target: { type: "media_variant", id }, payload: { variantId: id, sha256 } },
        summary: `Use the ${row.preset.replaceAll("_", " ")} image on the site`,
      });
      return exec({ actionType: "approval.request", ...rest, payload: { approvalId, ...req } }, C.approvalOutputSchema);
    },
    async rejectImageVariant(variantId: unknown, body: unknown, key: unknown) {
      imgGuard();
      const { id, row: pRow } = readVar(variantId), { sha256 } = parseInput(C.variantDecisionRequestSchema, body);
      const { id: _id, ...rest } = env(key, "media_variant", id);
      mustFind(await pRow);
      return exec({ actionType: "media.variant.reject", ...rest, payload: { variantId: id, sha256 } }, C.imageVariantOutputSchema);
    },
    getBusiness: () => read(null, (tx) => getBusinessProfile(tx, tenantId)),
    updateBusiness: ck("business.profile.update", C.updateBusinessProfileRequestSchema, C.businessProfileOutputSchema),
    getSetup: () => {
      const keys = deps.bookingKeys;
      const pageUrl = keys ? (id: string) =>
        bookingPageSnippets(keys.publicBaseUrl, intake.signBookingKey(keys.secret, { tenantId, pageId: id })).bookingUrl : undefined;
      return read(null, (tx) => setup.readSetup(tx, tenantId, pageUrl));
    },
    async applyTemplate(body: unknown): Promise<C.ApplyTemplateResponse> {
      await read("business", async () => undefined); // Owner 403 precedes input/404/422.
      const req = parseInput(C.applyTemplateRequestSchema, body), known = await appliedAnswer(req.templateId, req.timeZone);
      if (known) return known;
      const templateId = req.templateId as Parameters<typeof C.templateApplyKey>[0];
      const { id: _id, ...rest } = keyedEnvelope(tenantId, C.templateApplyKey(templateId), "tenant_setup", tenantId);
      try {
        const { output, replayed } = await runTracked({
          actionType: C.TEMPLATE_APPLY_ACTION, ...rest, payload: { templateId, timeZone: req.timeZone },
        });
        return parseInput(C.applyTemplateResponseSchema, { ...output, replayed }, "result");
      } catch (err) {
        const lost = err instanceof C.BindingMismatch || err instanceof C.IdempotencyConflict
          || (err instanceof C.Conflict && (err.details.constraint === "tenant_setups_pkey"
            || (err.details.reason === "plan_limit" && err.details.resource === "bookableResources")));
        if (!lost) throw err;
        return (await appliedAnswer(req.templateId, req.timeZone)) ?? Promise.reject(err);
      }
    },
    setBookingPagePublished: (pageId: unknown, body: unknown, key: unknown) => pageWrite(
      pageId, body, key, C.setBookingPagePublishedRequestSchema, C.setBookingPagePublishedResponseSchema,
      C.BOOKING_PAGE_SET_PUBLISHED_ACTION, (id, r) => ({ pageId: id, published: r.published })),
    updateBookingPage: (pageId: unknown, body: unknown, key: unknown) => pageWrite(
      pageId, body, key, C.updateBookingPageRequestSchema, C.updateBookingPageResponseSchema,
      C.BOOKING_PAGE_UPDATE_ACTION, (id, r) => ({ pageId: id, changes: r.changes })),
    me: (opts: { profile?: boolean } = {}): Promise<C.MeResponse> => read(null, async (tx, a) => ({
      tenantId, userId: actorId, memberId: a.memberId, role: a.role, permissions: [...C.ROLE_PERMISSIONS[a.role]],
      ...(opts.profile ? await memberProfile(tx, tenantId, a.memberId) : {}),
    })),
    listMembers: rItems("members", (tx) => listMembers(tx, tenantId)),
    inviteMember: cc("member.invite", "member", "memberId", C.inviteMemberRequestSchema, C.memberOutputSchema),
    changeMemberRole: ct("member.change-role", "member", "memberId", "member ID",
      C.changeMemberRoleRequestSchema, C.memberOutputSchema),
    removeMember: (mId: unknown, key: unknown) =>
      ct("member.remove", "member", "memberId", "member ID", null, C.removeMemberOutputSchema)(mId, key),
    getWallet: () => read("billing", (tx) => getWallet(tx, tenantId)),
    listTopUps: rItems("billing", (tx) => topUpsMod.listTopUps(tx, tenantId)),
    createTopUp: (body: unknown, key: unknown, signal?: AbortSignal) => stripeCheckout(
      deps.billing, C.createTopUpRequestSchema, "wallet_topup", C.WALLET_TOPUP_CREATE_ACTION, "topupId", body, key,
      (command) => {
        const { stripe } = deps.billing!, c = stripe.config;
        const checkout = { successUrl: c.successUrl, cancelUrl: c.cancelUrl, productName: c.productName };
        const topUp = { currency: c.currency, minAmount: c.minTopUp, maxAmount: c.maxTopUp, checkout };
        return topUpsMod.startTopUp({
          command, dispatch: runWith({ topUp }), stripe, tenantId, now: nowDate(), ...(signal ? { signal } : {}),
          read: (id) => read("billing", (tx) => topUpsMod.getTopUpForCheckout(tx, tenantId, id)),
          remember: (id, url) => read("billing", (tx) => topUpsMod.rememberCheckoutUrl(tx, tenantId, id, url)),
        });
      }),
    getBillingPlan: (opts: { readonly features?: boolean; readonly freeTier?: boolean } = {}) => {
      const plans = deps.billing?.plans;
      // PL-26: repeatable-read snapshot keeps plan, heartbeats, switches, and approvals consistent.
      return readSnap("billing", (tx) => plansMod.getBillingPlan(tx, tenantId, {
        now: nowDate(), trialDays: plans?.config.trialDays ?? 0, checkoutEnabled: plans !== undefined,
        shopifyAppHandle: deps.shopifyBilling?.appHandle ?? null, features: opts.features === true,
        freeTier: opts.freeTier === true, deploy: { voiceWebhook: deps.voiceWebhook === true },
      }));
    },
    startPlanCheckout: (body: unknown, key: unknown, signal?: AbortSignal) => stripeCheckout(
      deps.billing?.plans, C.startPlanCheckoutRequestSchema, "plan_checkout", C.PLAN_CHECKOUT_CREATE_ACTION, "checkoutId",
      body, key, (command) => {
        const stripe = deps.billing!.plans!, { prices, returnUrl, trialDays } = stripe.config;
        return plansMod.startPlanCheckout({
          command, dispatch: runWith({ plans: { prices, returnUrl, trialDays } }), stripe, tenantId, now: nowDate(),
          read: (id) => read("billing", (tx) => plansMod.getStoredCheckout(tx, tenantId, id)),
          remember: (id, url) => read("billing", (tx) => plansMod.rememberPlanCheckoutUrl(tx, tenantId, id, url)),
          ...(signal ? { signal } : {}),
        });
      }),
    openBillingPortal: async (signal?: AbortSignal) =>
      mustFind(deps.billing?.plans).createPortalSession(
        { customerId: await read("billing", (tx) => plansMod.portalCustomer(tx, tenantId)) }, signal ? { signal } : {}),
    listCalendarConnections: rItems("calendar", (tx) => cal.listCalendarConnections(tx, tenantId)),
    async startGoogleConnect(body: unknown, key: unknown) {
      const c = mustFind(deps.calendar), req = parseInput(C.connectGoogleCalendarRequestSchema, body);
      const { id: connectionId } = env(key, "calendar_connection"), now = readClock(deps.clock);
      await read("publish", async (tx) => {
        if (!(await cal.resourceInTenant(tx, tenantId, req.resourceId)))
          throw new C.TenantDenied("Booking resource is not owned by this tenant");
        const found = await cal.getCalendarConnection(tx, tenantId, connectionId);
        if (found && (found.resourceId !== req.resourceId || found.status !== "active"))
          throw new C.IdempotencyConflict("Idempotency key belongs to another calendar connection");
      });
      const secret = c.stateSecrets.current;
      const state = cal.signConnectState(secret, {
        tenantId, actorId, resourceId: req.resourceId, connectionId,
        browserBinding: req.browserBinding, expiresAt: now + cal.CONNECT_STATE_LIFETIME_MS,
      });
      const codeChallenge = cal.pkceChallenge(cal.pkceVerifier(secret, connectionId));
      const authorizeUrl = c.google.authorizeUrl({ state, codeChallenge });
      return parseInput(C.connectGoogleCalendarResponseSchema, { authorizeUrl }, "result");
    },
    async pendingGoogleConnect(token: unknown) {
      await read("publish", async () => undefined);
      const g = stagedGrant(token), expiresAt = new Date(g.expiresAt).toISOString();
      return parseInput(C.pendingGoogleConnectSchema,
        { grantId: g.grantId, resourceId: g.resourceId, accountEmail: g.accountEmail, expiresAt }, "result");
    },
    async confirmGoogleConnect(token: unknown, body: unknown) {
      await read("publish", async () => undefined);
      const req = parseInput(C.confirmGoogleConnectRequestSchema, body), g = stagedGrant(token);
      if (req.grantId !== g.grantId)
        throw new C.Conflict("Another Google account is waiting to be confirmed; check it again", { reason: "grant_changed" });
      const { connectionId, resourceId } = g;
      const settled = async () => {
        const found = await read("publish", (tx) => cal.getCalendarConnection(tx, tenantId, connectionId));
        if (found?.status === "active" && found.resourceId === resourceId) return found;
        throw new C.Conflict("Calendar connection changed since Google answered", { reason: "conflict" });
      };
      if (await read("publish", (tx) => cal.getCalendarConnection(tx, tenantId, connectionId))) return settled();
      const gKey = cal.googleConnectIdempotencyKey(connectionId);
      const { id: _id, ...rest } = keyedEnvelope(tenantId, gKey, "calendar_connection", connectionId);
      const payload = {
        connectionId, resourceId, accountEmail: g.accountEmail, scope: g.scope, refreshTokenSealed: g.refreshTokenSealed,
      };
      try { await run({ actionType: C.CALENDAR_GOOGLE_CONNECT_ACTION, ...rest, payload }); }
      catch (err) { if (!(err instanceof C.IdempotencyConflict) && !(err instanceof C.BindingMismatch)) throw err; }
      return settled();
    },
    async disconnectCalendar(connectionId: unknown, key: unknown) {
      const id = idOf(connectionId, "connection ID"), { id: _id, ...rest } = env(key, "calendar_connection", id);
      const out = await run({ actionType: C.CALENDAR_GOOGLE_DISCONNECT_ACTION, ...rest, payload: { connectionId: id } });
      return { actionId: out.actionId, result: parseInput(C.calendarConnectionSchema, out.result, "result") };
    },
    requestApproval: cc("approval.request", "approval", "approvalId", C.requestApprovalRequestSchema, C.approvalOutputSchema),
    async approveApproval(approvalId: unknown, body: unknown, key: unknown) {
      const id = idOf(approvalId, "approval ID"), req = parseInput(C.decideApprovalRequestSchema, body);
      const { id: _id, ...rest } = env(key, "approval", id);
      // A-6/P0-2: if already approved by caller and not yet executed, retry execution without re-approving.
      const decided = await read("approve", async (tx) => {
        const row = await approvals.loadApproval(tx, tenantId, id);
        if (!row || row.status !== "approved" || row.decided_by !== actorId || row.executed_action_id !== null) return null;
        return (await tx.query<{ id: string; result: C.JsonValue }>(
          `SELECT id, result FROM actions WHERE tenant_id=$1 AND action_type='approval.approve'
            AND target->>'type'='approval' AND target->>'id'=$2 AND actor_id=$3 ORDER BY created_at LIMIT 1`,
          [tenantId, id, actorId])).rows[0] ?? null;
      });
      const out = decided ? { actionId: decided.id, result: decided.result }
        : await run({ actionType: "approval.approve", ...rest, payload: toJson({ approvalId: id, ...req }) });
      return { approval: parseInput(C.approvalOutputSchema, out, "result"), execution: await runApproved(id) };
    },
    rejectApproval: decide("approval.reject"), revokeApproval: decide("approval.revoke"),
    listActions: (q: unknown) =>
      read("reports", (tx) => listActionLog(tx, tenantId, parseInput(C.listActionsQuerySchema, q, "query"), deps.clock.now())),
    getAction: (actionId: unknown) => read("reports", async (tx) => {
      const id = C.uuidSchema.safeParse(actionId);
      return mustFind(id.success ? await getActionReceipt(tx, tenantId, id.data, deps.clock.now()) : null, "No such action");
    }),
    listApprovals: (query: unknown) => {
      const q = parseInput(C.listApprovalsQuerySchema, query, "query");
      return readAt(null, (tx, now, a) =>
        approvals.listApprovals(tx, tenantId, q, now, C.roleCan(a.role, "approve") ? null : actorId));
    },
    getApproval: (approvalId: unknown) => {
      const id = idOf(approvalId, "approval ID");
      return readAt(null, async (tx, now, a) => {
        const row = await approvals.loadApproval(tx, tenantId, id);
        if (!row || !(C.roleCan(a.role, "approve") || row.requested_by === actorId)) throw new C.NotFound();
        return approvals.approvalRecord(row, now);
      });
    },
    getFollowUpStatus: () => readAt("inbox.drafts", (tx, now) => agents.followUpStatus(tx, tenantId, now)),
    updateFollowUpSettings: ck("agent.settings.update", C.updateFollowUpSettingsRequestSchema, C.followUpStatusOutputSchema),
    killFollowUp: ck("agent.kill", C.killFollowUpRequestSchema, C.followUpStatusOutputSchema),
    resumeFollowUp: ck("agent.resume", C.resumeFollowUpRequestSchema, C.followUpStatusOutputSchema),
    getAgentKindStatus: (kind: unknown) => {
      const k = parseInput(C.agentKindSchema, kind, "agent kind");
      return readAt("inbox.drafts", (tx, now) => agents.agentKindStatus(tx, tenantId, k, now));
    },
    updateAgentKindSettings: ck("agent.kind.settings.update",
      C.updateAgentKindSettingsRequestSchema, C.agentKindStatusOutputSchema, true),
    killAgentKind: ck("agent.kind.kill", C.killAgentKindRequestSchema, C.agentKindStatusOutputSchema, true),
    resumeAgentKind: ck("agent.kind.resume", C.resumeAgentKindRequestSchema, C.agentKindStatusOutputSchema, true),
    listFollowUpRuns: rQ("inbox.drafts", C.listFollowUpRunsQuerySchema, (tx, q) => agents.listRuns(tx, tenantId, q)),
    getFollowUpRun: rId("inbox.drafts", "run ID", async (tx, id) => mustFind(await agents.getRun(tx, tenantId, id))),
    async observeSource(body: unknown, key: unknown) {
      const req = parseInput(C.observeSourceRequestSchema, body);
      const id = derivedId(tenantId, req.subject.type, req.subject.id, req.source, "source-record");
      const { id: _id, ...rest } = env(key, "source_record", id);
      const cmd = { actionType: "source.observe", ...rest, payload: toJson({ sourceRecordId: id, ...req }) };
      return exec(cmd, C.observeSourceOutputSchema);
    },
    listSources: (query: unknown) => {
      const q = parseInput(C.listSourcesQuerySchema, query, "query"), subject = { type: q.subjectType, id: q.subjectId };
      return readAt(src.SOURCE_SUBJECTS[subject.type].permission, async (tx, now) => {
        if (!(await src.subjectExists(tx, tenantId, subject))) throw new C.NotFound();
        return { items: await src.listSourceRecords(tx, tenantId, subject, now) };
      });
    },
  };
}
export type Session = ReturnType<typeof createSession>;
