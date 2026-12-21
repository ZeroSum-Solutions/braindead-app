// Follow-up agent (G-11) and templated-kind (G-14, G-19, A-15) HTTP routes.
import { describe, expect, it } from "vitest";
import { defaultAgentKindSettings, DEFAULT_FOLLOW_UP_SETTINGS, TEMPLATE_VARIABLES } from "@zs/contracts";
import { isSettingsChanged } from "../src/lib/api/errors";
import {
  act, ACTION_ID, approvalRow, conflict, CONTACT_ID, errOf, expectCall, expectCalls, FB, forbidden, httpClient,
  ikey, INVALID, ITEM_ID, json, NF, notFound, NY, pageOf, rej, uid, USER_ID,
} from "./fixture-kit";

const [NOW, RUN, FU, RR] = [
  "2026-10-20T12:00:00.000Z", "a6e1c3b5-7d9f-4b1c-8e2a-000000000001", "/api/v1/agents/followup", "/api/v1/agents/review_request",
];
const COST = { costSpentMicros: 0, costCapMicros: 1_000_000, costWarning: false };
const status = { settings: { ...DEFAULT_FOLLOW_UP_SETTINGS, enabled: true, timeZone: NY }, revision: 3, updatedAt: NOW,
  killed: null, globalKilled: false, canDraft: false, blockedBy: "quiet_hours", ...COST };
const run = { id: RUN, agent: "inquiry_followup", requestedBy: USER_ID, startedAt: NOW, finishedAt: "2026-10-20T12:00:05.000Z",
  status: "completed", stopReason: null, considered: 2, drafted: 1, skipped: 1 };
const dec = (n: number, outcome: string, reason: string | null, replyId: string | null, approvalId: string | null) => ({
  id: uid(n, "c4d6e8f0-2a4c-4e6a-9b8d"), runId: RUN, intakeItemId: ITEM_ID, contactId: CONTACT_ID, outcome, reason,
  replyId, approvalId, createdAt: `2026-10-20T12:00:0${n}.000Z`,
});
const detail = { ...run, decisions: [
  dec(1, "drafted", null, "e7f9a1b3-5c7d-4e9f-8a1b-000000000009", "f2b4d6e8-0a2c-4e4a-8c6e-000000000001"),
  dec(2, "skipped", "no_email", null, null)] };

describe("http client: follow-up and templated agents", () => {
  it("handles follow-up status, settings, stale_revision, kill/resume, key guard, and runs", async () => {
    const killed = { ...status, killed: { at: "2026-10-20T12:01:00.000Z", by: USER_ID, note: "Wrong tone" }, blockedBy: "tenant_killed" };
    const input = { ...status.settings, maxDraftsPerDay: 12, expectedRevision: 3 };
    const { api, calls } = httpClient([json(200, status), json(200, { ...status, blockedBy: "sleeping" }), json(200, act(status)),
      conflict({ reason: "stale_revision", currentRevision: 4 }), json(200, act(killed)), json(200, act(killed)), json(200, act(status)),
      forbidden(), json(201, detail), notFound(), json(200, pageOf([run], RUN, 20)), json(200, pageOf([], null, 20)),
      json(200, detail), notFound()]);
    expect(await api.getFollowUpStatus()).toEqual(status);
    await rej(api.getFollowUpStatus(), INVALID);
    expect(await api.updateFollowUpSettings(input, ikey(1))).toEqual(status);
    const stale = await errOf(api.updateFollowUpSettings({ ...status.settings, expectedRevision: 3 }, ikey(2)));
    expect([isSettingsChanged(stale), stale.kind, stale.reason, stale.details.currentRevision,
      await api.killFollowUp({ note: "Wrong tone" }, ikey(3)), await api.killFollowUp({}, ikey(4)),
      await api.resumeFollowUp(ikey(5))]).toEqual([true, "conflict", "stale_revision", 4, killed, killed, status]);
    await rej(api.resumeFollowUp(ikey(8)), { ...FB, status: 403 });
    await expect(api.killFollowUp({}, { idempotencyKey: "" })).rejects.toBeInstanceOf(TypeError);
    await expect(api.startFollowUpRun({ idempotencyKey: "" })).rejects.toBeInstanceOf(TypeError);
    expect(await api.startFollowUpRun(ikey(6))).toEqual(detail);
    await rej(api.startFollowUpRun(ikey(7)), { ...NF, status: 404 });
    expect([await api.listFollowUpRuns(), await api.listFollowUpRuns({ cursor: RUN }), await api.getFollowUpRun(RUN)])
      .toEqual([{ items: [run], nextCursor: RUN }, { items: [], nextCursor: null }, detail]);
    await rej(api.getFollowUpRun("../settings"), NF);
    await rej(api.getFollowUpRun(RUN), { ...NF, message: "We could not find that run." });
    expectCall(calls[2], "PUT", `${FU}/settings`, { key: ikey(1).idempotencyKey, contentType: "application/json", body: input });
    expectCalls(calls, [["GET", FU, { cache: "no-store" }], ["GET", FU], ["PUT", `${FU}/settings`], ["PUT", `${FU}/settings`],
      ["POST", `${FU}/kill`, { body: { note: "Wrong tone" } }], ["POST", `${FU}/kill`, { body: {} }],
      ["POST", `${FU}/resume`, { body: {} }], ["POST", `${FU}/resume`], ["POST", `${FU}/runs`, { body: {} }],
      ["POST", `${FU}/runs`], ["GET", `${FU}/runs?limit=20`], ["GET", `${FU}/runs?limit=20&cursor=${RUN}`],
      ["GET", `${FU}/runs/${RUN}`], ["GET", `${FU}/runs/${RUN}`]]);
  });

  it("handles templated kind status, template revisions, approval, settings, suggest, and run", async () => {
    const key = ikey(9), revReq = { expectedRevision: 0, channel: "sms" as const, subject: null,
      body: "Thanks! {review_link}", timingHours: 24 };
    const state = { agentKind: "review_request", templateId: ACTION_ID, purpose: "marketing",
      variables: [...TEMPLATE_VARIABLES.review_request], currentRevision: 1,
      revisions: [{ id: ACTION_ID, revision: 1, channel: "sms", purpose: "marketing", subject: null, body: revReq.body,
        variables: ["review_link"], timingHours: 24, contentDigest: "b".repeat(64), createdBy: USER_ID, createdAt: NOW,
        current: true, standing: null, pendingApprovalId: null, approved: false }] };
    const kindStatus = { agentKind: "review_request", settings: defaultAgentKindSettings("review_request"), revision: 0,
      updatedAt: null, killed: null, globalKilled: false, canRun: false, blockedBy: "disabled", ...COST };
    const approval = approvalRow(ACTION_ID, "template.standing.grant",
      { tenantId: USER_ID, type: "message_template_revision", id: ACTION_ID },
      { tenantId: USER_ID, status: "approved", standing: "approved", decidedBy: USER_ID, decidedAt: NOW, executedActionId: ACTION_ID });
    const kindRun = { ...run, id: ACTION_ID, agent: "review_request", finishedAt: NOW, considered: 0, drafted: 0,
      skipped: 0, decisions: [] };
    const { api, calls } = httpClient([json(200, kindStatus), json(200, state), json(201, state),
      json(200, { approval: act(approval), execution: act({}) }), json(200, act(kindStatus)), notFound(), json(201, kindRun)]);
    expect([await api.getAgentKindStatus("review_request"), await api.getTemplate("review_request")])
      .toMatchObject([{ agentKind: "review_request", revision: 0 }, { currentRevision: 1 }]);
    await api.createTemplateRevision("review_request", revReq, key);
    await api.approveTemplate("review_request", { revision: 1, contentDigest: "b".repeat(64) }, key);
    expect(await api.updateAgentKindSettings("review_request", { ...defaultAgentKindSettings("review_request"), expectedRevision: 0 }, key))
      .toMatchObject({ agentKind: "review_request" });
    await rej(api.suggestTemplate("review_request", { channel: "email" }, key), NF);
    expect(await api.startKindRun("review_request", key)).toMatchObject({ status: "completed", decisions: [] });
    expectCalls(calls, [["GET", RR], ["GET", `${RR}/template`],
      ["POST", `${RR}/template/revisions`, { key: key.idempotencyKey, body: revReq }],
      ["POST", `${RR}/template/approve`, { body: { revision: 1, contentDigest: "b".repeat(64) } }],
      ["PUT", `${RR}/settings`], ["POST", `${RR}/template-suggestion`], ["POST", `${RR}/runs`, { body: {} }]]);
  });
});
