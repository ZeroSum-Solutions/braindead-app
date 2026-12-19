// Missed-call text-back (docs/requirements/twilio.md T-10..T-14): signed fixtures only.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  approvalForAction, approvalsFromRecords, assignVoiceNumber, createDeliveryWorker,
  createFakeProvider, creditWallet, type FakeProvider,
} from "@zs/core";
import {
  clock, createApiHarness, NOW, PREVIOUS_TWILIO_AUTH_TOKEN, TWILIO_ACCOUNT_SID,
  TWILIO_AUTH_TOKEN, TWILIO_WEBHOOK_BASE_URL, UNSUBSCRIBE_SECRET, type ApiHarness,
} from "./helpers.js";
import { newSid, phoneSeq, rows, seedSmsNumbers, svc, twilioPost } from "./setup/t11-helpers.js";

const [NUMBER_A, NUMBER_B, FORWARD] = ["+15555550100", "+15555550101", "+15555550199"];
const BOOKING_URL = "https://book.haldenrowe.example/reserve";
const DISCLOSURE = "Halden & Rowe: press 1 to get our booking link by text. We will send one text. Reply STOP to opt out.";
const nextCaller = phoneSeq("+155555502", 10);
let h: ApiHarness, provider: FakeProvider;
const [tA, tB] = [() => h.a.tenantId, () => h.b.tenantId];
const post = (
  tid: string, suffix: string, fields: Record<string, string>,
  opts: { token?: string; unsigned?: boolean; harness?: ApiHarness } = {},
) => twilioPost(opts.harness ?? h, `/webhooks/twilio/voice/${tid}${suffix}`,
  new URLSearchParams({ AccountSid: TWILIO_ACCOUNT_SID, ...fields }), opts);
const incoming = (tid: string, sid: string, from: string, to = NUMBER_A) => post(tid, "", { CallSid: sid, From: from, To: to });
const dialed = (tid: string, sid: string, status: string) => post(tid, "/dial", { CallSid: sid, DialCallStatus: status });
const pressed = (tid: string, sid: string, digits: string, v = "v1") => post(tid, `/gather?v=${v}`, { CallSid: sid, Digits: digits });
const recorded = (tid: string, sid: string, extra: Record<string, string> = {}) =>
  post(tid, "/recording", { CallSid: sid, RecordingSid: newSid("RE"), RecordingStatus: "completed", RecordingDuration: "12", ...extra });
async function missedCall(from = nextCaller(), tid = tA(), status = "no-answer") {
  const callSid = newSid("CA");
  await incoming(tid, callSid, from, tid === tA() ? NUMBER_A : NUMBER_B);
  return { callSid, from, dial: await dialed(tid, callSid, status) };
}
const qt = <T = Record<string, unknown>>(tid: string, sql: string, params: unknown[] = []) =>
  h.database.db.tenant(tid, async (tx) => (await tx.query(sql, params)).rows as T[]);
const count = async (table: string, tid = tA()) =>
  Number((await qt<{ n: string }>(tid, `SELECT count(*) AS n FROM ${table} WHERE tenant_id=$1`, [tid]))[0]!.n);
const makeWorker = () => createDeliveryWorker({
  service: (w) => h.fixture.service(w), providers: { email: provider, sms: provider },
  approvals: approvalsFromRecords(approvalForAction, clock), clock, generateId: randomUUID,
  config: {
    workerId: "voice-test", leaseMs: 60_000, providerTimeoutMs: 5_000, maxAttempts: 4, backoffBaseMs: 1_000,
    backoffMaxMs: 60_000, dedupeMarginMs: 60_000, pricing: { currency: "usd", email: 2, smsSegment: 3 },
    unsubscribe: { secret: UNSUBSCRIBE_SECRET, baseUrl: "https://api.example.test/public/v1/unsubscribe" },
  },
});

beforeAll(async () => {
  h = await createApiHarness({ twilioWebhook: { tokens: { current: TWILIO_AUTH_TOKEN, previous: PREVIOUS_TWILIO_AUTH_TOKEN } } });
  provider = createFakeProvider({ clock });
  await seedSmsNumbers(h, NUMBER_A, NUMBER_B);
  await h.fixture.service(async (tx) => {
    await tx.query("UPDATE tenants SET name='Halden & Rowe' WHERE tenant_id=$1", [tA()]);
    await assignVoiceNumber(tx, {
      tenantId: tA(), forwardTo: FORWARD, bookingUrl: BOOKING_URL, textbackEnabled: true,
      disclosure: { version: "v1", text: DISCLOSURE }, now: new Date(NOW),
    });
    await assignVoiceNumber(tx, { tenantId: tB(), forwardTo: FORWARD, now: new Date(NOW) });
    await creditWallet(tx, {
      tenantId: tA(), ledgerId: randomUUID(), amount: 1000, idempotencyKey: `credit:${randomUUID()}`, now: new Date(NOW),
    });
  });
});
afterAll(async () => h.close());

describe("signature, shape, dial result (T-10, T-11)", () => {
  it("dials with action URL when on, without when off; rejects bad auth/CallSid/To; handles dial outcomes", async () => {
    const ok = await incoming(tA(), newSid("CA"), nextCaller());
    const dialUrl = `${TWILIO_WEBHOOK_BASE_URL}/webhooks/twilio/voice/${tA()}/dial`;
    expect([ok.status, ok.text.includes(`<Dial timeout="20" action="${dialUrl}">${FORWARD}</Dial>`)]).toEqual([200, true]);
    const before = await count("voice_calls");
    const fields = { CallSid: newSid("CA"), From: nextCaller(), To: NUMBER_A };
    expect([(await post(tA(), "", fields, { token: "f".repeat(32) })).status, (await post(tA(), "", fields, { unsigned: true })).status,
      (await incoming(tA(), "CA123", nextCaller())).status]).toEqual([401, 401, 400]);
    expect((await incoming(tA(), newSid("CA"), nextCaller(), "+15555550177")).text).toContain("<Hangup/>");
    expect(await count("voice_calls")).toBe(before);
    const off = (await post(tB(), "", { CallSid: newSid("CA"), From: nextCaller(), To: NUMBER_B })).text;
    expect([off.includes(`<Dial timeout="20">${FORWARD}</Dial>`), off.includes("action=")]).toEqual([true, false]);

    const { callSid, dial } = await missedCall();
    expect(dial.text).toMatch(/<Gather.*press 1 to get our booking link by text.*<Record/s);
    expect((await dialed(tA(), callSid, "no-answer")).text).toBe(dial.text);
    expect(await qt(tA(), "SELECT 1 FROM actions WHERE tenant_id=$1 AND idempotency_key=$2",
      [tA(), `twilio-voice:${callSid}:dial`])).toHaveLength(1);
    for (const st of ["completed", "canceled"]) {
      const done = (await missedCall(nextCaller(), tA(), st)).dial.text;
      expect([done.includes("<Hangup/>"), done.includes("<Gather")]).toEqual([true, false]);
    }
    const sup = nextCaller();
    await svc(h, "INSERT INTO suppressions (tenant_id,channel,address,reason,source,created_at) VALUES ($1,'sms',$2,'stop','test:seed',$3)",
      [tA(), sup, NOW]);
    const sd = (await missedCall(sup)).dial.text;
    expect([sd.includes("<Gather"), sd.includes("<Record")]).toEqual([false, true]);
    const rep = nextCaller();
    expect([(await missedCall(rep)).dial.text.includes("<Gather"), (await missedCall(rep)).dial.text.includes("<Gather")])
      .toEqual([true, false]);
  });
});

describe("opt-in, voicemail, isolation, replays & races (T-12..T-14)", () => {
  it("records opt-in once, sends booking link, ignores bad digits/version/denial, blocks STOP, files voicemail", async () => {
    const { callSid, from } = await missedCall();
    expect([(await pressed(tA(), callSid, "1")).text.includes("on its way"), (await pressed(tA(), callSid, "1")).status])
      .toEqual([true, 200]);
    const contacts = await qt<{ id: string }>(tA(), "SELECT id FROM crm_contacts WHERE tenant_id=$1 AND e164_phone=$2", [tA(), from]);
    expect(contacts).toHaveLength(1);
    expect(await qt(tA(), "SELECT status, source FROM crm_contact_consent WHERE tenant_id=$1 AND contact_id=$2 AND channel='sms'",
      [tA(), contacts[0]!.id])).toEqual([{ status: "granted", source: `twilio-voice:${callSid}` }]);
    expect(await qt(tA(), "SELECT disclosure_text, disclosure_version FROM voice_textback_consents WHERE tenant_id=$1 AND call_sid=$2",
      [tA(), callSid])).toEqual([{ disclosure_text: DISCLOSURE, disclosure_version: "v1" }]);
    expect(await qt(tA(), "SELECT 1 FROM outbox WHERE tenant_id=$1 AND payload->>'contactId'=$2", [tA(), contacts[0]!.id])).toHaveLength(1);
    const to = (p: string) => provider.delivered.filter((d) => JSON.stringify(d.request).includes(p));
    await makeWorker().runOnce();
    expect([to(from).length, JSON.stringify(to(from)[0]!.request).includes(BOOKING_URL)]).toEqual([1, true]);
    await makeWorker().runOnce();
    expect(to(from)).toHaveLength(1);

    for (const [digits, ver] of [["2", "v1"], ["", "v1"], ["1", "v9"]] as const) {
      const [m, cBefore] = [await missedCall(), await count("voice_textback_consents")];
      expect((await pressed(tA(), m.callSid, digits, ver)).text).not.toContain("on its way");
      expect(await count("voice_textback_consents")).toBe(cBefore);
    }
    const [denied, cid] = [await missedCall(), randomUUID()];
    await svc(h, "INSERT INTO crm_contacts (tenant_id,id,display_name,e164_phone,created_at,updated_at) VALUES ($1,$2,'Guest',$3,$4,$4)",
      [tA(), cid, denied.from, NOW]);
    await svc(h, `INSERT INTO crm_contact_consent (tenant_id,contact_id,channel,status,source,recorded_at)
      VALUES ($1,$2,'sms','denied','t',$3)`,
      [tA(), cid, NOW]);
    expect((await pressed(tA(), denied.callSid, "1")).text).not.toContain("on its way");
    expect(await qt(tA(), "SELECT 1 FROM voice_textback_consents WHERE tenant_id=$1 AND call_sid=$2", [tA(), denied.callSid]))
      .toHaveLength(0);

    const stopped = await missedCall();
    await pressed(tA(), stopped.callSid, "1");
    await svc(h, "INSERT INTO suppressions (tenant_id,channel,address,reason,source,created_at) VALUES ($1,'sms',$2,'stop','test:in',$3)",
      [tA(), stopped.from, NOW]);
    await makeWorker().runOnce();
    expect(to(stopped.from)).toHaveLength(0);
    expect(await rows(h, `SELECT d.status, d.final_reason FROM message_deliveries d
      JOIN crm_contacts c ON c.tenant_id=d.tenant_id AND c.id=d.contact_id
      WHERE d.tenant_id=$1 AND c.e164_phone=$2`, [tA(), stopped.from])).toEqual([{ status: "blocked", final_reason: "suppressed" }]);

    expect([(await recorded(tA(), callSid)).status, (await recorded(tA(), callSid, { RecordingSid: newSid("RE") })).status])
      .toEqual([200, 200]);
    expect(await qt(tA(), "SELECT caller_e164, duration_seconds, status FROM voicemails WHERE tenant_id=$1 AND call_sid=$2",
      [tA(), callSid])).toEqual([{ caller_e164: from, duration_seconds: 12, status: "new" }]);
    const other = await missedCall();
    await recorded(tA(), other.callSid, { RecordingStatus: "failed" });
    await recorded(tA(), other.callSid, { RecordingDuration: "0" });
    expect(await qt(tA(), "SELECT 1 FROM voicemails WHERE tenant_id=$1 AND call_sid=$2", [tA(), other.callSid])).toHaveLength(0);
    expect((await post(tA(), "/recording?step=done", { CallSid: other.callSid })).text).toContain("<Hangup/>");
  });

  it("isolates 5 voice tables under RLS, ignores foreign CallSid, replays after edit, races dial, handles limiter error", async () => {
    const { callSid } = await missedCall();
    await pressed(tA(), callSid, "1");
    await recorded(tA(), callSid);
    for (const tbl of ["voice_calls", "voice_textback_consents", "voicemails", "voice_numbers", "voice_textback_disclosures"])
      expect(await qt(tB(), `SELECT * FROM ${tbl} WHERE tenant_id=$1`, [tA()]), tbl).toEqual([]);
    const countsB = () => Promise.all(["voice_calls", "voice_textback_consents", "voicemails"].map((t) => count(t, tB())));
    const before = await countsB();
    await dialed(tB(), callSid, "no-answer");
    await pressed(tB(), callSid, "1");
    await recorded(tB(), callSid);
    expect(await countsB()).toEqual(before);

    const replaySid = newSid("CA");
    const first = await incoming(tA(), replaySid, nextCaller());
    await svc(h, "UPDATE voice_numbers SET forward_to_e164='+15555550188', ring_seconds=30 WHERE tenant_id=$1", [tA()]);
    try { expect((await incoming(tA(), replaySid, nextCaller())).text).toBe(first.text); }
    finally { await svc(h, "UPDATE voice_numbers SET forward_to_e164=$2, ring_seconds=20 WHERE tenant_id=$1", [tA(), FORWARD]); }

    const setup = async (take: () => Promise<{ ok: true }>) => {
      const h2 = await createApiHarness({ twilioWebhook: { limiter: { take } } });
      await seedSmsNumbers(h2, NUMBER_A);
      await h2.fixture.service((tx) => assignVoiceNumber(tx, {
        tenantId: h2.a.tenantId, forwardTo: FORWARD, bookingUrl: BOOKING_URL,
        textbackEnabled: true, disclosure: { version: "v1", text: DISCLOSURE }, now: new Date(NOW),
      }));
      return h2;
    };
    let takes = 0;
    const racing = await setup(async () => { takes += 1; return { ok: true as const }; });
    try {
      const sid = newSid("CA");
      await post(racing.a.tenantId, "", { CallSid: sid, From: nextCaller(), To: NUMBER_A }, { harness: racing });
      const [one, two] = await Promise.all([
        post(racing.a.tenantId, "/dial", { CallSid: sid, DialCallStatus: "no-answer" }, { harness: racing }),
        post(racing.a.tenantId, "/dial", { CallSid: sid, DialCallStatus: "no-answer" }, { harness: racing }),
      ]);
      expect([one.text, takes]).toEqual([two.text, 2]);
    } finally { await racing.close(); }

    const broken = await setup(async () => { throw new Error("limiter down"); });
    try {
      const sid = newSid("CA");
      await post(broken.a.tenantId, "", { CallSid: sid, From: nextCaller(), To: NUMBER_A }, { harness: broken });
      const t = (await post(broken.a.tenantId, "/dial", { CallSid: sid, DialCallStatus: "no-answer" }, { harness: broken })).text;
      expect([t.includes("<Say>"), t.includes("<Hangup/>"), t.includes("<Gather"), t.includes("<Record")])
        .toEqual([true, true, false, false]);
    } finally { await broken.close(); }
  });
});
