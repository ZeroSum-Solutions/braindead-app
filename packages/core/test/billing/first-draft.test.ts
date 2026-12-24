// The first AI draft of a fresh sign-up, end to end (plans.md PL-28): refused on Free, drafted on a trial and a tester grant, sent.
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { TESTER_GRANT } from "@zs/contracts";
import { createFakeFollowUpModel, createFakeProvider, dueFollowUpTenants, markSelfSignup, setPlanGrant } from "../../src/index.js";
import { DAY, mkDeliveryWorker, openFollowUpWorld, uid } from "../edge-helpers.js";

let w: Awaited<ReturnType<typeof openFollowUpWorld>>;
const now = () => w.clk.clock.now();
const setPlan = (set: string, params: unknown[] = []) =>
  w.service((tx) => tx.query(`UPDATE tenant_plans SET ${set} WHERE tenant_id=$1`, [w.a, ...params]));
const due = async () => (await w.service((tx) => dueFollowUpTenants(tx, now(), uid()))).tenantIds.includes(w.a);
const drafts = () => w.cnt("agent_followups", "tenant_id=$1 AND outcome='drafted'", [w.a]);
const calls = () => w.cnt("agent_model_calls", "tenant_id=$1", [w.a]);
const refused = { code: "Conflict", details: { reason: "plan_limit", resource: "modelAgents", limit: 0, used: 0 } };

beforeAll(async () => { w = await openFollowUpWorld("2026-12-24T12:00:00.000Z"); });
afterAll(() => w?.close());
beforeEach(async () => {
  await setPlan("granted_plan=NULL, granted_until=NULL, grant_note=NULL, granted_at=NULL, granted_by=NULL, free_tier=false,"
    + " plan=NULL, plan_interval=NULL, status='none', trial_end=NULL, read_only_after=NULL");
  await w.nextEpoch(); // switches follow-ups on while the tenant still has no limits
  await w.service((tx) => markSelfSignup(tx, { tenantId: w.a, now: now() }));
});
/** Free: the scheduler passes the tenant by, a run is refused, the model is never called and nothing is written. */
const expectRefused = async () => {
  const model = createFakeFollowUpModel(), before = [await drafts(), await calls()];
  expect(await due()).toBe(false);
  await expect(w.sch(model)).rejects.toMatchObject(refused);
  await expect(w.agent(model).runForMember({ tenantId: w.a, actorId: w.owner }, {}, uid())).rejects.toMatchObject(refused);
  expect([model.prompts.length, [await drafts(), await calls()]]).toEqual([0, before]);
};
const expectOneDraft = async () => {
  const model = createFakeFollowUpModel();
  expect(await due()).toBe(true);
  const run = await w.sch(model), [d] = run.decisions;
  expect([run.status, run.drafted, model.prompts.length]).toEqual(["completed", 1, 1]);
  return d!;
};
/** The owner approves the draft and the worker sends it, though nobody ever put money in the wallet (delivery.md D-5). */
const expectSent = async (replyId: string) => {
  expect((await w.o().approveReply(replyId, {}, uid())).result).toMatchObject({ status: "approved" });
  const provider = createFakeProvider({ clock: w.clk.clock });
  expect(await mkDeliveryWorker(w.service, provider, w.clk.clock, "first-draft").runOnce()).toMatchObject({ claimed: 1, results: [{ outcome: "sent" }] });
  expect([provider.delivered.length, await w.cnt("wallets", "tenant_id=$1", [w.a]), await w.cnt("wallet_reservations", "tenant_id=$1", [w.a])]).toEqual([1, 0, 0]);
};

it("refuses Free, drafts on a Solo trial, and refuses again once the trial has ended without a subscription", async () => {
  await w.inquiry("Mara Quill"); w.clk.add(25 * 3_600_000);
  await expectRefused();
  await setPlan("plan='solo', plan_interval='month', status='trialing', trial_end=$2", [new Date(now().getTime() + 14 * DAY)]);
  await expectSent((await expectOneDraft()).replyId!);
  await w.inquiry("Ione Drew"); w.clk.add(14 * DAY);
  await setPlan("status='canceled', read_only_after=$2", [now()]);
  await expectRefused();
});

it("drafts on a tester's 14-day Solo grant without a subscription, and refuses once the grant has ended", async () => {
  await w.inquiry("Mara Quill"); w.clk.add(25 * 3_600_000);
  await expectRefused();
  const until = new Date(now().getTime() + TESTER_GRANT.days * DAY);
  await w.service((tx) => setPlanGrant(tx, { tenantId: w.a, plan: TESTER_GRANT.plan, until, note: "tester", by: "test", now: now() }));
  await expectOneDraft();
  w.clk.now = until.getTime() - DAY - 1; await w.inquiry("Ione Drew");
  w.clk.now = until.getTime() - 1; const late = await expectOneDraft();
  w.clk.now = until.getTime(); await w.inquiry("Sol Vance"); w.clk.add(25 * 3_600_000);
  await expectRefused();
  // A draft made while the grant held is still the owner's to approve and send; sending it calls no model.
  await expectSent(late.replyId!);
});
