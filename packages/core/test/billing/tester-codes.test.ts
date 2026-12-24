// Redeeming a tester code on the action path (plans.md PL-29). The database function has its own tests in packages/db.
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  ENTITLED_PLAN_STATUSES, FREE_PLAN_LIMITS, PLAN_CATALOG, planStatusSchema, TESTER_CODE_ALPHABET, TESTER_CODE_LENGTH,
  TESTER_CODE_REDEEM_ACTION, TESTER_GRANT, testerCodeSchema,
} from "@zs/contracts";
import { cannotBeApproved } from "../../src/approvals/index.js";
import { mapError } from "../../src/edge/index.js";
import { approvedDispatch, createSession, memberDispatch } from "../../src/edge/session.js";
import {
  CHECKOUT_LIFETIME_MS, clearPlanGrant, markSelfSignup, planStanding, setPlanGrant, testerCodeHash,
} from "../../src/index.js";
import { conflict, createPlanHarness, DAY, planLimit, type PlanHarness } from "./helpers.js";
import { unix } from "./plan-helpers.js";

let p: PlanHarness;
beforeAll(async () => { p = await createPlanHarness(); });
afterEach(async () => { await p.reset(); });
afterAll(async () => { await p?.close(); });

const newCode = () => Array.from({ length: TESTER_CODE_LENGTH }, () => TESTER_CODE_ALPHABET[Math.floor(Math.random() * 32)]).join("");
const issue = async (email: string, days = 30) => {
  const id = randomUUID(), code = newCode();
  await p.b.svc("INSERT INTO tester_codes (id,code_hash,bound_email,batch,expires_at,approved_by,created_by,created_at)"
    + " VALUES ($1,$2,$3,'friends-1',$4,'Dana','Dana',$5)", [id, testerCodeHash(code), email, p.b.plus(days * DAY), p.b.now()]);
  return { id, code };
};
const signUp = async () => {
  const tid = await p.b.tenant();
  await p.b.h.service((tx) => markSelfSignup(tx, { tenantId: tid, now: p.b.now() }));
  const { email } = await p.b.row<{ email: string }>("SELECT email FROM tenant_members WHERE tenant_id=$1 AND role='owner'", [tid]);
  return { tid, email };
};
let charged: string[] = [], full = false;
const limiter = { take: async (c: readonly { key: string }[]) => {
  charged = [...charged, ...c.map((x) => x.key)]; return full ? { ok: false as const, retryAfterSeconds: 9 } : { ok: true as const };
} };
const deps = () => ({ db: p.b.h.database.db, clock: p.b.h.clock, generateId: randomUUID, testerCodes: { limiter } });
const session = async (tid: string, actorId?: string) => createSession(deps(), { tenantId: tid, actorId: actorId ?? await p.b.owner(tid) });
const redeem = async (tid: string, code: string, key: string = randomUUID()) => (await session(tid)).redeemTesterCode({ code }, key);
const codeRow = (id: string) => p.b.row("SELECT * FROM tester_codes WHERE id=$1", [id]);
const drafts = (tid: string) => p.gate(tid, "agent.settings.update", { enabled: true });
const grouped = (code: string) => ` ${code.toLowerCase().match(/.{4}/g)!.join(" - ")}\n`;

describe("redeeming a tester code (PL-29)", () => {
  it("gives a Free sign-up Solo with AI drafts for 14 days, once, and answers a replay with the first result", async () => {
    const { tid, email } = await signUp(), { id, code } = await issue(email), at = p.b.now();
    await expect(drafts(tid)).rejects.toMatchObject(planLimit("modelAgents", 0));
    const until = new Date(at.getTime() + TESTER_GRANT.days * DAY).toISOString(), first = await redeem(tid, grouped(code), "tester-key");
    expect(first.result).toEqual({ plan: "solo", grantedUntil: until });
    expect(await p.view(tid)).toMatchObject({ plan: null, status: "none", limits: { modelAgents: true }, trialAvailable: true,
      grant: { source: "tester", plan: "solo", grantedUntil: until } });
    await expect(drafts(tid)).resolves.toBeUndefined();
    await expect(p.createToken(tid)).rejects.toMatchObject(planLimit("automationTokens", 0));
    p.b.adv(DAY);
    expect(await redeem(tid, code, "tester-key")).toEqual(first);
    await expect(redeem(tid, newCode(), "tester-key")).rejects.toMatchObject({ code: "IdempotencyConflict" });
    await expect(redeem(tid, code)).rejects.toMatchObject(conflict("tester_code_used"));
    p.b.adv(13 * DAY - 1); await expect(drafts(tid)).resolves.toBeUndefined();
    p.b.adv(1); await expect(drafts(tid)).rejects.toMatchObject(planLimit("modelAgents", 0));
    expect(await p.view(tid)).toMatchObject({ limits: { modelAgents: false }, readOnly: false });
    expect(await codeRow(id)).toMatchObject({ redeemed_at: at, redeemed_by_tenant: tid, bound_email: null });
  });

  it("keeps the code and the email out of the action, the event and every answer", async () => {
    const { tid, email } = await signUp(), { code } = await issue(email);
    const wrong = await redeem(tid, newCode()).catch((e: unknown) => e), ok = await redeem(tid, code);
    const rows = await p.b.h.rows("SELECT to_jsonb(a) AS a, to_jsonb(o) AS o FROM actions a JOIN outbox o ON o.action_id=a.id AND o.tenant_id=a.tenant_id"
      + " WHERE a.tenant_id=$1 AND a.action_type=$2", [tid, TESTER_CODE_REDEEM_ACTION]);
    expect(rows).toHaveLength(1);
    const seen = JSON.stringify([rows, ok, mapError(wrong), await p.planRow(tid)]);
    expect(seen).toContain(testerCodeHash(code));
    for (const secret of [code, code.toLowerCase(), email]) expect(seen).not.toContain(secret);
    expect(mapError(wrong)).toEqual({ status: 409, body: { error: { code: "Conflict", message: "Request conflicts with the current state",
      details: { reason: "tester_code_invalid" } } } });
  });

  it("refuses each wrong case, writes nothing and leaves the code for the right person", async () => {
    const [mine, other] = [await signUp(), await signUp()], { id, code } = await issue(mine.email);
    const before = await codeRow(id), actions = () => p.b.h.rows("SELECT 1 FROM actions WHERE action_type=$1 AND tenant_id=ANY($2)",
      [TESTER_CODE_REDEEM_ACTION, [mine.tid, other.tid]]);
    await expect(redeem(other.tid, code)).rejects.toMatchObject(conflict("tester_code_invalid"));
    const started = await (await p.planSession(mine.tid)).startPlanCheckout({ plan: "pro", interval: "month" }, randomUUID());
    await expect(redeem(mine.tid, code)).rejects.toMatchObject(conflict("checkout_open"));
    await p.b.svc("UPDATE plan_checkouts SET status='expired' WHERE id=$1", [started.checkout.id]);
    const until = p.b.plus(DAY);
    await p.b.h.service((tx) => setPlanGrant(tx, { tenantId: mine.tid, plan: "pro", until, note: "gift", by: "Dana", now: p.b.now() }));
    const notFree = await redeem(mine.tid, code).catch((x: unknown) => x);
    expect(notFree).toMatchObject(conflict("plan_not_free"));
    expect(mapError(notFree)).toMatchObject({ status: 409, body: { error: { details: { reason: "plan_not_free" } } } });
    await p.b.h.service((tx) => clearPlanGrant(tx, { tenantId: mine.tid, now: p.b.now() }));
    for (const bad of ["", "short", `${code}A`, code.replace(/.$/, "0"), 7]) {
      const e = await (await session(mine.tid)).redeemTesterCode({ code: bad }, randomUUID()).catch((x: unknown) => x);
      expect(e).toMatchObject({ code: "ValidationFailed" });
      if (typeof bad === "string" && bad.length > 5) expect(JSON.stringify(mapError(e))).not.toContain(bad);
    }
    expect([await codeRow(id), await actions()]).toEqual([before, []]);
    p.b.adv(30 * DAY); await expect(redeem(mine.tid, code)).rejects.toMatchObject(conflict("tester_code_invalid"));
    p.b.adv(-1); await expect(redeem(mine.tid, code)).resolves.toBeDefined();
  });

  it("runs only for an owner, only from its route, and inside the route's limit", async () => {
    const { tid, email } = await signUp(), { id, code } = await issue(email), owner = await p.b.owner(tid);
    await p.b.session(tid, { role: "staff" });
    const staff = (await p.b.row<{ user_id: string }>("SELECT user_id FROM tenant_members WHERE tenant_id=$1 AND role='staff'", [tid])).user_id;
    charged = [];
    await expect((await session(tid, staff)).redeemTesterCode({ code }, randomUUID())).rejects.toMatchObject({ code: "TenantDenied" });
    await expect((await session(tid)).redeemTesterCode({ code: "nope" }, randomUUID())).rejects.toMatchObject({ code: "ValidationFailed" });
    expect(charged).toEqual([]);
    full = true;
    try { await expect(redeem(tid, code)).rejects.toMatchObject({ kind: "rate_limited", retryAfterSeconds: 9 }); } finally { full = false; }
    expect(charged).toEqual([`tester-code:${tid}`]);
    await expect(createSession({ db: deps().db, clock: deps().clock, generateId: randomUUID }, { tenantId: tid, actorId: owner })
      .redeemTesterCode({ code }, randomUUID())).rejects.toMatchObject({ code: "NotFound" });
    // The same command straight at the dispatcher, and from a stored approval planted by hand: no route, no redemption.
    const action = { actionType: TESTER_CODE_REDEEM_ACTION, target: { type: "tenant_plan", id: tid }, payload: { codeHash: testerCodeHash(code) } };
    await expect(memberDispatch(deps(), { tenantId: tid, actorId: owner })({ ...action, target: { tenantId: tid, ...action.target },
      approvalReference: { tenantId: tid, id: randomUUID() }, idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "NotFound" });
    expect(cannotBeApproved(TESTER_CODE_REDEEM_ACTION)).toBe(true);
    await expect((await session(tid)).requestApproval({ action, summary: "Use a code" }, randomUUID()))
      .rejects.toMatchObject({ code: "ValidationFailed" });
    const approval = randomUUID();
    await p.b.svc("INSERT INTO approvals (tenant_id,id,action_type,target_type,target_id,payload,summary,requested_by,status,"
      + "decided_by,decided_at,expires_at,requested_at) VALUES ($1,$2,$3,'tenant_plan',$1,$4,'x',$5,'approved',$5,$6,$7,$6)",
    [tid, approval, TESTER_CODE_REDEEM_ACTION, JSON.stringify(action.payload), owner, p.b.now(), p.b.plus(DAY)]);
    await expect(approvedDispatch(deps(), tid, owner)(approval)).rejects.toMatchObject({ code: "TenantDenied" });
    expect(await codeRow(id)).toMatchObject({ redeemed_at: null, bound_email: email });
  });

  it("reads the clock only after it holds the plan lock, and lets one of two tries at once win", async () => {
    const { tid, email } = await signUp(), { code } = await issue(email, 1);
    // The code expires while the redemption waits for the lock.
    const late = p.waitForPlanLock(tid, () => { const tried = redeem(tid, code); setTimeout(() => p.b.adv(DAY), 75); return tried; });
    await expect(late).rejects.toMatchObject(conflict("tester_code_invalid"));
    const again = await signUp(), two = await issue(again.email);
    const both = await Promise.allSettled([redeem(again.tid, two.code), redeem(again.tid, two.code)]);
    expect(both.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(both.find((r) => r.status === "rejected")).toMatchObject({ reason: conflict("tester_code_used") });
  });

  it("becomes an operator's grant, or none, when an operator changes it", async () => {
    const { tid, email } = await signUp(), { id, code } = await issue(email);
    await redeem(tid, code);
    expect(await p.planRow(tid)).toMatchObject({ tester_code_id: id, granted_by: "friends-1" });
    await p.b.h.service((tx) => setPlanGrant(tx, { tenantId: tid, plan: "pro", until: null, note: "gift", by: "Dana", now: p.b.now() }));
    expect(await p.planRow(tid)).toMatchObject({ tester_code_id: null, granted_plan: "pro" });
    await p.b.svc("UPDATE tenant_plans SET granted_until=$2, tester_code_id=$3 WHERE tenant_id=$1", [tid, p.b.plus(DAY), id]);
    await p.b.h.service((tx) => clearPlanGrant(tx, { tenantId: tid, now: p.b.now() }));
    expect(await p.planRow(tid)).toMatchObject({ tester_code_id: null, granted_plan: null });
    await expect(redeem(tid, code)).rejects.toMatchObject(conflict("tester_code_used"));
  });

  it("gives way to a trial or plan the owner buys meanwhile, and counts again when that one ends first", async () => {
    const { tid, email } = await signUp(), { code } = await issue(email), { result } = await redeem(tid, code);
    const tester = { grant: { source: "tester", plan: "solo", grantedUntil: result.grantedUntil }, limits: PLAN_CATALOG.solo.limits };
    expect(await p.view(tid)).toMatchObject({ ...tester, trialAvailable: true, checkoutEnabled: true });
    const { sub } = await p.subscribe(tid, { plan: "pro", status: "trialing" }), bought = await p.view(tid);
    expect(bought).toMatchObject({ plan: "pro", status: "trialing", limits: PLAN_CATALOG.pro.limits });
    expect(bought).not.toHaveProperty("grant");
    await expect(p.createToken(tid)).resolves.toBeDefined();
    p.fake.subscriptions.set(sub.id, { ...sub, status: "past_due" }); await p.failInv(sub);
    expect(await p.view(tid)).toMatchObject({ limits: PLAN_CATALOG.pro.limits });
    p.b.adv(7 * DAY); expect(await p.view(tid)).toMatchObject({ ...tester, readOnly: false });
    await p.setSub(sub, "canceled", "customer.subscription.deleted", { ended_at: unix(p.b.now()) });
    expect(await p.view(tid)).toMatchObject(tester);
    p.b.adv(7 * DAY); expect(await p.view(tid)).toMatchObject({ limits: FREE_PLAN_LIMITS });

    const base = { plan: "pro" as const, extra_connections: 2, read_only_after: null, free_tier: true, granted_plan: "solo" as const,
      granted_until: p.b.plus(DAY) }, now = p.b.now(), id = randomUUID();
    for (const status of planStatusSchema.options) {
      const wins = ENTITLED_PLAN_STATUSES.includes(status);
      expect(planStanding({ ...base, status, tester_code_id: id }, now), status).toMatchObject({ source: wins ? "plan" : "grant", plan: wins ? "pro" : "solo" });
      expect(planStanding({ ...base, status, tester_code_id: null }, now), status).toMatchObject({ source: "grant", plan: "solo" });
    }
    // An own plan that is read-only gives nothing, so the grant counts.
    expect(planStanding({ ...base, free_tier: false, status: "past_due", read_only_after: now, tester_code_id: id }, now))
      .toMatchObject({ source: "grant", plan: "solo", readOnly: false });
  });

  it("agrees with planStanding on which tenant is Free, and with the catalog on the numbers", async () => {
    const { tid } = await signUp(), actor = await p.b.owner(tid), now = p.b.now(), ends = [null, p.b.plus(0), p.b.plus(1)];
    const rows = [true, false].flatMap((free_tier) => planStatusSchema.options.flatMap((status) => ends.flatMap((read_only_after) =>
      ([[null, null], ["pro", null], ["pro", ends[1]!], ["pro", ends[2]!]] as const).map(([granted_plan, granted_until]) => ({ free_tier, status,
        read_only_after, granted_plan, granted_until, plan: status === "none" ? null : "studio" as const, extra_connections: 0, tester_code_id: null })))));
    expect(rows).toHaveLength(2 * 9 * 3 * 4);
    for (const r of rows) {
      await p.b.svc("UPDATE tenant_plans SET free_tier=$2, status=$3, plan=$4, plan_interval=$5, read_only_after=$6, granted_plan=$7,"
        + " granted_until=$8, grant_note=$9, granted_by=$9, granted_at=$10 WHERE tenant_id=$1", [tid, r.free_tier, r.status, r.plan,
        r.plan && "month", r.read_only_after, r.granted_plan, r.granted_until, r.granted_plan && "x", r.granted_plan && now]);
      const { outcome } = (await p.b.asTenant(tid, "SELECT outcome FROM redeem_tester_code($1,$2,$3,$4)", [tid, actor, testerCodeHash("none"), now]))
        .rows[0] as { outcome: string };
      expect(outcome, JSON.stringify(r)).toBe(planStanding(r, now).source === "free" ? "invalid" : "not_free");
    }
    const { def } = await p.b.row<{ def: string }>("SELECT pg_get_functiondef('redeem_tester_code(uuid,uuid,text,timestamptz)'::regprocedure) AS def");
    expect([CHECKOUT_LIFETIME_MS, TESTER_GRANT]).toEqual([3_600_000, { plan: "solo", days: 14 }]);
    for (const part of ["interval '1 hour'", `interval '${TESTER_GRANT.days * 24} hours'`, `granted_plan = '${TESTER_GRANT.plan}'`,
      `('${ENTITLED_PLAN_STATUSES.join("', '")}')`]) expect(def).toContain(part);
  });

  it("reads a code however it is typed, and accepts no character that is not in the alphabet", () => {
    const code = newCode();
    for (const typed of [code, grouped(code), code.match(/.{4}/g)!.join("\u2013"), ` ${code} `]) expect(testerCodeSchema.parse(typed)).toBe(code);
    for (const c of "IO01!é") expect(testerCodeSchema.safeParse(c + code.slice(1)).success, c).toBe(false);
    for (const c of TESTER_CODE_ALPHABET) expect(testerCodeSchema.safeParse(c + code.slice(1)).success, c).toBe(true);
    expect([new Set(TESTER_CODE_ALPHABET).size, TESTER_CODE_LENGTH]).toEqual([32, 16]);
  });
});
