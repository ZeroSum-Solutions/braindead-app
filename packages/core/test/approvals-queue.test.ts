// approvals.md A-11, A-17: the approvals queue reads under zs_runtime.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { approvalViewSchema, type ApprovalView, type ListApprovalsQuery } from "@zs/contracts";
import { agentActorId, createSession, derivedId, seatActorId } from "../src/index.js";
import { DAY, HOUR, expectErr, openTwoTenant, uid } from "./edge-helpers.js";

const START = Date.parse("2026-10-19T08:00:00.000Z"), AT = new Date(START);
let env: Awaited<ReturnType<typeof openTwoTenant>>, m: Awaited<ReturnType<typeof env.members>>;
type Row = { tenant?: string; by?: string; at?: number; expires?: number; type?: string; target?: [string, string]; payload?: object };
/** One stored request; the service role writes it, so its times can lie anywhere around the clock. */
const put = async (r: Row = {}) => {
  const id = uid(), at = r.at ?? START - HOUR;
  await env.exec(`INSERT INTO approvals (tenant_id,id,action_type,target_type,target_id,payload,summary,requested_by,requested_at,expires_at)
    VALUES ($1,$2,$3,$4,$5,$6,'Queue row',$7,$8,$9)`, [r.tenant ?? env.a, id, r.type ?? "booking.create", r.target?.[0] ?? "booking",
    r.target?.[1] ?? uid(), JSON.stringify(r.payload ?? {}), r.by ?? m.staff.userId, new Date(at), new Date(r.expires ?? at + 7 * DAY)]);
  return id;
};
const decide = (id: string, status: "approved" | "rejected") => env.exec(
  "UPDATE approvals SET status=$2,decided_by=$3,decided_at=$4 WHERE id=$1", [id, status, m.owner.userId, AT]);
const list = (s = m.o(), q: Partial<ListApprovalsQuery> = {}) => s.listApprovals({ status: "pending", ...q });
const ids = (p: { items: ApprovalView[] }) => p.items.map((i) => i.id);
const find = async (id: string, s = m.o()) => (await list(s, { limit: 100 })).items.find((i) => i.id === id);
const contact = async (email: string, displayName: string | null = "Mara Quill") =>
  (await m.o().upsertContact({ displayName, email }, uid())).result.contact.id;
const emailOf = async (memberId: string) =>
  (await env.one<{ email: string }>("SELECT email FROM tenant_members WHERE id=$1", [memberId])).email;

beforeAll(async () => { env = await openTwoTenant(START); m = await env.members(); });
afterAll(() => env?.close());
beforeEach(async () => { env.clk.now = START; await env.exec("DELETE FROM approvals"); });

describe("status=pending is what can still be decided (A-11)", () => {
  it("fills the first page past a full page of expired requests and walks the cursor to the end", async () => {
    // Newest first, all five expired rows come before every live one.
    const dead: string[] = [], live: string[] = [];
    for (let i = 0; i < 5; i += 1) dead[i] = await put({ at: START - (i + 1) * 60_000, expires: START - i * 1000 });
    for (let i = 0; i < 5; i += 1) live[i] = await put({ at: START - DAY - i * 60_000 });
    const p1 = await list(m.o(), { limit: 2 }), p2 = await list(m.o(), { limit: 2, cursor: p1.nextCursor! });
    const p3 = await list(m.o(), { limit: 2, cursor: p2.nextCursor! });
    expect([ids(p1), ids(p2), ids(p3), p3.nextCursor]).toEqual([live.slice(0, 2), live.slice(2, 4), live.slice(4), null]);
    expect(p1.items.every((i) => i.standing === "pending")).toBe(true);
    expect([p1.nextOffset, ids(await list(m.o(), { limit: 2, offset: 2 }))]).toEqual([2, live.slice(2, 4)]);
    expect(await m.o().countApprovals()).toEqual({ pending: 5 });
    // Without a status the history still shows expired requests, and says so.
    const all = await m.o().listApprovals({ limit: 5 });
    expect([ids(all), all.items.map((i) => [i.status, i.standing])]).toEqual([dead, dead.map(() => ["pending", "expired"])]);
  });

  it("pages requests made at the same instant once each, and counts past one page", async () => {
    const all: string[] = [], seen: string[] = [];
    for (let i = 0; i < 55; i += 1) all[i] = await put();
    for (let cursor: string | null | undefined; cursor !== null;) {
      const next = await list(m.o(), { limit: 20, ...(cursor ? { cursor } : {}) });
      seen.splice(seen.length, 0, ...ids(next)); cursor = next.nextCursor;
    }
    expect([seen, await m.o().countApprovals()]).toEqual([all.sort(), { pending: 55 }]);
  });

  it("drops a request at the instant it expires, also between two pages", async () => {
    const first = await put({ at: START - 1000 }), dies = await put({ at: START - 2000, expires: START + 1000 });
    const last = await put({ at: START - 3000 });
    env.clk.now = START + 999;
    const p1 = await list(m.o(), { limit: 1 });
    expect([ids(p1), await m.o().countApprovals()]).toEqual([[first], { pending: 3 }]);
    env.clk.now = START + 1000;
    expect([(await m.o().getApproval(dies)).standing, ids(await list(m.o(), { limit: 1, cursor: p1.nextCursor! })),
      await m.o().countApprovals()]).toEqual(["expired", [last], { pending: 2 }]);
    await expectErr(m.o().approveApproval(dies, {}, uid()), "Conflict", "approval_expired");
  });

  it("reads the clock once it has a connection: what expired during the wait is not listed or counted", async () => {
    const dies = await put({ expires: START + 1000 }), stays = await put(), { db } = env.deps();
    const waits = createSession({ ...env.deps(), db: { ...db, tenant: (...a: Parameters<typeof db.tenant>) => {
      env.clk.now = START + 1000;
      return db.tenant(...a);
    } } as typeof db }, { tenantId: env.a, actorId: m.owner.userId });
    const seen: unknown[] = [];
    for (const read of [async () => ids(await list(waits)), async () => (await waits.countApprovals()).pending,
      async () => (await waits.getApproval(dies)).standing]) {
      env.clk.now = START;
      seen[seen.length] = await read();
    }
    expect(seen).toEqual([[stays], 1, "expired"]);
  });

  it("leaves decided requests out and keeps every other status the stored one", async () => {
    const [open, yes, no] = [await put(), await put({ expires: START - 1 }), await put()];
    await decide(yes, "approved"); await decide(no, "rejected");
    const by = async (status: ListApprovalsQuery["status"]) => (await m.o().listApprovals({ status })).items.map((i) => [i.id, i.standing]);
    expect([await by("pending"), await by("approved"), await by("rejected"), await by("revoked"), await m.o().countApprovals()])
      .toEqual([[[open, "pending"]], [[yes, "expired"]], [[no, "rejected"]], [], { pending: 1 }]);
  });
});

describe("who sees what (A-11)", () => {
  it("shows staff only their own requests, in the list, the count and one record; tenant B sees none", async () => {
    const mine = await put(), other = await put({ by: m.owner.userId }), agent = await put({ by: agentActorId(env.a) });
    const theirs = await put({ tenant: env.b, by: m.ownerB.userId });
    expect(ids(await list()).sort()).toEqual([mine, other, agent].sort());
    expect([ids(await list(m.s())), ids(await list(m.ob()))]).toEqual([[mine], [theirs]]);
    expect([await m.o().countApprovals(), await m.s().countApprovals(), await m.ob().countApprovals()])
      .toEqual([{ pending: 3 }, { pending: 1 }, { pending: 1 }]);
    for (const [s, id] of [[m.s(), other], [m.s(), agent], [m.o(), theirs]] as const) await expectErr(s.getApproval(id), "NotFound");
    await expectErr(env.session(uid()).countApprovals(), "TenantDenied");
  });
});

describe("what a card needs (A-12, A-16, A-17)", () => {
  it("names the recipient beside the bound address, which a later change of address does not move", async () => {
    const id = await contact("mara@example.com");
    const reply = (await m.s().draftReply({ contactId: id, subject: "Your ring", body: "It is ready." }, uid())).result.id;
    await env.exec("UPDATE crm_contacts SET normalized_email='moved@example.com', display_name='Mara Q. Vale' WHERE id=$1", [id]);
    const [card] = (await list()).items;
    expect(card).toMatchObject({
      actionType: "inbox.reply.send", target: { type: "inbox_reply", id: reply }, contact: { id, displayName: "Mara Q. Vale" },
      send: { contactId: id, channel: "email", destination: "mara@example.com", subject: "Your ring", body: "It is ready." },
      requester: { kind: "person", memberId: m.staff.memberId, role: "staff", email: await emailOf(m.staff.memberId) },
    });
    expect(await m.s().getApproval(card!.id)).toEqual(card);
  });

  it("names the contact an action targets and every kind of requester, and null for one who left", async () => {
    const id = await contact("noor@example.com", "Noor Haddad"), left = await env.addMember(env.a, "staff");
    const target: [string, string] = ["contact", id], payload = { contactId: id, resultId: uid() };
    const found = await put({ type: "contact.profile.apply", target, payload, by: derivedId(env.a, "enrichment", "actor") });
    const agent = await put({ by: agentActorId(env.a) }), gone = await put({ by: left.userId });
    const seat = await put({ by: seatActorId(env.a, "assistant") });
    await env.exec("DELETE FROM tenant_members WHERE id=$1", [left.memberId]);
    expect(await find(found)).toMatchObject({ contact: { id, displayName: "Noor Haddad" }, payload, send: null,
      requester: { kind: "system", name: "enrichment" } });
    expect(await find(agent)).toMatchObject({ contact: null, requester: { kind: "agent", agent: "inquiry_followup" } });
    expect(approvalViewSchema.parse(await find(seat))).toMatchObject({ contact: null, requester: { kind: "seat", seat: "assistant" } });
    expect(await find(gone)).toMatchObject({ requester: { kind: "person", memberId: null, role: null, email: null } });
  });

  it("names only a contact target, one with no name too, and who asked rather than who decided", async () => {
    const id = await contact("nameless@example.com", null), staff = { kind: "person", memberId: m.staff.memberId };
    const [nameless, sameId] = [await put({ target: ["contact", id] }), await put({ target: ["booking", id] })];
    await decide(nameless, "approved");
    expect(await m.o().getApproval(nameless)).toMatchObject({ contact: { id, displayName: null }, requester: staff });
    expect(await find(sameId)).toMatchObject({ contact: null, requester: staff });
  });

  it("never names another tenant's contact or member", async () => {
    const theirs = (await m.ob().upsertContact({ displayName: "Tenant B customer", email: "b@example.com" }, uid())).result.contact.id;
    const id = await put({ target: ["contact", theirs], by: m.ownerB.userId });
    expect(await find(id)).toMatchObject({ contact: null, requester: { kind: "person", memberId: null, role: null, email: null } });
  });

  it("leaves the contact and the requester out of an action result, which is stored for good", async () => {
    const target = { type: "contact", id: await contact("ada@example.com", "Ada Private") };
    const action = { actionType: "booking.create", target, payload: {} };
    const made = await m.s().requestApproval({ action, summary: "Book" }, uid()), no = await m.o().rejectApproval(made.result.id, {}, uid());
    for (const { result } of [made, no]) for (const key of ["contact", "requester"]) expect(result).not.toHaveProperty(key);
    const stored = JSON.stringify(await env.rows("SELECT result FROM actions WHERE target->>'id'=$1", [made.result.id]));
    expect(stored).toContain(made.result.id);
    for (const secret of ["Ada Private", await emailOf(m.staff.memberId)]) expect(stored).not.toContain(secret);
    expect(await m.o().getApproval(made.result.id)).toMatchObject({ contact: { displayName: "Ada Private" }, requester: { kind: "person" } });
  });
});
