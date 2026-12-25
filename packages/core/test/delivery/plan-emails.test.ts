// Who pays for an email (delivery.md D-5, revision 9): the plan up to its monthly number, the wallet for what goes over.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { EMAIL_ALLOWANCE_WINDOW_DAYS, FREE_PLAN_LIMITS, type HubPlan } from "@zs/contracts";
import { debitWallet, markSelfSignup, setPlanGrant } from "../../src/index.js";
import { PRICES, useDeliverySuite } from "./helpers.js";

const s = useDeliverySuite();
const WINDOW = EMAIL_ALLOWANCE_WINDOW_DAYS * 86_400_000, FREE = FREE_PLAN_LIMITS.emailsPerMonth;
const now = () => s.h.clock.now();
const free = (tid = s.tenant) => s.svc((tx) => markSelfSignup(tx, { tenantId: tid, now: now() }));
const plan = (status: string, readOnlyAfter: Date | null = null): Promise<void> => s.exec(
  "INSERT INTO tenant_plans (tenant_id,plan,plan_interval,status,read_only_after,created_at,updated_at) VALUES ($1,'solo','month',$2,$3,$4,$4) "
  + "ON CONFLICT (tenant_id) DO UPDATE SET plan='solo',plan_interval='month',status=$2,read_only_after=$3", [s.tenant, status, readOnlyAfter, now()]);
const grant = async (days: number, plan: HubPlan = "solo"): Promise<void> => { await s.svc((tx) => setPlanGrant(tx, {
  tenantId: s.tenant, plan, until: new Date(now().getTime() + days * 86_400_000), note: "Test", by: "Dana", now: now() })); };
/** Emails the tenant queued earlier; they are out of the worker's way and only count. */
const queuedBefore = async (n: number, tid = s.tenant) => {
  const contactId = await s.h.contact(tid);
  for (let i = 0; i < n; i += 1) await s.enq({ contactId }, tid);
  await s.exec("UPDATE outbox SET processed_at=$2 WHERE tenant_id=$1", [tid, now()]);
};
const paidBy = async (mid: string, held: string[]): Promise<void> => {
  const d = await s.del(mid); expect([d.status, await s.resv(d.id)]).toEqual(["sent", held]);
};
const paidByPlan = (mid: string) => paidBy(mid, []), paidByWallet = (mid: string) => paidBy(mid, ["captured"]);
const waits = (mid: string) => s.delIs(mid, { status: "pending", last_error: "insufficient_funds", outcome_unknown: false });

describe("the plan's emails", () => {
  it("sends a fresh sign-up's email with an empty wallet and takes nothing; a text still needs money", async () => {
    await free();
    const mail = await s.send(), text = await s.smsSend();
    await s.run();
    await paidByPlan(mail.messageId); await waits(text.messageId);
    expect(s.h.provider.delivered.map((d) => d.request.channel)).toEqual(["email"]);
    expect([await s.wal(), await s.rows("SELECT 1 FROM wallet_ledger WHERE tenant_id=$1", [s.tenant])])
      .toEqual([{ balance: 0, reserved: 0 }, []]);
    await s.h.credit(s.tenant, 100); s.adv(60_000); await s.run();
    await paidByWallet(text.messageId); await s.walIs({ balance: 100, reserved: 0 }, -PRICES.smsSegment);
  });

  it.each<[string, () => Promise<void>, boolean]>([
    ["a trial", () => plan("trialing"), true], ["a paid plan", () => plan("active"), true],
    ["a grace period", () => plan("past_due", new Date(now().getTime() + 1)), true],
    ["a grant", () => grant(14), true],
    ["no plan at all", async () => undefined, false],
    ["a plan whose first payment is incomplete", () => plan("incomplete"), false],
    ["a plan that is read-only", () => plan("past_due", now()), false],
    ["a grant that has ended on a tenant with no plan", async () => { await grant(1); s.adv(86_400_000); }, false],
  ])("with %s", async (_name, arrange, included) => {
    await s.h.credit(s.tenant, 100); const { messageId } = await s.send();
    await arrange(); await s.run();
    await (included ? paidByPlan : paidByWallet)(messageId);
    await s.walIs({ balance: 100, reserved: 0 }, included ? 0 : -PRICES.email);
  });

  it("charges only what goes over the number, whatever the order of delivery, and counts no text and no other company", async () => {
    await free(); await s.smsSend(); await queuedBefore(FREE - 1);
    const last = await s.send(), over = await s.send({ notice: true });
    const other = await s.h.tenant(); await free(other);
    const elsewhere = await s.send({}, other);
    await s.w().ingest();
    // The worker reaches the email that is over first: it does not take the place of the one before it.
    await s.exec("UPDATE message_deliveries SET next_attempt_at=$2 WHERE message_id=$1", [last.messageId, new Date(now().getTime() + 60_000)]);
    await s.run(); await waits(over.messageId); await s.delIs(last.messageId, { status: "pending", attempts: 0 });
    await s.delIs(elsewhere.messageId, { status: "sent" }, other);
    await s.h.credit(s.tenant, 100); s.adv(60_000); await s.run();
    await paidByPlan(last.messageId); await paidByWallet(over.messageId);
    await s.walIs({ balance: 100, reserved: 0 }, -PRICES.email);
  });

  it("forgets an email 30 days after it was queued, not a moment earlier", async () => {
    await free(); await queuedBefore(FREE);
    s.adv(WINDOW - 1); const early = await s.send({ notice: true }); await s.run(); await waits(early.messageId);
    s.adv(1); const later = await s.send(); await s.run(); await paidByPlan(later.messageId);
    // The first one keeps its place in the queue: waiting does not make it free.
    s.adv(60_000); await s.run(); await waits(early.messageId);
  });

  it("follows the plan in force when it sends: a bigger plan pays, a smaller one does not", async () => {
    await free(); await queuedBefore(FREE); await s.h.credit(s.tenant, 100);
    await grant(1); const first = await s.send(); await s.run(); await paidByPlan(first.messageId);
    const late = await s.send(); s.adv(86_400_000); await s.run(); await paidByWallet(late.messageId);
  });

  it("does not wait for a wallet that owes money", async () => {
    await free(); await s.h.credit(s.tenant, 10);
    await s.svc((tx) => debitWallet(tx, { tenantId: s.tenant, ledgerId: randomUUID(), amount: 50, idempotencyKey: "dispute", now: now() }));
    const { messageId } = await s.send(); await s.run(); await paidByPlan(messageId);
    expect(await s.rows("SELECT balance::int, owed::int FROM wallets WHERE tenant_id=$1", [s.tenant])).toEqual([{ balance: 0, owed: 40 }]);
  });
});

describe("attempts of an included email", () => {
  it("stays free through a definite failure and a lost answer, and is sent once", async () => {
    await free();
    const { messageId } = await s.send(), w = s.w(); s.h.provider.queue("fail", "lose-reply");
    await w.runOnce(); await s.delIs(messageId, { status: "pending", outcome_unknown: false });
    await s.step(w, 60_000); await s.delIs(messageId, { status: "uncertain", outcome_unknown: true });
    await s.step(w, 60_000); await paidByPlan(messageId); expect(s.h.provider.delivered).toHaveLength(1);
  });

  it("captures once what an earlier attempt still holds", async () => {
    await s.h.credit(s.tenant, 100);
    const { messageId } = await s.send(), w = s.w(); s.h.provider.queue("lose-reply");
    await w.runOnce(); await s.walIs({ balance: 100, reserved: 0 }, 0, PRICES.email);
    await free(); await s.step(w, 60_000);
    await paidByWallet(messageId); await s.walIs({ balance: 100, reserved: 0 }, -PRICES.email); expect(await s.cap()).toBe(1);
  });
});
