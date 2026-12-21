import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  approvalForAction, approvalsFromRecords, assignVoiceNumber, createDeliveryWorker,
  createFakeProvider, creditWallet, type FakeProvider,
} from "@zs/core";
import {
  PREVIOUS_TWILIO_AUTH_TOKEN, TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_WEBHOOK_BASE_URL, UNSUBSCRIBE_SECRET,
} from "./helpers.js";
import {
  clock, newSid, NOW, phoneSeq, rows, seedSmsNumbers, seedSuppression, svc, tenantRows, twilioPost,
  useHarness, withHarness, type ApiHarness,
} from "./setup/t11-helpers.js";

const [NUMBER_A, NUMBER_B, FORWARD, BOOKING_URL] = [
  "+15555550100", "+15555550101", "+15555550199", "https://book.haldenrowe.example/reserve",
];
const DISCLOSURE = "Halden & Rowe: press 1 to get our booking link by text. We will send one text. Reply STOP to opt out.";
const nextCaller = phoneSeq("+155555502", 10);
let provider: FakeProvider;
const getH = useHarness({ twilioWebhook: { tokens: { current: TWILIO_AUTH_TOKEN, previous: PREVIOUS_TWILIO_AUTH_TOKEN } } }, async (h) => {
  provider = createFakeProvider({ clock });
  await seedSmsNumbers(h, NUMBER_A, NUMBER_B);
  await h.fixture.service(async (tx) => {
    await tx.query("UPDATE tenants SET name='Halden & Rowe' WHERE tenant_id=$1", [h.a.tenantId]);
    await assignVoiceNumber(tx, { tenantId: h.a.tenantId, forwardTo: FORWARD, bookingUrl: BOOKING_URL, textbackEnabled: true,
      disclosure: { version: "v1", text: DISCLOSURE }, now: new Date(NOW) });
    await assignVoiceNumber(tx, { tenantId: h.b.tenantId, forwardTo: FORWARD, now: new Date(NOW) });
    await creditWallet(tx, {
      tenantId: h.a.tenantId, ledgerId: randomUUID(), amount: 1000, idempotencyKey: `credit:${randomUUID()}`, now: new Date(NOW),
    });
  });
});
const [tA, tB] = [() => getH().a.tenantId, () => getH().b.tenantId];
const post = (tid: string, suffix: string, fields: Record<string, string>,
  opts: { token?: string; unsigned?: boolean; harness?: ApiHarness } = {}) =>
  twilioPost(opts.harness ?? getH(), `/webhooks/twilio/voice/${tid}${suffix}`,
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
const qt = <T = Record<string, unknown>>(tid: string, sql: string, p: unknown[] = []) => tenantRows<T>(getH(), tid, sql, p);
const count = async (table: string, tid = tA()) =>
  Number((await qt<{ n: string }>(tid, `SELECT count(*) AS n FROM ${table} WHERE tenant_id=$1`, [tid]))[0]!.n);
const makeWorker = () => createDeliveryWorker({
  service: (w) => getH().fixture.service(w), providers: { email: provider, sms: provider },
  approvals: approvalsFromRecords(approvalForAction, clock), clock, generateId: randomUUID,
  config: {
    workerId: "voice-test", leaseMs: 60_000, providerTimeoutMs: 5_000, maxAttempts: 4, backoffBaseMs: 1_000, backoffMaxMs: 60_000,
    dedupeMarginMs: 60_000, pricing: { currency: "usd", email: 2, smsSegment: 3 },
    unsubscribe: { secret: UNSUBSCRIBE_SECRET, baseUrl: "https://api.example.test/public/v1/unsubscribe" },
  },
});

describe("missed-call text-back (T-10..T-14)", () => {
  it("dials with/without action URL, rejects bad auth/CallSid/To, handles dial outcomes", async () => {
    const [ok, before, fields] = [await incoming(tA(), newSid("CA"), nextCaller()), await count("voice_calls"),
      { CallSid: newSid("CA"), From: nextCaller(), To: NUMBER_A }];
    const dialUrl = `${TWILIO_WEBHOOK_BASE_URL}/webhooks/twilio/voice/${tA()}/dial`;
    const off = (await post(tB(), "", { CallSid: newSid("CA"), From: nextCaller(), To: NUMBER_B })).text;
    expect([ok.status, ok.text.includes(`<Dial timeout="20" action="${dialUrl}">${FORWARD}</Dial>`),
      (await post(tA(), "", fields, { token: "f".repeat(32) })).status, (await post(tA(), "", fields, { unsigned: true })).status,
      (await incoming(tA(), "CA123", nextCaller())).status,
      (await incoming(tA(), newSid("CA"), nextCaller(), "+15555550177")).text.includes("<Hangup/>"),
      await count("voice_calls"), off.includes(`<Dial timeout="20">${FORWARD}</Dial>`), off.includes("action=")])
      .toEqual([200, true, 401, 401, 400, true, before, true, false]);

    const { callSid, dial } = await missedCall();
    expect(dial.text).toMatch(/<Gather.*press 1 to get our booking link by text.*<Record/s);
    expect([(await dialed(tA(), callSid, "no-answer")).text,
      (await qt(tA(), "SELECT 1 FROM actions WHERE tenant_id=$1 AND idempotency_key=$2", [tA(), `twilio-voice:${callSid}:dial`])).length])
      .toEqual([dial.text, 1]);
    for (const st of ["completed", "canceled"]) {
      const done = (await missedCall(nextCaller(), tA(), st)).dial.text;
      expect([done.includes("<Hangup/>"), done.includes("<Gather")]).toEqual([true, false]);
    }
    const [sup, rep] = [nextCaller(), nextCaller()];
    await seedSuppression(getH(), tA(), sup, "stop");
    const sd = (await missedCall(sup)).dial.text;
    expect([sd.includes("<Gather"), sd.includes("<Record"), (await missedCall(rep)).dial.text.includes("<Gather"),
      (await missedCall(rep)).dial.text.includes("<Gather")]).toEqual([false, true, true, false]);
  });

  it("records opt-in once, sends booking link, ignores bad digits/version/denial, blocks STOP, files voicemail", async () => {
    const [h, { callSid, from }] = [getH(), await missedCall()];
    expect([(await pressed(tA(), callSid, "1")).text.includes("on its way"), (await pressed(tA(), callSid, "1")).status])
      .toEqual([true, 200]);
    const contacts = await qt<{ id: string }>(tA(), "SELECT id FROM crm_contacts WHERE tenant_id=$1 AND e164_phone=$2", [tA(), from]);
    expect([contacts.length,
      await qt(tA(), "SELECT status, source FROM crm_contact_consent WHERE tenant_id=$1 AND contact_id=$2 AND channel='sms'",
        [tA(), contacts[0]!.id]),
      await qt(tA(), "SELECT disclosure_text, disclosure_version FROM voice_textback_consents WHERE tenant_id=$1 AND call_sid=$2",
        [tA(), callSid]),
      (await qt(tA(), "SELECT 1 FROM outbox WHERE tenant_id=$1 AND payload->>'contactId'=$2", [tA(), contacts[0]!.id])).length]).toEqual([
      1, [{ status: "granted", source: `twilio-voice:${callSid}` }], [{ disclosure_text: DISCLOSURE, disclosure_version: "v1" }], 1]);
    const to = (p: string) => provider.delivered.filter((d) => JSON.stringify(d.request).includes(p));
    await makeWorker().runOnce();
    expect([to(from).length, JSON.stringify(to(from)[0]!.request).includes(BOOKING_URL)]).toEqual([1, true]);
    await makeWorker().runOnce();
    expect(to(from)).toHaveLength(1);

    for (const [digits, ver] of [["2", "v1"], ["", "v1"], ["1", "v9"]] as const) {
      const [m, cBefore] = [await missedCall(), await count("voice_textback_consents")];
      expect([(await pressed(tA(), m.callSid, digits, ver)).text.includes("on its way"), await count("voice_textback_consents")])
        .toEqual([false, cBefore]);
    }
    const [denied, cid] = [await missedCall(), randomUUID()];
    await svc(h, "INSERT INTO crm_contacts (tenant_id,id,display_name,e164_phone,created_at,updated_at) VALUES ($1,$2,'Guest',$3,$4,$4)",
      [tA(), cid, denied.from, NOW]);
    await svc(h, `INSERT INTO crm_contact_consent (tenant_id,contact_id,channel,status,source,recorded_at)
      VALUES ($1,$2,'sms','denied','t',$3)`, [tA(), cid, NOW]);
    expect([(await pressed(tA(), denied.callSid, "1")).text.includes("on its way"),
      (await qt(tA(), "SELECT 1 FROM voice_textback_consents WHERE tenant_id=$1 AND call_sid=$2", [tA(), denied.callSid])).length])
      .toEqual([false, 0]);

    const stopped = await missedCall();
    await pressed(tA(), stopped.callSid, "1");
    await seedSuppression(h, tA(), stopped.from, "stop", "test:in");
    await makeWorker().runOnce();
    expect([to(stopped.from).length, await rows(h, `SELECT d.status, d.final_reason FROM message_deliveries d
      JOIN crm_contacts c ON c.tenant_id=d.tenant_id AND c.id=d.contact_id
      WHERE d.tenant_id=$1 AND c.e164_phone=$2`, [tA(), stopped.from])])
      .toEqual([0, [{ status: "blocked", final_reason: "suppressed" }]]);

    expect([(await recorded(tA(), callSid)).status, (await recorded(tA(), callSid, { RecordingSid: newSid("RE") })).status,
      await qt(tA(), "SELECT caller_e164, duration_seconds, status FROM voicemails WHERE tenant_id=$1 AND call_sid=$2", [tA(), callSid])])
      .toEqual([200, 200, [{ caller_e164: from, duration_seconds: 12, status: "new" }]]);
    const other = await missedCall();
    await recorded(tA(), other.callSid, { RecordingStatus: "failed" });
    await recorded(tA(), other.callSid, { RecordingDuration: "0" });
    expect([(await qt(tA(), "SELECT 1 FROM voicemails WHERE tenant_id=$1 AND call_sid=$2", [tA(), other.callSid])).length,
      (await post(tA(), "/recording?step=done", { CallSid: other.callSid })).text.includes("<Hangup/>")]).toEqual([0, true]);
  });

  it("isolates 5 voice tables under RLS, ignores foreign CallSid, replays after edit, races dial, handles limiter error", async () => {
    const [h, { callSid }] = [getH(), await missedCall()];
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

    const withVoice = (take: () => Promise<{ ok: true }>, fn: (h2: ApiHarness) => Promise<void>) =>
      withHarness({ twilioWebhook: { limiter: { take } } }, async (h2) => {
        await seedSmsNumbers(h2, NUMBER_A);
        await h2.fixture.service((tx) => assignVoiceNumber(tx, { tenantId: h2.a.tenantId, forwardTo: FORWARD, bookingUrl: BOOKING_URL,
          textbackEnabled: true, disclosure: { version: "v1", text: DISCLOSURE }, now: new Date(NOW) }));
        await fn(h2);
      });
    let takes = 0;
    await withVoice(async () => { takes += 1; return { ok: true as const }; }, async (r) => {
      const sid = newSid("CA");
      await post(r.a.tenantId, "", { CallSid: sid, From: nextCaller(), To: NUMBER_A }, { harness: r });
      const [one, two] = await Promise.all([0, 1].map(() =>
        post(r.a.tenantId, "/dial", { CallSid: sid, DialCallStatus: "no-answer" }, { harness: r })));
      expect([one!.text, takes]).toEqual([two!.text, 2]);
    });
    await withVoice(async () => { throw new Error("limiter down"); }, async (b) => {
      const sid = newSid("CA");
      await post(b.a.tenantId, "", { CallSid: sid, From: nextCaller(), To: NUMBER_A }, { harness: b });
      const t = (await post(b.a.tenantId, "/dial", { CallSid: sid, DialCallStatus: "no-answer" }, { harness: b })).text;
      expect([t.includes("<Say>"), t.includes("<Hangup/>"), t.includes("<Gather"), t.includes("<Record")])
        .toEqual([true, true, false, false]);
    });
  }, 30_000);
});
