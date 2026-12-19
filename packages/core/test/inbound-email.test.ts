// Inbound email slice 1 (IE-3, IE-4, IE-9, IE-17, IE-24, IE-32) under zs_runtime.
import { randomInt, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { INBOUND_ADMISSION_LIMIT, INBOUND_EMAIL_RECEIVE_ACTION, NotFound } from "@zs/contracts";
import { createInboundEmailSession, inboundEmailActorId } from "../src/edge/inbound-email-session.js";
import { ACTION_PERMISSIONS } from "../src/edge/session.js";
import { createTokenReads } from "../src/automation/hub.js";
import { getThread, listThreads } from "../src/reads/inbox.js";
import {
  collapseByTenant, inboundEmailEventSchema, inboundSenderKey, inboundSubject, routeRecipients, senderAddress, type InboundEmailEvent,
} from "../src/index.js";
import { createTestEnv, DAY_MS, type TestEnv } from "./kit.js";

const DOMAIN = "reply.example.test", MEMBER = { includeEmail: true } as const, B32 = "abcdefghijklmnopqrstuvwxyz234567";
const rHandle = () => Array.from({ length: 16 }, () => B32[randomInt(0, 32)]).join("");
const eid = (e: { type: string; id?: string; reply?: { id: string } }) => e.reply?.id ?? e.id;
let env: TestEnv, hA: string, addrA: string, hB: string, ownerA: string;

const inbound = () => createInboundEmailSession(env.deps(), { domain: DOMAIN });
const ev = (data: Partial<InboundEmailEvent["data"]> = {}): InboundEmailEvent => inboundEmailEventSchema.parse({
  type: "email.received", created_at: new Date(env.getNow()).toISOString(),
  data: { email_id: `em_${randomUUID()}`, from: "Pat Doe <Pat@Example.COM>", to: [], subject: "Hello", ...data },
});
const rows = (t: string, peid?: string) => env.rows<{
  id: string; address_id: string; reply_ref: string | null; from_address: string; subject: string | null;
  status: string; kind: string; body_state: string; received_at: Date; sender_key: string;
}>(`SELECT id, address_id, reply_ref, from_address, subject, status, kind, body_state, received_at, sender_key
      FROM inbound_emails WHERE tenant_id=$1 ${peid ? "AND provider_email_id=$2" : ""}`, peid ? [t, peid] : [t]);
const events = (t: string, id: string) => env.rows<{ payload: unknown }>(
  "SELECT payload FROM outbox WHERE tenant_id=$1 AND event_type='inbound.email.received' AND payload->>'inboundEmailId'=$2", [t, id]);
const addAddr = async (t: string, status: "retiring" | "disabled") => {
  const handle = rHandle(), id = randomUUID(), n = env.getNow(), isRet = status === "retiring";
  await env.service((tx) => tx.query("INSERT INTO inbound_email_addresses (tenant_id,id,handle,status,retire_after,disabled_at,created_at) "
    + "VALUES ($1,$2,$3,$4,$5,$6,$7)", [t, id, handle, status, isRet ? new Date(n + 90 * DAY_MS) : null, isRet ? null : new Date(n),
    new Date(n)]));
  return { handle, id };
};
const flooded = async (name: string, fill: number) => {
  const id = randomUUID();
  await env.service((tx) => tx.query("INSERT INTO tenants (tenant_id,name) VALUES ($1,$2)", [id, name]));
  const a = await env.one<{ id: string; handle: string }>("SELECT id, handle FROM inbound_email_addresses WHERE tenant_id=$1", [id]);
  await env.database.db.tenant(id, (tx) => tx.query(
    "INSERT INTO inbound_emails (tenant_id,id,address_id,provider,provider_email_id,from_address,received_at,sender_key,created_at) "
    + "SELECT $1, gen_random_uuid(), $2, 'resend', $5 || n, 'flood@example.com', $3, gen_random_uuid(), $3 "
    + "FROM generate_series(1, $4::int) n", [id, a.id, new Date(env.getNow() - 60_000), fill, `${name}-`]));
  return { id, handle: a.handle };
};

beforeAll(async () => {
  env = await createTestEnv("2026-11-22T08:00:00.000Z");
  const act = (t: string) => env.one<{ id: string; handle: string }>(
    "SELECT id, handle FROM inbound_email_addresses WHERE tenant_id=$1 AND status='active'", [t]);
  ({ id: addrA, handle: hA } = await act(env.a));
  ({ handle: hB } = await act(env.b));
  ownerA = (await env.addMember(env.a, "owner")).userId;
});
afterAll(async () => { await env?.close(); });

describe("inbound email (IE-3, IE-9, IE-17, IE-24, IE-32)", () => {
  it("routes recipients, rejects bad/over-50/received_for, collapses by tenant, cleans sender/subject", () => {
    const h = "abcdefghijklmnop", ref = "qrstuvwxyz234567", z = "zzzzzzzzzzzzzzzz";
    expect(routeRecipients(ev({ to: ["x@else.test", `Desk <${h.toUpperCase()}@REPLY.EXAMPLE.TEST>`],
      cc: [`${h}+${ref}@${DOMAIN}`], bcc: [`${z}@${DOMAIN}`] }), DOMAIN).recipients)
      .toEqual([{ handle: h, replyRef: null }, { handle: h, replyRef: ref }, { handle: z, replyRef: null }]);
    expect(routeRecipients(ev({ to: [`${h}x@${DOMAIN}`, `${h}+short@${DOMAIN}`, `${h}@other.test`, `${h}@x.${DOMAIN}`,
      "bad", `${h}1@${DOMAIN}`] }), DOMAIN).recipients).toEqual([]);
    const fill = Array.from({ length: 50 }, (_, i) => `x${i}@else.test`);
    expect([routeRecipients(ev({ to: fill, bcc: [`${h}@${DOMAIN}`] }), DOMAIN).recipients.length,
      routeRecipients(ev({ to: fill.slice(1), bcc: [`${h}@${DOMAIN}`] }), DOMAIN).recipients.length]).toEqual([0, 1]);
    expect(routeRecipients(ev({ received_for: [`${h}@${DOMAIN}`, `${h}@${DOMAIN.toUpperCase()}`, "x@other.test"] }), DOMAIN))
      .toEqual({ recipients: [], receivedForUnrouted: 1 });
    expect(routeRecipients(ev({ to: [`Hub <${h}@${DOMAIN}>`], received_for: [`${h}@${DOMAIN}`, `bbbbbbbbbbbbbbbb@${DOMAIN}`] }), DOMAIN)
      .receivedForUnrouted).toBe(1);
    const p = { tenantId: "t1", recipient: { handle: "a", replyRef: null } };
    const r = { tenantId: "t1", recipient: { handle: "a", replyRef: "r" } };
    const o = { tenantId: "t2", recipient: { handle: "c", replyRef: null } };
    expect(collapseByTenant([p, { tenantId: "t1", recipient: { handle: "b", replyRef: null } }, o])).toEqual([p, o]);
    expect(collapseByTenant([p, r, o, { ...r, recipient: { handle: "b", replyRef: "s" } }])).toEqual([r, o]);
    expect(["Pat <Pat@Example.COM>", "  weird\u0007 sender ", "<>", "we\u0085ird\u202e sender", "Pat <pat\u0085@example.com>",
      "Pat <pat@example.com>\u202e", "Pat <pat@exa\u2028mple.com>", null, 42].map(senderAddress))
      .toEqual(["pat@example.com", "weird sender", null, "weird sender", "pat@example.com",
        "pat@example.com", "pat@example.com", null, null]);
    expect(["a\r\nb\u0000c", null, "x\uD800y", "a\u2028b\u2029c", "Invoice \u202egpj.exe\u2069 \u009b", "", "\u0000\u202e"]
      .map(inboundSubject)).toEqual(["a bc", null, "x\uFFFDy", "a b c", "Invoice gpj.exe ", null, null]);
    expect(inboundSubject("😀".repeat(150))!.length).toBe(200);
  });

  it("receives to/cc/bcc, isolates forged To, handles retiring/unrouted/replay/race/rollback/fault isolation", async () => {
    for (const f of ["to", "cc", "bcc"] as const) {
      const m = ev({ [f]: [`${hA}@${DOMAIN}`] });
      expect(await inbound().receive(m)).toMatchObject({ handled: true, tenants: [{ tenantId: env.a, outcome: "received" }] });
      const [row] = await rows(env.a, m.data.email_id);
      expect(row).toMatchObject({ address_id: addrA, reply_ref: null, from_address: "pat@example.com", subject: "Hello",
        status: "received", kind: "unclassified", body_state: "none", received_at: new Date(env.getNow()),
        sender_key: inboundSenderKey(env.a, "pat@example.com") });
      expect(await events(env.a, row!.id)).toEqual([{ payload: { inboundEmailId: row!.id } }]);
    }
    const forged = ev({ to: [`${hA}@${DOMAIN}`, `${hB}@${DOMAIN}`] }), out = await inbound().receive(forged);
    expect(out.handled && out.tenants.map((t) => t.tenantId).sort()).toEqual([env.a, env.b].sort());
    const [[rA], [rB]] = [await rows(env.a, forged.data.email_id), await rows(env.b, forged.data.email_id)];
    expect([rA!.id === rB!.id, rB!.sender_key]).toEqual([false, inboundSenderKey(env.b, "pat@example.com")]);
    const ownerB = (await env.addMember(env.b, "owner")).userId;
    expect((await env.session(env.b, ownerB).getThread(`e_${rB!.sender_key}`, MEMBER)).entries.map(eid)).toContain(rB!.id);
    await expect(env.session(env.a, ownerA).getThread(`e_${rB!.sender_key}`, MEMBER)).rejects.toBeInstanceOf(NotFound);

    const ret = await addAddr(env.a, "retiring"), ref = rHandle();
    const mRef = ev({ to: [`${hA}@${DOMAIN}`], cc: [`${ret.handle}+${ref}@${DOMAIN}`] });
    await inbound().receive(mRef);
    expect(await rows(env.a, mRef.data.email_id)).toMatchObject([{ address_id: ret.id, reply_ref: ref }]);
    const mPlain = ev({ to: [`${hA}@${DOMAIN}`], cc: [`${ret.handle}@${DOMAIN}`] });
    await inbound().receive(mPlain);
    expect(await rows(env.a, mPlain.data.email_id)).toMatchObject([{ address_id: addrA, reply_ref: null }]);

    const dis = await addAddr(env.a, "disabled"), before = (await rows(env.a)).length;
    for (const d of [{ to: [`${rHandle()}@${DOMAIN}`] }, { to: [`${dis.handle}@${DOMAIN}`] },
      { to: [`${hA}-x@${DOMAIN}`] }, { to: ["desk@biz.test"], received_for: [`${hA}@${DOMAIN}`] }])
      expect(await inbound().receive(ev(d))).toMatchObject({ handled: false, reason: "unrouted" });
    expect(await inbound().receive(ev({ received_for: [`${hA}@${DOMAIN}`] })))
      .toEqual({ handled: false, reason: "unrouted", receivedForUnrouted: 1 });
    expect(await rows(env.a)).toHaveLength(before);
    const bad = ev({ to: [`${hA}@${DOMAIN}`], from: "<>" });
    expect(await inbound().receive(bad)).toEqual({ handled: false, reason: "malformed_event" });
    expect(await rows(env.a, bad.data.email_id)).toEqual([]);

    const msg = ev({ to: [`${hA}@${DOMAIN}`] }), first = await inbound().receive(msg);
    env.advance(60_000);
    expect(await inbound().receive(msg)).toEqual(first);
    expect(await inbound().receive({ ...msg, data: { ...msg.data, subject: "Changed" } }))
      .toMatchObject({ handled: true, tenants: [{ tenantId: env.a, outcome: "already_received" }] });
    expect((await rows(env.a, msg.data.email_id)).map((r) => r.subject)).toEqual(["Hello"]);
    const race = ev({ to: [`${hA}@${DOMAIN}`] });
    const [x1, x2] = await Promise.all([inbound().receive(race), inbound().receive(race)]);
    const raced = await rows(env.a, race.data.email_id);
    expect([x1, raced.length, (await events(env.a, raced[0]!.id)).length]).toEqual([x2, 1, 1]);

    const ob = await env.count("SELECT 1 FROM outbox WHERE tenant_id=$1 AND event_type='inbound.email.received'", [env.a]);
    const withTrig = async (name: string, cond: string, run: () => Promise<void>) => {
      await env.database.pool.query(`CREATE OR REPLACE FUNCTION public.${name}() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF ${cond} THEN RAISE EXCEPTION 'injected failure'; END IF; RETURN NEW; END $$;
        CREATE TRIGGER ${name} BEFORE INSERT ON public.outbox FOR EACH ROW EXECUTE FUNCTION public.${name}();`);
      try { await run(); } finally {
        await env.database.pool.query(`DROP TRIGGER ${name} ON public.outbox; DROP FUNCTION public.${name}();`);
      }
    };
    const mFail = ev({ to: [`${hA}@${DOMAIN}`] });
    await withTrig("test_fail_inbound_event", "NEW.event_type = 'inbound.email.received'",
      () => expect(inbound().receive(mFail)).rejects.toThrow());
    expect([await rows(env.a, mFail.data.email_id),
      await env.count("SELECT 1 FROM actions WHERE tenant_id=$1 AND idempotency_key=$2", [env.a, `email-inbound:${mFail.data.email_id}`]),
      await env.count("SELECT 1 FROM outbox WHERE tenant_id=$1 AND event_type='inbound.email.received'", [env.a])]).toEqual([[], 0, ob]);
    expect(await inbound().receive(mFail)).toMatchObject({ handled: true, tenants: [{ outcome: "received" }] });
    const shared = ev({ to: [`${hA}@${DOMAIN}`, `${hB}@${DOMAIN}`] });
    await withTrig("test_fail_tenant_a", `NEW.tenant_id = '${env.a}'::uuid AND NEW.event_type = 'inbound.email.received'`,
      () => expect(inbound().receive(shared)).rejects.toThrow());
    expect([await rows(env.a, shared.data.email_id), (await rows(env.b, shared.data.email_id)).length]).toEqual([[], 1]);
    const retry = await inbound().receive(shared);
    expect(retry.handled && retry.tenants.map((t) => t.outcome)).toEqual(["received", "received"]);
    expect([ACTION_PERMISSIONS[INBOUND_EMAIL_RECEIVE_ACTION], inboundEmailActorId(env.a) !== inboundEmailActorId(env.b)])
      .toEqual([undefined, true]);
  });

  it("enforces admission cap, last-slot race, read-only receive, and member-only sender threads", async () => {
    const fl = await flooded("Flooded", INBOUND_ADMISSION_LIMIT), blocked = ev({ to: [`${fl.handle}@${DOMAIN}`] });
    expect(await inbound().receive(blocked)).toEqual({
      handled: true, tenants: [{ tenantId: fl.id, outcome: "over_admission" }], receivedForUnrouted: 0 });
    expect(await rows(fl.id, blocked.data.email_id)).toEqual([]);
    const sh = await inbound().receive(ev({ to: [`${fl.handle}@${DOMAIN}`, `${hA}@${DOMAIN}`] }));
    expect(sh.handled && sh.tenants.map((t) => t.outcome).sort()).toEqual(["over_admission", "received"]);
    env.advance(DAY_MS);
    expect(await inbound().receive(blocked)).toMatchObject({ handled: true, tenants: [{ outcome: "received" }] });
    await env.service((tx) => tx.query("DELETE FROM inbound_emails WHERE tenant_id=$1", [fl.id]));

    const rc = await flooded("Racing", INBOUND_ADMISSION_LIMIT - 1);
    const rr = await Promise.all([1, 2].map(() => inbound().receive(ev({ to: [`${rc.handle}@${DOMAIN}`] }))));
    expect(rr.flatMap((o) => (o.handled ? o.tenants.map((t) => t.outcome) : [])).sort()).toEqual(["over_admission", "received"]);
    expect(await rows(rc.id)).toHaveLength(INBOUND_ADMISSION_LIMIT);
    await env.service((tx) => tx.query("DELETE FROM inbound_emails WHERE tenant_id=$1", [rc.id]));

    const lapsed = randomUUID();
    await env.service(async (tx) => {
      await tx.query("INSERT INTO tenants (tenant_id,name) VALUES ($1,'Lapsed')", [lapsed]);
      await tx.query("INSERT INTO tenant_plans (tenant_id,plan,plan_interval,status,read_only_after,created_at,updated_at) "
        + "VALUES ($1,'studio','month','canceled',$2,$2,$2)", [lapsed, new Date(env.getNow() - 60_000)]);
    });
    const { handle } = await env.one<{ handle: string }>("SELECT handle FROM inbound_email_addresses WHERE tenant_id=$1", [lapsed]);
    expect(await inbound().receive(ev({ to: [`${handle}@${DOMAIN}`] })))
      .toMatchObject({ handled: true, tenants: [{ tenantId: lapsed, outcome: "received" }] });

    const member = env.session(env.a, ownerA), sender = `s-${randomUUID().slice(0, 8)}@example.org`;
    const m1 = ev({ to: [`${hA}@${DOMAIN}`], from: `Sam <${sender}>`, subject: "First" });
    env.advance(60_000); await inbound().receive(m1); env.advance(60_000);
    const m2 = ev({ to: [`${hA}@${DOMAIN}`], from: sender, subject: "Second" });
    await inbound().receive(m2);
    const [id1, id2] = [(await rows(env.a, m1.data.email_id))[0]!.id, (await rows(env.a, m2.data.email_id))[0]!.id];
    const tid = `e_${inboundSenderKey(env.a, sender)}`, now = env.getNow();
    expect((await member.listThreads({ limit: 100 }, MEMBER)).items.find((t) => t.id === tid)).toMatchObject({
      kind: "sender", contactId: null, intakeItemId: null, name: sender, email: sender, preview: "Second",
      needsReview: true, needsReply: false, drafts: 0, lastActivityAt: new Date(now).toISOString(),
    });
    expect((await member.getThread(tid, MEMBER)).entries).toMatchObject([
      { type: "email", id: id1, fromAddress: sender, subject: "First", contentPending: true },
      { type: "email", id: id2, fromAddress: sender, subject: "Second", contentPending: true },
    ]);
    const upd = (set: string, p: unknown[]) => env.fixture.a.run((tx) => tx.query(
      `UPDATE inbound_emails SET ${set} WHERE tenant_id=$1 AND id=$2`, p));
    await upd("status='ready', settled_at=$3, kind='message', body_state='full', review='unmatched'", [env.a, id1, new Date(now)]);
    expect((await member.getThread(tid, MEMBER)).entries.map((e) => e.type === "email" && e.contentPending)).toEqual([false, true]);
    await upd("status='dropped', drop_reason='loop', settled_at=$3", [env.a, id2, new Date(now)]);
    expect((await member.getThread(tid, MEMBER)).entries.map(eid)).toEqual([id1]);
    await upd("review='rejected'", [env.a, id1]);
    await expect(member.getThread(tid, MEMBER)).rejects.toBeInstanceOf(NotFound);

    const dup = `d-${randomUUID().slice(0, 8)}@example.org`, ids: string[] = [];
    for (const subject of ["Kept", "Spam", "Copy"]) {
      env.advance(1_000);
      const m = ev({ to: [`${hA}@${DOMAIN}`], from: dup, subject });
      await inbound().receive(m);
      ids.push((await rows(env.a, m.data.email_id))[0]!.id);
    }
    const [kept, spam, copy] = ids as [string, string, string];
    await upd("status='ready', settled_at=$3, body_state='full', review='unmatched', kind='spam'", [env.a, spam, new Date(env.getNow())]);
    await upd("status='ready', settled_at=$3, body_state='full', review='unmatched', kind='message', duplicate_of=$4",
      [env.a, copy, new Date(env.getNow()), kept]);
    expect((await member.getThread(`e_${inboundSenderKey(env.a, dup)}`, MEMBER)).entries.map(eid)).toEqual([kept]);

    await inbound().receive(ev({ to: [`${hA}@${DOMAIN}`], from: "hidden@example.org" }));
    const hid = `e_${inboundSenderKey(env.a, "hidden@example.org")}`;
    await env.database.db.tenant(env.a, async (tx) => {
      expect((await listThreads(tx, env.a, { limit: 100, offset: 0 })).items.every((t) => t.kind !== "sender")).toBe(true);
      await expect(getThread(tx, env.a, hid)).rejects.toBeInstanceOf(NotFound);
    });
    expect((await member.listThreads({ limit: 100 })).items.every((t) => t.kind !== "sender")).toBe(true);
    await expect(member.getThread(hid)).rejects.toBeInstanceOf(NotFound);
    const tokenId = randomUUID();
    await env.service((tx) => tx.query("INSERT INTO automation_tokens (tenant_id,id,name,scopes,created_by,created_at,expires_at) "
      + "VALUES ($1,$2,'reader','{inbox:read}',$3,$4,$5)",
    [env.a, tokenId, ownerA, new Date(env.getNow() - 60_000), new Date(env.getNow() + DAY_MS)]));
    const reads = createTokenReads(env.deps());
    const pr = { tenantId: env.a, tokenId, actorId: ownerA, name: "reader", scopes: ["inbox:read" as const], expiresAt: null };
    expect((await reads.listThreads(pr, { limit: 100 })).items.every((t) => t.kind !== "sender")).toBe(true);
    expect(await reads.getThread(pr, hid).catch((e: unknown) => e)).toMatchObject({ code: "NotFound" });

    const b = env.session(env.b, (await env.addMember(env.b, "owner")).userId);
    await inbound().receive(ev({ to: [`${hA}@${DOMAIN}`], from: "only-a@example.org" }));
    const onlyA = `e_${inboundSenderKey(env.a, "only-a@example.org")}`;
    await expect(b.getThread(onlyA, MEMBER)).rejects.toBeInstanceOf(NotFound);
    expect((await b.listThreads({ limit: 100 }, MEMBER)).items.some((t) => t.id === onlyA)).toBe(false);
  });
});
