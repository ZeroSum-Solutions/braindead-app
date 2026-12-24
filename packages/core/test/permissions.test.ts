// M2a owner/staff permission matrix enforced in core under zs_runtime.
import { createECDH, createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ORDER_REPLY_DRAFT_ACTION, ROLE_PERMISSIONS, TASK_ACTIONS, TenantDenied, roleCan, type Permission } from "@zs/contracts";
import { ACTION_PERMISSIONS, PAYLOAD_PERMISSION_ACTIONS, type Session } from "../src/edge/session.js";
import { PUBLIC_REQUEST_ACTION } from "../src/intake/public-request.js";
import { templateHandlers } from "../src/templates/handlers.js";
import { templatedKindHandlers } from "../src/templates/send.js";
import { createPublicSession } from "../src/edge/public-session.js";
import {
  AGENT_ACTIONS, agentActorId, agentHandlers, agentStopHandlers, agentTaskHandlers, alertHandlers, approvalHandlers, bookingCancelHandlers, bookingContactHandlers, bookingHandlers,
  bookingOutcomeHandlers, bookingSelfServiceHandlers, briefingHandlers, browserHandlers, businessHandlers, calendarHandlers, clearPlanGrant, connectionHandlers,
  createFakeImageWorkflowPort, createImageWorker, createMemorySiteStore, crmHandlers, dealDetailsHandlers, documentIntakeHandlers,
  enrichmentHandlers, exportHandlers, generateSealKeyPair, imageHandlers, inboxHandlers, intakeHandlers, memberHandlers, outreachHandlers,
  parseImageConfig, parseSealPublicKey, pendingGrantId, plainSiteCompiler, planHandlers, sealRefreshToken, setupHandlers,
  signPendingGrant, siteHandlers, sourceHandlers, stageHandlers, stripeConfigSchema, testerCodeHandlers, testerCodeHash, topUpHandlers,
  type ConnectorPort, type GoogleClient, type ShopifyPort, type StripeClient,
} from "../src/index.js";
import { stubPlans } from "./billing/plan-helpers.js";
import { createTestEnv, dispatchDirect, MONDAY_WEEKLY, mkCmd, rgbaPng, type TestEnv } from "./kit.js";

const NOW = "2026-10-19T08:00:00.000Z";
const bookingKeys = { secret: ["test", "booking", "k".repeat(32)].join("-"), publicBaseUrl: "http://book.test" };
const BY_PERM: Record<string, string[]> = {
  calendar: ["booking.create", "booking.cancel", "booking.outcome.set", "booking.contact.link", "booking.contact.unlink"],
  customers: ["crm.contact.create-or-find", "crm.deal.create", "crm.deal.move-stage", "crm.deal.set-details",
    "crm.stage.create", "crm.stage.rename", "crm.stage.reorder", "crm.stage.archive", "crm.stage.restore", "contact.enrichment.block"],
  "inbox.drafts": ["inbox.reply.draft", "inbox.reply.discard", "inbox.reply.send", ORDER_REPLY_DRAFT_ACTION, "agent.kill", "agent.kind.kill", "browser.kill",
    "agent.tenant.stop", "agent.send.discard", "home.briefing.open"],
  approve: ["inbox.reply.resume", "inbox.reply.rebind", "approval.approve", "approval.reject", "agent.send.release",
    "alert.device.add", "alert.device.remove"],
  intake: ["intake.item.link", "intake.item.reject"],
  members: ["member.invite", "member.change-role", "member.remove"],
  publish: ["media.asset.upload", "media.variant.generate", "media.variant.approve", "media.variant.reject", "site.create",
    "site.release.publish", "site.release.activate", "calendar.google.connect", "calendar.google.disconnect",
    "catalog.intake.apply", "catalog.intake.discard", "catalog.intake.upload"],
  billing: ["wallet.topup.create", "plan.checkout.create", "plan.tester_code.redeem"],
  integrations: ["connection.connect", "connection.disconnect"],
  agents: ["agent.settings.update", "agent.tenant.resume", "agent.resume", "agent.kind.settings.update", "agent.kind.resume", "template.revision.create",
    "template.standing.grant", "browser.resume", "browser.run.request", "browser.settings.update", "browser.target.save"],
  business: ["business.profile.update", "tenant.template.apply", "booking.page.set_published", "booking.page.update"],
  enrich: ["enrichment.request", "contact.enrichment.unblock", "contact.region.attest", "contact.profile.apply"],
  outreach: ["outreach.campaign.create", "outreach.prospects.import", "outreach.campaign.activate",
    "outreach.campaign.pause", "outreach.prospect.stop"],
  export: ["tenant.export"],
};
const EXPECTED = Object.fromEntries(Object.entries(BY_PERM).flatMap(([p, list]) => list.map((a) => [a, p as Permission])));
const stripe: StripeClient = {
  config: stripeConfigSchema.parse({ secretKey: ["sk", "test", "x".repeat(24)].join("_"),
    successUrl: "https://app.test/paid", cancelUrl: "https://app.test/cancel" }),
  createCheckoutSession: async (r) => ({ id: `cs_test_${r.topupId.replaceAll("-", "")}`, url: "https://checkout.stripe.test/pay" }),
};
const nope = async (): Promise<never> => { throw new Error("not used"); };
const google: GoogleClient = { authorizeUrl: ({ state, codeChallenge }) =>
  `https://accounts.google.test/auth?state=${state}&code_challenge=${codeChallenge}`,
exchangeCode: nope, refreshAccessToken: nope, revoke: nope, listEvents: nope, insertEvent: nope, watch: nope, stopChannel: nope };
const tokenKey = parseSealPublicKey(generateSealKeyPair().publicKey);
const cal = { google, stateSecrets: { current: ["test", "oauth", "s".repeat(32)].join("-") }, tokenPublicKey: tokenKey };
const sites = { store: createMemorySiteStore(), compiler: plainSiteCompiler };
const images = { store: createMemorySiteStore(), config: parseImageConfig({ environment: "test", adapter: "fake" }) };
const spec = { kind: "plain", title: "Halden & Rowe" };

let env: TestEnv, hour = 9, shade = 1, pubSlot = 0, custSlot = 0, startSlot = 0, custRes: string | undefined;
let t: { tenantId: string; resourceId: string; pipelineId: string; stages: [string, string]; ownerId: string;
  dealId: string; contactId: string; pageId: string; publicResourceId: string; siteId: string; releaseId: string };
/** Every lookup answers `not_matched`: the matrix is about who may ask. */
const connections = { orderReplies: true, connector: {} as ConnectorPort, stateSecrets: { current: "s".repeat(32) }, limiter: { take: async () => ({ ok: true as const }) },
  shopify: { orderLookup: async () => ({ outcome: "not_matched" as const }) } as unknown as ShopifyPort };
const push = createECDH("prime256v1").generateKeys().toString("base64url");
const testerCodes = { limiter: { take: async () => ({ ok: true as const }) } };
const extra = () => ({ alerts: { publicKey: push }, connections, bookingKeys, billing: { stripe, plans: stubPlans() }, calendar: cal, sites, images, testerCodes });
const sFor = (actor: string, tid = t.tenantId): Session => env.session(tid, actor, extra());
const ownerS = () => sFor(t.ownerId);
const png = () => rgbaPng(shade++ % 250 + 1, 2);
const slotIso = (n: number) => `2026-10-${20 + Math.floor(n / 8)}T${String(9 + (n % 8)).padStart(2, "0")}:00:00.000Z`;
const intake = async () => (await createPublicSession(env.deps(extra()), { tenantId: t.tenantId, pageId: t.pageId }).request({
  resourceId: t.publicResourceId, startsAt: slotIso(pubSlot++), name: "Ada", email: "ada@example.com",
  consent: { email: false, sms: false }, disclosureVersion: "v1", channel: "widget", website: "" }, randomUUID())).requestId;
const freshRes = () => env.seedResource(t.tenantId, { weekly: "[]", step: 30, horizon: 20_160 });
const ownerBook = async () => (await ownerS().createBooking({
  resourceId: (custRes ??= await env.seedResource(t.tenantId, { horizon: 20_160 })),
  startsAt: slotIso(custSlot++) }, randomUUID())).result.id;
const startedBook = async () => {
  const id = randomUUID(), at = new Date(Date.parse("2026-09-01T09:00:00.000Z") + startSlot++ * 3_600_000);
  await env.service((tx) => tx.query("INSERT INTO bookings (tenant_id,id,resource_id,starts_at,ends_at,occupied_starts_at,occupied_ends_at,"
    + "buffer_before_minutes,buffer_after_minutes,status,created_at) VALUES ($1,$2,$3,$4,$5,$4,$5,0,0,'confirmed',$4)",
  [t.tenantId, id, t.resourceId, at, new Date(at.getTime() + 3_600_000)]));
  return id;
};
const ownDraft = async () => (await ownerS().draftReply({ contactId: t.contactId, body: "Thanks." }, randomUUID())).result.id;
const ownStage = async () =>
  (await ownerS().createStage(t.pipelineId, { name: `O ${randomUUID()}` }, randomUUID())).result.stages.at(-1)!.id;
const newUp = async () => (await ownerS().uploadMediaAsset(png(), "image/png", randomUUID())).result.id;
const stagedVar = async () => {
  const q = await ownerS().generateImageVariant({ sourceAssetId: await newUp(), preset: "upscale_2k", params: {} }, randomUUID());
  await env.credit(t.tenantId, 100_000);
  const w = createImageWorker({ service: env.service, db: env.database.db, store: images.store, port: createFakeImageWorkflowPort(),
    config: images.config, clock: env.clock, generateId: randomUUID });
  let v = await ownerS().getImageVariant(q.result.id);
  for (let i = 0; i < 10 && v.status === "queued"; i += 1) { await w.runOnce(); v = await ownerS().getImageVariant(q.result.id); }
  return { id: v.id, sha256: v.sha256! };
};
const grant = (actorId: string, resourceId: string) => {
  const cid = randomUUID();
  return signPendingGrant(cal.stateSecrets.current, { tenantId: t.tenantId, actorId, resourceId, connectionId: cid,
    accountEmail: "owner@calendar.test", scope: "https://www.googleapis.com/auth/calendar",
    refreshTokenSealed: sealRefreshToken(tokenKey, { tenantId: t.tenantId, connectionId: cid }, "1//r"),
    expiresAt: Date.parse(NOW) + 60_000 })!;
};
const calConn = async () => {
  const id = randomUUID(), r = await freshRes();
  await env.service((tx) => tx.query("INSERT INTO calendar_connections (tenant_id,id,resource_id,status,refresh_token_sealed,"
    + "created_by,next_sync_at,created_at,updated_at) VALUES ($1,$2,$3,'active',$4,$5,$6,$6,$6)",
  [t.tenantId, id, r, sealRefreshToken(tokenKey, { tenantId: t.tenantId, connectionId: id }, "1//r"), t.ownerId, NOW]));
  return id;
};
/** A message an agent asked for, held by a stop; the agents run again. */
const heldSend = async () => {
  const id = randomUUID();
  await env.service((tx) => tx.query(`WITH a AS (INSERT INTO actions (tenant_id,id,actor_id,action_type,target,payload,idempotency_key,result,created_at)
      VALUES ($1,$2::uuid,$3,'agent.review.send',jsonb_build_object('type','agent_run','id',$2::uuid),'{}',$2::uuid::text,'{}',$4) RETURNING id)
    INSERT INTO outbox (tenant_id,id,action_id,event_type,payload,created_at) SELECT $1,$2::uuid,id,'message.send_requested',$5,$4 FROM a`,
  [t.tenantId, id, agentActorId(t.tenantId), NOW, { messageId: id, contactId: t.contactId, channel: "email", subject: "Hi" }]));
  const { revision } = (await ownerS().stopAgents({}, randomUUID())).result;
  await ownerS().resumeAgents({ expectedRevision: revision }, randomUUID());
  return [id, { heldAt: (await ownerS().getAgentStop()).held.find((h) => h.messageId === id)!.heldAt }] as const;
};
const prop = (next = false) => {
  const bookingId = randomUUID();
  const startsAt = next ? `2026-10-19T${String(hour++).padStart(2, "0")}:00:00.000Z` : "2026-10-19T09:00:00.000Z";
  return { actionType: "booking.create", target: { type: "booking", id: bookingId },
    payload: { bookingId, resourceId: t.resourceId, startsAt } };
};
const ownProp = async (next = false) => (await ownerS().requestApproval({ action: prop(next), summary: "Book" }, randomUUID())).result.id;

function operations(s: Session, actorId: string = randomUUID()) {
  const k = () => randomUUID(), o = ownerS;
  const cur = async () => (await o().listDeals({ limit: 100 })).items.find((d) => d.id === t.dealId)!;
  const groups: [Permission | null, Record<string, () => Promise<unknown>>][] = [
    [null, { me: () => s.me(), listApprovals: () => s.listApprovals({}), countApprovals: () => s.countApprovals(),
      getBusiness: () => s.getBusiness(), getSetup: () => s.getSetup() }],
    ["calendar", {
      createBooking: () => s.createBooking({ resourceId: t.resourceId,
        startsAt: `2026-10-19T${String(hour++).padStart(2, "0")}:00:00.000Z` }, k()),
      linkBookingContact: async () => s.linkBookingContact(await ownerBook(), { contactId: t.contactId, expectedRevision: 0 }, k()),
      unlinkBookingContact: async () => { const id = await ownerBook();
        await o().linkBookingContact(id, { contactId: t.contactId, expectedRevision: 0 }, k());
        return s.unlinkBookingContact(id, { expectedRevision: 1 }, k()); },
      getBooking: async () => s.getBooking(await ownerBook()), listBookings: () => s.listBookings({}),
      cancelBooking: async () => s.cancelBooking(await ownerBook(), {}, k()),
      setBookingOutcome: async () => s.setBookingOutcome(await startedBook(), { outcome: "completed" }, k()),
      listResources: () => s.listResources(), listCalendarConnections: () => s.listCalendarConnections(),
      findSlots: () => s.findSlots({ resourceId: t.resourceId, from: "2026-10-19T08:00:00.000Z", to: "2026-10-20T08:00:00.000Z" }),
      requestApproval: () => s.requestApproval({ action: prop(), summary: "Book" }, k()),
      getApproval: async () => s.getApproval((await s.requestApproval({ action: prop(), summary: "Mine" }, k())).result.id),
    }],
    ["customers", {
      upsertContact: () => s.upsertContact({ displayName: "Bo", email: `${k()}@example.com` }, k()),
      createDeal: async () => s.createDeal({ contactId: (await o().upsertContact({ email: `${k()}@example.com` }, k()))
        .result.contact.id, pipelineId: t.pipelineId, stageId: t.stages[0], title: "Band" }, k()),
      setDealDetails: async () => s.setDealDetails(t.dealId, { expectedRevision: (await cur()).revision,
        value: { amountMinor: 1_000, currency: "USD" }, leadSource: "referral" }, k()),
      moveDealStage: async () => { const c = await cur();
        return s.moveDealStage(t.dealId, { pipelineId: t.pipelineId,
          stageId: c.stageId === t.stages[0] ? t.stages[1] : t.stages[0], expectedRevision: c.revision }, k()); },
      createStage: () => s.createStage(t.pipelineId, { name: `S ${k()}` }, k()),
      renameStage: async () => s.renameStage(await ownStage(), { name: `R ${k()}` }, k()),
      reorderStages: async () => s.reorderStages(t.pipelineId,
        { stageIds: (await o().listPipelines()).find((p) => p.id === t.pipelineId)!.stages.map((st) => st.id) }, k()),
      archiveStage: async () => s.archiveStage(await ownStage(), { moveDealsTo: null }, k()),
      restoreStage: async () => { const id = await ownStage(); await o().archiveStage(id, { moveDealsTo: null }, k());
        return s.restoreStage(id, k()); },
      listContacts: () => s.listContacts({}), getContact: () => s.getContact(t.contactId),
      listDeals: () => s.listDeals({}), listPipelines: () => s.listPipelines(),
      observeSource: () => s.observeSource({ subject: { type: "contact", id: t.contactId }, source: "owner" }, k()),
      listSources: () => s.listSources({ subjectType: "contact", subjectId: t.contactId }),
    }],
    ["inbox.drafts", {
      draftReply: () => s.draftReply({ contactId: t.contactId, body: "Hi" }, k()),
      draftOrderReply: () => s.draftOrderReply({ contactId: t.contactId, orderNumber: "1001" }, k()),
      discardReply: async () => s.discardReply(await ownDraft(), {}, k()),
      listThreads: () => s.listThreads({}),
      homeBriefing: () => s.homeBriefing({}), openBriefing: () => s.openBriefing({ asOf: NOW }, k()),
      getThread: async () => { await ownDraft(); return s.getThread(`c_${t.contactId}`); },
      getFollowUpStatus: () => s.getFollowUpStatus(), killFollowUp: () => s.killFollowUp({ note: "Stop" }, k()),
      getAgentKindStatus: () => s.getAgentKindStatus("review_request"),
      killAgentKind: () => s.killAgentKind("review_request", { note: "Stop" }, k()),
      getAgentStop: () => s.getAgentStop(), stopAgents: () => s.stopAgents({ note: "Stop" }, k()),
      discardHeldSend: async () => s.discardHeldSend(...await heldSend(), k()),
      listFollowUpRuns: () => s.listFollowUpRuns({}),
      getFollowUpRun: async () => { const id = k();
        await env.service((tx) => tx.query("INSERT INTO agent_runs (tenant_id,id,started_at,finished_at,status,max_decisions) "
          + "VALUES ($1,$2,$3,$3,'completed',3)", [t.tenantId, id, NOW]));
        return s.getFollowUpRun(id); },
    }],
    ["approve", {
      approveReply: async () => s.approveReply(await ownDraft(), {}, k()),
      releaseHeldSend: async () => s.releaseHeldSend(...await heldSend(), k()),
      approveApproval: async () => s.approveApproval(await ownProp(true), {}, k()),
      rejectApproval: async () => s.rejectApproval(await ownProp(), {}, k()),
      revokeApproval: async () => s.revokeApproval(await ownProp(), {}, k()),
      getAlerts: () => s.getAlerts(), removeAlertDevice: () => s.removeAlertDevice(k(), k()),
      addAlertDevice: () => s.addAlertDevice({ endpoint: `https://web.push.apple.com/${k()}`, keys: { p256dh: push, auth: "a".repeat(22) } }, k()),
    }],
    ["intake", { listIntakeItems: () => s.listIntakeItems({}),
      linkIntakeItem: async () => s.linkIntakeItem(await intake(), { contactId: t.contactId }, k()),
      rejectIntakeItem: async () => s.rejectIntakeItem(await intake(), {}, k()) }],
    ["members", { listMembers: () => s.listMembers(),
      inviteMember: () => s.inviteMember({ email: `${k()}@example.com`, role: "staff" }, k()),
      changeMemberRole: async () => s.changeMemberRole((await env.addMember(t.tenantId, "staff")).memberId, { role: "owner" }, k()),
      removeMember: async () => s.removeMember((await env.addMember(t.tenantId, "staff")).memberId, k()) }],
    ["reports", { homeResults: () => s.homeResults({ zone: "America/New_York" }), listActions: () => s.listActions({}),
      getAction: async () => s.getAction((await o().listActions({ limit: 1 })).items[0]!.id) }],
    ["billing", { getWallet: () => s.getWallet(), listTopUps: () => s.listTopUps(),
      createTopUp: () => s.createTopUp({ amount: 1_000 }, k()),
      getBillingPlan: () => s.getBillingPlan(), startPlanCheckout: () => s.startPlanCheckout({ plan: "solo", interval: "month" }, k()),
      openBillingPortal: async () => {
        await env.service((tx) => tx.query("INSERT INTO tenant_plans (tenant_id,stripe_customer_id,created_at,updated_at) "
          + "VALUES ($1,$2,now(),now()) ON CONFLICT (tenant_id) DO NOTHING", [t.tenantId, `cus_test_${t.tenantId.replaceAll("-", "")}`]));
        return s.openBillingPortal(); },
      // Free only for the call: the other operations run on a tenant without limits.
      redeemTesterCode: async () => {
        const code = k().replace(/[^2-9a-f]/g, "").slice(0, 16).toUpperCase(), q = (sql: string, p: unknown[]) => env.service((tx) => tx.query(sql, p));
        await q("UPDATE plan_checkouts SET status='expired' WHERE tenant_id=$1", [t.tenantId]);
        await q("UPDATE tenant_plans SET free_tier=true WHERE tenant_id=$1", [t.tenantId]);
        await q("INSERT INTO tester_codes (id,code_hash,bound_email,batch,expires_at,approved_by,created_by,created_at) VALUES ($1,$2,"
          + "(SELECT email FROM tenant_members WHERE tenant_id=$3 AND user_id=$4),'matrix',$5::timestamptz+interval '1 day','x','x',$5)",
        [k(), testerCodeHash(code), t.tenantId, actorId, NOW]);
        try { return await s.redeemTesterCode({ code }, k()); }
        finally {
          await env.service((tx) => clearPlanGrant(tx, { tenantId: t.tenantId, now: new Date(NOW) }));
          await q("UPDATE tenant_plans SET free_tier=false WHERE tenant_id=$1", [t.tenantId]);
        }
      } }],
    ["publish", {
      uploadMediaAsset: () => s.uploadMediaAsset(png(), "image/png", k()),
      generateImageVariant: async () =>
        s.generateImageVariant({ sourceAssetId: await newUp(), preset: "background_remove", params: {} }, k()),
      listMediaAssets: () => s.listMediaAssets(), listImageVariants: () => s.listImageVariants(),
      getImageVariant: async () => s.getImageVariant(
        (await o().generateImageVariant({ sourceAssetId: await newUp(), preset: "background_remove", params: {} }, k())).result.id),
      readMediaAssetContent: async () => s.readMediaAssetContent(await newUp()),
      readImageVariantContent: async () => s.readImageVariantContent((await stagedVar()).id),
      requestImageVariantApproval: async () => { const v = await stagedVar();
        return s.requestImageVariantApproval(v.id, { sha256: v.sha256 }, k()); },
      rejectImageVariant: async () => { const v = await stagedVar(); return s.rejectImageVariant(v.id, { sha256: v.sha256 }, k()); },
      listBookingPages: () => s.listBookingPages(), listSites: () => s.listSites(), getSite: () => s.getSite(t.siteId),
      listSiteReleases: () => s.listSiteReleases(t.siteId), getSiteRelease: () => s.getSiteRelease(t.siteId, t.releaseId),
      createSite: () => s.createSite({ name: "Another" }, k()),
      publishSite: () => s.publishSite(t.siteId, { spec: { ...spec, tagline: k() } }, k()),
      activateSiteRelease: async () => s.activateSiteRelease(t.siteId, t.releaseId,
        { expectedCurrentReleaseId: (await o().getSite(t.siteId)).currentReleaseId }, k()),
      previewSite: () => s.previewSite(t.siteId, { spec }), syncSite: () => s.syncSite(t.siteId),
      putSiteBlob: () => { const pic = new Uint8Array(32);
        pic.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 8, 0, 0, 0, 8]);
        return s.putSiteBlob(t.siteId, createHash("sha256").update(pic).digest("hex"), pic); },
      startGoogleConnect: () => s.startGoogleConnect({ resourceId: t.resourceId, browserBinding: "b".repeat(43) }, k()),
      disconnectCalendar: async () => s.disconnectCalendar(await calConn(), k()),
      pendingGoogleConnect: async () => s.pendingGoogleConnect(grant(actorId, await freshRes())),
      confirmGoogleConnect: async () => { const tok = grant(actorId, await freshRes());
        return s.confirmGoogleConnect(tok, { grantId: pendingGrantId(tok) }); },
    }],
    ["business", {
      updateBusiness: async () => s.updateBusiness(
        { expectedRevision: (await o().getBusiness()).revision, changes: { currency: "EUR" } }, k()),
      applyTemplate: () => s.applyTemplate({ templateId: "agency", timeZone: "UTC" }),
      setBookingPagePublished: () => s.setBookingPagePublished(t.pageId, { published: true }, k()),
      updateBookingPage: () => s.updateBookingPage(t.pageId, { changes: { description: k() } }, k()),
    }],
    ["agents", {
      updateFollowUpSettings: async () => { const st = await o().getFollowUpStatus();
        return s.updateFollowUpSettings({ ...st.settings, expectedRevision: st.revision }, k()); },
      resumeFollowUp: () => s.resumeFollowUp({}, k()),
      updateAgentKindSettings: async () => { const st = await o().getAgentKindStatus("review_request");
        return s.updateAgentKindSettings("review_request", { ...st.settings, expectedRevision: st.revision }, k()); },
      resumeAgentKind: () => s.resumeAgentKind("review_request", {}, k()),
      resumeAgents: async () => s.resumeAgents({ expectedRevision: (await o().stopAgents({}, k())).result.revision }, k()),
    }],
  ];
  return groups.flatMap(([permission, map]) => Object.entries(map).map(([name, run]) => ({ name, permission, run })));
}

beforeAll(async () => {
  env = await createTestEnv(NOW);
  const resourceId = await env.seedResource(env.a, { weekly: MONDAY_WEEKLY, step: 30, horizon: 20_160 });
  const { pipelineId, stageIds } = await env.seedPipeline(env.a, [["New"], ["Won"]]);
  const publicResourceId = await env.seedResource(env.a, { horizon: 20_160 });
  const pageId = await env.seedPage(env.a, publicResourceId);
  const owner = await env.addMember(env.a, "owner"), os = env.session(env.a, owner.userId, extra());
  const contactId = (await os.upsertContact({ displayName: "Ada", email: "ada@example.com" }, randomUUID())).result.contact.id;
  const dealId = (await os.createDeal({ contactId, pipelineId, stageId: stageIds[0]!, title: "Ring" }, randomUUID())).result.id;
  const siteId = (await os.createSite({ name: "Main" }, randomUUID())).result.id;
  const releaseId = (await os.publishSite(siteId, { spec }, randomUUID())).result.release.id;
  t = { tenantId: env.a, resourceId, pipelineId, stages: [stageIds[0]!, stageIds[1]!], ownerId: owner.userId,
    dealId, contactId, pageId, publicResourceId, siteId, releaseId };
});
afterAll(async () => { await env?.close(); });

describe("permission map and session matrix", () => {
  it("matches every registered action and role definition", () => {
    const excluded = new Set([PUBLIC_REQUEST_ACTION, ...PAYLOAD_PERMISSION_ACTIONS, ...AGENT_ACTIONS, ...TASK_ACTIONS,
      "media.variant.stage", "media.variant.fail", "catalog.intake.result", "catalog.intake.fail",
      "outreach.mailbox.connect", "outreach.mailbox.disconnect", ...Object.keys(bookingSelfServiceHandlers)]);
    const registered = Object.keys({
      ...bookingHandlers, ...bookingCancelHandlers, ...bookingOutcomeHandlers, ...bookingContactHandlers, ...bookingSelfServiceHandlers,
      ...crmHandlers, ...dealDetailsHandlers, ...stageHandlers, ...inboxHandlers, ...intakeHandlers, ...memberHandlers, ...approvalHandlers,
      ...sourceHandlers, ...topUpHandlers, ...planHandlers, ...testerCodeHandlers, ...calendarHandlers, ...connectionHandlers, ...siteHandlers, ...agentHandlers,
      ...templateHandlers, ...templatedKindHandlers, ...browserHandlers, ...businessHandlers, ...imageHandlers, ...enrichmentHandlers,
      ...outreachHandlers, ...documentIntakeHandlers, ...setupHandlers, ...agentTaskHandlers, ...agentStopHandlers,
      ...alertHandlers, ...exportHandlers, ...briefingHandlers,
    }).filter((a) => !excluded.has(a)).sort();
    expect([...PAYLOAD_PERMISSION_ACTIONS].sort()).toEqual(["approval.request", "approval.revoke", "source.observe"]);
    expect(Object.keys(ACTION_PERMISSIONS).sort()).toEqual(registered);
    for (const a of [PUBLIC_REQUEST_ACTION, ...Object.keys(bookingSelfServiceHandlers), ...AGENT_ACTIONS, ...TASK_ACTIONS])
      expect(Object.keys(ACTION_PERMISSIONS)).not.toContain(a);
    expect({ ...ACTION_PERMISSIONS }).toEqual(EXPECTED);
    expect(ROLE_PERMISSIONS.staff).toEqual(["calendar", "customers", "inbox.drafts"]);
    for (const p of ["members", "billing", "plan", "publish", "intake", "approve", "reports",
      "integrations", "agents", "business", "enrich", "outreach", "export"] as const)
      expect([roleCan("staff", p), roleCan("owner", p)]).toEqual([false, true]);
    const dummy = sFor(randomUUID()), offered = Object.keys(dummy).filter((k) => typeof dummy[k as keyof Session] === "function");
    expect(operations(dummy).map((o) => o.name).sort()).toEqual(offered.sort());
  });
  it.each(["owner", "staff"] as const)("%s: allowed exactly where granted", async (role) => {
    const { userId } = await env.addMember(t.tenantId, role);
    for (const { name, permission, run } of operations(sFor(userId), userId)) {
      if (permission === null || roleCan(role, permission)) await expect(run(), `${role} ${name}`).resolves.toBeDefined();
      else await expect(run(), `${role} ${name}`).rejects.toBeInstanceOf(TenantDenied);
    }
    const { n } = await env.one<{ n: string }>(
      "SELECT count(*) AS n FROM actions WHERE tenant_id=$1 AND actor_id=$2 AND action_type LIKE 'member.%'", [t.tenantId, userId]);
    expect(Number(n)).toBe(role === "owner" ? 3 : 0);
  }, 120_000);
  it("refuses outsiders, demoted owners, and direct staff member handler dispatch", async () => {
    for (const actorId of [randomUUID(), (await env.addMember(env.b, "owner")).userId]) {
      for (const { name, run } of operations(sFor(actorId), actorId)) await expect(run(), name).rejects.toBeInstanceOf(TenantDenied);
      expect(await env.count("SELECT 1 FROM actions WHERE tenant_id=$1 AND actor_id=$2", [t.tenantId, actorId])).toBe(0);
    }
    const promoted = await env.addMember(t.tenantId, "owner");
    await expect(sFor(promoted.userId).listMembers()).resolves.toBeDefined();
    await ownerS().changeMemberRole(promoted.memberId, { role: "staff" }, randomUUID());
    await expect(sFor(promoted.userId).listMembers()).rejects.toBeInstanceOf(TenantDenied);
    await expect(sFor(promoted.userId).inviteMember({ email: `${randomUUID()}@example.com`, role: "owner" }, randomUUID()))
      .rejects.toBeInstanceOf(TenantDenied);
    await expect(sFor(promoted.userId).listContacts({})).resolves.toBeDefined();
    const staff = await env.addMember(t.tenantId, "staff"), target = await env.addMember(t.tenantId, "staff"), [message, seen] = await heldSend();
    const outsider = randomUUID(), direct = (actor: string, action: string, type: string, id: string, payload: Record<string, string | number>) =>
      expect(dispatchDirect(env, { ...agentStopHandlers }, t.tenantId, actor, mkCmd(t.tenantId, action, type, id, payload), false), action)
        .rejects.toBeInstanceOf(TenantDenied);
    await direct(staff.userId, "agent.tenant.resume", "agent_settings", t.tenantId, { expectedRevision: 1 });
    await direct(staff.userId, "agent.send.release", "agent_send", message, { messageId: message, ...seen });
    await direct(outsider, "agent.send.discard", "agent_send", message, { messageId: message, ...seen });
    await direct(outsider, "agent.tenant.stop", "agent_settings", t.tenantId, {});
    await expect(dispatchDirect(env, { ...memberHandlers }, t.tenantId, staff.userId,
      mkCmd(t.tenantId, "member.change-role", "member", target.memberId, { memberId: target.memberId, role: "owner" }), false))
      .rejects.toBeInstanceOf(TenantDenied);
    expect((await env.one<{ role: string }>("SELECT role::text AS role FROM tenant_members WHERE tenant_id=$1 AND id=$2",
      [t.tenantId, target.memberId])).role).toBe("staff");
  }, 120_000);
});
