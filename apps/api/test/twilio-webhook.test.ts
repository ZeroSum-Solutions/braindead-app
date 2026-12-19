import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { idempotencyKeySchema } from "@zs/contracts";
import { signTwilioRequest, smsStatusEvidence } from "@zs/core";
import {
  call, createApiHarness, NOW, PREVIOUS_TWILIO_AUTH_TOKEN, TWILIO_ACCOUNT_SID,
  TWILIO_AUTH_TOKEN, TWILIO_WEBHOOK_BASE_URL, type ApiHarness, type TenantSetup,
} from "./helpers.js";
import {
  countActions, injectFailTrigger, listSuppressions, newSid, phoneSeq,
  rows, seedDelivery, seedSmsNumbers, svc, twilioPost, type TwilioPostOpts,
} from "./setup/t11-helpers.js";

const UNAUTH = { error: { code: "Unauthorized", message: "Invalid webhook signature", details: {} } };
const EMPTY = '<?xml version="1.0" encoding="UTF-8"?><Response/>';
const xmlMsg = (t: string) => `<?xml version="1.0" encoding="UTF-8"?><Response><Message>${t}</Message></Response>`;
const [OTHER_TOKEN, OTHER_SID, NUMBER_A, NUMBER_B] = ["c0ffee00".repeat(4), `AC${"b2".repeat(16)}`, "+15555550100", "+15555550101"];
const phone = phoneSeq("+155555501", 2);
const OK = { status: 200, body: { handled: true } };
const xmlOk = (body: string) => ({ status: 200, contentType: expect.stringMatching(/^text\/xml/), body });
let h: ApiHarness;
beforeAll(async () => {
  h = await createApiHarness({ twilioWebhook: { tokens: { current: TWILIO_AUTH_TOKEN, previous: PREVIOUS_TWILIO_AUTH_TOKEN } } });
  await seedSmsNumbers(h, NUMBER_A, NUMBER_B);
});
afterAll(async () => h.close());

interface Delivery { tenantId: string; deliveryId: string; to: string; messageSid: string }
const sent = async (
  t: TenantSetup, o: { to?: string; channel?: "sms" | "email"; provider?: string; recorded?: boolean } = {},
): Promise<Delivery> => {
  const ch = o.channel ?? "sms";
  const d = await seedDelivery(h, t, { channel: ch, address: o.to ?? (ch === "sms" ? phone() : undefined),
    provider: o.provider ?? "twilio", recorded: o.recorded ?? true, reuseContact: true, keyPrefix: "zsd",
    body: "Halden & Rowe: see you Monday at 9. Reply STOP to opt out." });
  return { tenantId: d.tenantId, deliveryId: d.deliveryId, to: d.address!, messageSid: d.messageId };
};
const stPath = (tid: string, did: string) => `/webhooks/twilio/status/${tid}/${did}`;
const inPath = (tid: string) => `/webhooks/twilio/inbound/${tid}`;
const form = (f: Record<string, string | undefined>) =>
  new URLSearchParams(Object.entries(f).filter((e): e is [string, string] => e[1] !== undefined));
const stForm = (d: Delivery, over: Record<string, string | undefined> = {}) => form({
  AccountSid: TWILIO_ACCOUNT_SID, ApiVersion: "2010-04-01", From: NUMBER_A,
  MessageSid: d.messageSid, MessageStatus: "sent", SmsSid: d.messageSid, SmsStatus: "sent", To: d.to, ...over,
});
const inForm = (to: string, from: string, body: string, sid = newSid(), over: Record<string, string | undefined> = {}) => form({
  AccountSid: TWILIO_ACCOUNT_SID, ApiVersion: "2010-04-01", Body: body, From: from, MessageSid: sid,
  NumMedia: "0", NumSegments: "1", SmsMessageSid: sid, SmsSid: sid, To: to, ...over });
const pSt = async (d: Delivery, params = stForm(d), opts: TwilioPostOpts = {}, x = h) => {
  const r = await twilioPost(x, stPath(d.tenantId, d.deliveryId), params, opts);
  return { status: r.status, body: r.text ? (JSON.parse(r.text) as unknown) : null };
};
const pIn = async (tid: string, params: URLSearchParams, opts: TwilioPostOpts = {}, x = h) => {
  const r = await twilioPost(x, inPath(tid), params, opts);
  return { status: r.status, contentType: r.contentType, body: r.text };
};
const evs = (tid: string, did: string) => rows<{ provider_message_id: string; status: string; error_code: string | null }>(h,
  `SELECT provider_message_id, status, error_code FROM sms_status_events
   WHERE tenant_id=$1 AND delivery_id=$2 ORDER BY received_at, status`, [tid, did]);
const supOf = async (tid: string, addr: string, x = h) => (await listSuppressions(x, tid)).filter((r) => r.address === addr);
const seedSup = (tid: string, addr: string, reason: string, x = h) =>
  svc(x, "INSERT INTO suppressions (tenant_id,channel,address,reason,source,created_at) VALUES ($1,'sms',$2,$3,'test:seed',$4)",
    [tid, addr, reason, NOW]);
const snap = (x = h) => x.fixture.service(async (tx) => {
  const n = async (s: string, tid: string) => Number((await tx.query<{ n: string }>(s, [tid])).rows[0]!.n);
  const of = async (tid: string) => ({
    events: await n("SELECT count(*) AS n FROM sms_status_events WHERE tenant_id=$1", tid),
    suppressions: (await tx.query(
      "SELECT channel::text, address, reason, source FROM suppressions WHERE tenant_id=$1 ORDER BY address", [tid])).rows,
    actions: await n("SELECT count(*) AS n FROM actions WHERE tenant_id=$1", tid),
    numbers: (await tx.query("SELECT phone_number, help_reply FROM sms_numbers WHERE tenant_id=$1", [tid])).rows,
  });
  return { a: await of(x.a.tenantId), b: await of(x.b.tenantId) };
});

describe("Twilio status & signature checks (T-5..T-7)", () => {
  it("records status once, replays case-insensitively, handles uncertain evidence, 21610 vs 30003, non-matching/unread", async () => {
    const [d, u, s, o] = [await sent(h.a), await sent(h.b, { recorded: false }), await sent(h.a), await sent(h.a)];
    expect([await pSt(d), await pSt(d), await pSt(d, stForm(d, { MessageStatus: "SENT" }))]).toEqual([OK, OK, OK]);
    expect([await evs(h.a.tenantId, d.deliveryId), await countActions(h, h.a.tenantId, { key: `sms-status:${d.messageSid}:sent` })])
      .toEqual([[{ provider_message_id: d.messageSid, status: "sent", error_code: null }], 1]);
    expect(await pSt(d, stForm(d, { MessageStatus: "delivered", SmsStatus: "delivered" }))).toEqual(OK);
    expect([(await evs(h.a.tenantId, d.deliveryId)).map((r) => r.status).sort(),
      await countActions(h, h.a.tenantId, { key: `sms-status:${d.messageSid}:delivered` })]).toEqual([["delivered", "sent"], 1]);
    expect(await h.fixture.service((tx) => smsStatusEvidence(tx, u))).toBeNull();
    expect(await pSt(u, stForm(u, { MessageStatus: "queued" }))).toEqual(OK);
    expect([await h.fixture.service((tx) => smsStatusEvidence(tx, u)),
      (await rows(h, "SELECT status, provider_message_id FROM message_deliveries WHERE tenant_id=$1 AND id=$2",
        [u.tenantId, u.deliveryId]))[0]])
      .toEqual([{ messageSid: u.messageSid }, { status: "uncertain", provider_message_id: null }]);
    const b0 = await snap();
    expect([await pSt({ ...u, messageSid: newSid() }), await snap()])
      .toEqual([{ status: 200, body: { handled: false, reason: "message_mismatch" } }, b0]);
    const optOut = stForm(s, { MessageStatus: "failed", SmsStatus: "failed", ErrorCode: "21610" });
    expect([await pSt(s, optOut), await pSt(s, optOut)]).toEqual([OK, OK]);
    expect([await evs(h.a.tenantId, s.deliveryId), await supOf(h.a.tenantId, s.to),
      await countActions(h, h.a.tenantId, { key: `sms-status:${s.messageSid}:stop` }),
      await countActions(h, h.a.tenantId, { key: `sms-status:${s.messageSid}:failed` }), (await supOf(h.b.tenantId, s.to)).length])
      .toEqual([[{ provider_message_id: s.messageSid, status: "failed", error_code: "21610" }],
        [{ channel: "sms", address: s.to, reason: "stop", source: `twilio:${s.messageSid}` }], 1, 1, 0]);
    expect([await pSt(o, stForm(o, { MessageStatus: "undelivered", ErrorCode: "30003" })), await evs(h.a.tenantId, o.deliveryId),
      await supOf(h.a.tenantId, o.to)])
      .toEqual([OK, [{ provider_message_id: o.messageSid, status: "undelivered", error_code: "30003" }], []]);

    const [email, resend, b1] = [await sent(h.a, { channel: "email" }), await sent(h.a, { provider: "resend" }), await snap()];
    for (const [name, target, params, reason] of [
      ["email", email, stForm(email, { To: email.to }), "unknown_delivery"], ["resend", resend, stForm(resend), "unknown_delivery"],
      ["unknown delivery", { ...d, deliveryId: randomUUID() }, stForm(d), "unknown_delivery"],
      ["unknown tenant", { ...d, tenantId: randomUUID() }, stForm(d), "unknown_delivery"],
      ["non-uuid tenant", { ...d, tenantId: "halden-rowe" }, stForm(d), "unknown_delivery"],
      ["non-uuid delivery", { ...d, deliveryId: "1" }, stForm(d), "unknown_delivery"],
      ["recipient mismatch", d, stForm(d, { To: phone() }), "recipient_mismatch"],
      ["message mismatch", d, stForm(d, { MessageSid: newSid() }), "message_mismatch"],
      ["no MessageSid", d, stForm(d, { MessageSid: undefined }), "unread_callback"],
      ["short MessageSid", d, stForm(d, { MessageSid: "SM1" }), "unread_callback"],
      ["no MessageStatus", d, stForm(d, { MessageStatus: undefined }), "unread_callback"],
      ["no To", d, stForm(d, { To: undefined }), "unread_callback"],
      ["bad ErrorCode", d, stForm(d, { ErrorCode: "oops" }), "unread_callback"],
    ] as [string, Delivery, URLSearchParams, string][])
      expect(await pSt(target, params), name).toEqual({ status: 200, body: { handled: false, reason } });
    expect(await snap()).toEqual(b1);
  });

  it.each<[string, (d: Delivery, p: URLSearchParams) => TwilioPostOpts]>([
    ["no signature", () => ({ unsigned: true })], ["empty signature", () => ({ unsigned: true, headers: { "X-Twilio-Signature": "" } })],
    ["not base64", () => ({ unsigned: true, headers: { "X-Twilio-Signature": "not a signature!" } })],
    ["wrong token", () => ({ token: OTHER_TOKEN })],
    ["other tenant path", (d) => ({ signedUrl: TWILIO_WEBHOOK_BASE_URL + stPath(h.b.tenantId, d.deliveryId) })],
    ["other delivery path", (d) => ({ signedUrl: TWILIO_WEBHOOK_BASE_URL + stPath(d.tenantId, randomUUID()) })],
    ["extra query", (d) => ({ signedUrl: `${TWILIO_WEBHOOK_BASE_URL}${stPath(d.tenantId, d.deliveryId)}?retry=1` })],
    ["http scheme", (d) => ({ signedUrl: `http://api.example.test${stPath(d.tenantId, d.deliveryId)}` })],
    ["To changed", (d) => ({ signedParams: stForm(d, { To: phone() }) })],
    ["status changed", (d) => ({ signedParams: stForm(d, { MessageStatus: "failed" }) })],
    ["field added", (d, p) => ({ signedParams: stForm(d, { ErrorCode: undefined }), body: `${p}&ErrorCode=21610` })],
  ])("answers 401 for %s and writes nothing", async (_name, mk) => {
    const [d, before] = [await sent(h.a), await snap()];
    const p = stForm(d);
    expect([await pSt(d, p, mk(d, p)), await snap()]).toEqual([{ status: 401, body: UNAUTH }, before]);
  });

  it("ignores spoofed Host, signs query, rotates token, checks AccountSid/64KiB/inbound sig, isolates tenants/RLS/keys", async () => {
    const [d, before] = [await sent(h.a), await snap()];
    const [p, evil] = [stForm(d), `https://evil.example${stPath(d.tenantId, d.deliveryId)}`];
    for (const opts of [{ signedUrl: evil, headers: { Host: "evil.example" } }, { signedUrl: evil, requestUrl: evil },
      { signedUrl: evil, requestUrl: evil, headers: { Host: "evil.example" } }] satisfies TwilioPostOpts[])
      expect(await pSt(d, p, opts)).toEqual({ status: 401, body: UNAUTH });
    expect([await pSt(d, stForm(d, { AccountSid: OTHER_SID })), await pSt(d, stForm(d, { AccountSid: undefined })),
      (await pIn(h.a.tenantId, inForm(NUMBER_A, phone(), "STOP", newSid(), { AccountSid: OTHER_SID }))).status,
      (await pIn(h.a.tenantId, inForm(NUMBER_A, phone(), "STOP"), { unsigned: true })).status,
      (await pIn(h.a.tenantId, inForm(NUMBER_A, phone(), "STOP"), { signedParams: inForm(NUMBER_A, phone(), "HELLO") })).status,
      (await pSt(d, stForm(d, { Padding: "x".repeat(64 * 1024) }))).status,
      (await pIn(h.a.tenantId, inForm(NUMBER_A, phone(), "STOP", newSid(), { Padding: "x".repeat(64 * 1024) }))).status, await snap()])
      .toEqual([{ status: 401, body: UNAUTH }, { status: 401, body: UNAUTH }, 401, 401, 401, 413, 413, before]);
    const [d2, d3] = [await sent(h.a), await sent(h.a)];
    expect([await pSt(d, p, { headers: { Host: "evil.example" } }), await pSt(d, p, { requestUrl: evil }),
      (await twilioPost(h, `${stPath(d2.tenantId, d2.deliveryId)}?attempt=2`, stForm(d2))).status,
      await pSt(d3, stForm(d3), { token: PREVIOUS_TWILIO_AUTH_TOKEN }),
      await pSt(d3, stForm(d3, { MessageStatus: "delivered" }), { token: OTHER_TOKEN })])
      .toEqual([OK, OK, 200, OK, { status: 401, body: UNAUTH }]);

    const shared = phone();
    const [dA, dB, snap2] = [await sent(h.a, { to: shared }), await sent(h.b, { to: shared }), await snap()];
    for (const tgt of [{ ...dA, tenantId: h.b.tenantId }, { ...dB, tenantId: h.a.tenantId }])
      expect(await pSt(tgt, stForm(tgt, { MessageStatus: "failed", ErrorCode: "21610" })))
        .toEqual({ status: 200, body: { handled: false, reason: "unknown_delivery" } });
    expect([await snap(), await pSt(dA), await evs(h.a.tenantId, dA.deliveryId), await evs(h.b.tenantId, dB.deliveryId)])
      .toEqual([snap2, OK, [expect.objectContaining({ status: "sent" })], []]);
    const evOf = (sc: string, owner: string) => h.database.db.tenant(sc, async (tx) =>
      (await tx.query<{ delivery_id: string }>("SELECT delivery_id FROM sms_status_events WHERE tenant_id=$1", [owner]))
        .rows.map((r) => r.delivery_id));
    expect([await evOf(h.a.tenantId, h.a.tenantId), await evOf(h.b.tenantId, h.a.tenantId),
      (await h.database.db.tenant(h.a.tenantId, (tx) => tx.query("SELECT tenant_id, phone_number FROM sms_numbers"))).rows,
      (await h.database.db.tenant(h.b.tenantId, (tx) => tx.query("SELECT tenant_id, phone_number FROM sms_numbers"))).rows])
      .toEqual([expect.arrayContaining([dA.deliveryId]), [], [{ tenant_id: h.a.tenantId, phone_number: NUMBER_A }],
        [{ tenant_id: h.b.tenantId, phone_number: NUMBER_B }]]);
    await expect(h.database.db.tenant(h.a.tenantId,
      (tx) => tx.query("UPDATE sms_numbers SET help_reply='x' WHERE tenant_id=$1", [h.a.tenantId]))).rejects.toThrow();
    for (const k of ["sms-status:SM1", `SMS-STATUS:${newSid()}:sent`, "sms-inbound:SM1"])
      expect(idempotencyKeySchema.safeParse(k).success).toBe(false);
    for (const key of [`sms-status:${newSid()}:sent`, `sms-inbound:${newSid()}`])
      expect((await call(h.app, "POST", "/v1/crm/contacts",
        { token: h.a.token, key, body: { displayName: "Ada", email: "ada@haldenrowe.example" } })).status).toBe(400);
  });
});

describe("inbound keywords (provider & app modes) and DB retries (T-6, T-8)", () => {
  it("provider mode handles STOP/replay/START/HELP and ignores unrelated texts", async () => {
    for (const body of ["STOP", " stop! ", "Unsubscribe"]) {
      const [from, sid] = [phone(), newSid()];
      expect([await pIn(h.a.tenantId, inForm(NUMBER_A, from, body, sid)), await supOf(h.a.tenantId, from), await supOf(h.b.tenantId, from)])
        .toEqual([xmlOk(EMPTY), [{ channel: "sms", address: from, reason: "stop", source: `sms:${sid}` }], []]);
    }
    const [rFrom, rSid] = [phone(), newSid()];
    for (let i = 0; i < 3; i += 1) expect((await pIn(h.a.tenantId, inForm(NUMBER_A, rFrom, "STOP", rSid))).body).toBe(EMPTY);
    expect([await countActions(h, h.a.tenantId, { key: `sms-inbound:${rSid}` }), (await supOf(h.a.tenantId, rFrom)).length,
      await pIn(h.a.tenantId, inForm(NUMBER_A, rFrom, "start")), await supOf(h.a.tenantId, rFrom)]).toEqual([1, 1, xmlOk(EMPTY), []]);
    for (const reason of ["bounce", "manual"]) {
      const addr = phone();
      await seedSup(h.a.tenantId, addr, reason);
      expect([(await pIn(h.a.tenantId, inForm(NUMBER_A, addr, "START"))).body, await supOf(h.a.tenantId, addr)])
        .toEqual([EMPTY, [{ channel: "sms", address: addr, reason, source: "test:seed" }]]);
    }
    const tenantC = randomUUID();
    await svc(h, "INSERT INTO tenants (tenant_id,name) VALUES ($1,'Tenant C')", [tenantC]);
    const [before, sid] = [await snap(), newSid()];
    for (const [tid, params] of [[h.a.tenantId, inForm(NUMBER_A, phone(), "HELP")],
      [h.a.tenantId, inForm(NUMBER_A, phone(), "Can I move my fitting to Tuesday?", sid)],
      [h.a.tenantId, inForm(NUMBER_A, phone(), "please stop texting me")], [h.a.tenantId, inForm(NUMBER_A, phone(), "")],
      [h.a.tenantId, inForm(NUMBER_A, phone(), "STOP", newSid(), { Body: undefined })], [h.a.tenantId, inForm(phone(), phone(), "STOP")],
      [tenantC, inForm(NUMBER_A, phone(), "STOP")], [h.b.tenantId, inForm(NUMBER_A, phone(), "STOP")],
      [h.a.tenantId, inForm(NUMBER_B, phone(), "STOP")], ["halden-rowe", inForm(NUMBER_A, phone(), "STOP")],
      [h.a.tenantId, inForm(NUMBER_A, "12345", "STOP")], [h.a.tenantId, inForm(NUMBER_A, "5555550142", "STOP")],
      [h.a.tenantId, inForm(NUMBER_A, phone(), "STOP", newSid(), { From: undefined })],
      [h.a.tenantId, inForm(NUMBER_A, phone(), "STOP", "SM1")]] as [string, URLSearchParams][])
      expect(await pIn(tid, params)).toEqual(xmlOk(EMPTY));
    expect([await snap(), await countActions(h, h.a.tenantId, { key: `sms-inbound:${sid}` }),
      (await svc(h, "SELECT 1 FROM suppressions WHERE tenant_id=$1", [tenantC])).rowCount]).toEqual([before, 0, 0]);
  });

  it("app mode returns XML-escaped replies, replays after rename, preserves lasting reasons, ignores others", async () => {
    const [reports, HELP_A] = [[] as unknown[], "Halden & Rowe <fittings>: call +15555550199 or reply STOP to opt out."];
    const appH = await createApiHarness({ twilioWebhook: { keywordReplies: "app", report: (e) => reports.push(e) } });
    try {
      await seedSmsNumbers(appH, NUMBER_A, NUMBER_B, HELP_A);
      await svc(appH, "UPDATE tenants SET name='Halden & Rowe' WHERE tenant_id=$1", [appH.a.tenantId]);
      const inApp = (tid: string, p: URLSearchParams) => pIn(tid, p, {}, appH);
      const [from, stopSid, startSid, helpSid, helpB] = [phone(), newSid(), newSid(), newSid(), newSid()];
      const [wStop, wStart, wHelp] = [
        xmlMsg("Halden &amp; Rowe: You are unsubscribed and will get no more messages. Reply START to resubscribe."),
        xmlMsg("Halden &amp; Rowe: You are resubscribed. Reply STOP to opt out."),
        xmlMsg("Halden &amp; Rowe &lt;fittings&gt;: call +15555550199 or reply STOP to opt out."),
      ];
      expect(await inApp(appH.a.tenantId, inForm(NUMBER_A, from, "Stop", stopSid))).toEqual(xmlOk(wStop));
      expect(reports).toContainEqual({ kind: "inbound", messageSid: stopSid,
        outcome: { handled: true, keyword: "stop", reply: expect.any(String) } });
      expect([(await inApp(appH.a.tenantId, inForm(NUMBER_A, from, "UNSTOP", startSid))).body, await supOf(appH.a.tenantId, from, appH)])
        .toEqual([wStart, []]);
      const b0 = await snap(appH);
      expect([(await inApp(appH.a.tenantId, inForm(NUMBER_A, phone(), "help", helpSid))).body,
        (await inApp(appH.b.tenantId, inForm(NUMBER_B, phone(), " INFO? ", helpB))).body, await snap(appH)])
        .toEqual([wHelp, xmlMsg("Tenant B: Reply STOP to opt out, START to resubscribe. Msg &amp; data rates may apply."),
          { a: { ...b0.a, actions: b0.a.actions + 1 }, b: { ...b0.b, actions: b0.b.actions + 1 } }]);
      const setInfo = (name: string, help: string) => appH.fixture.service(async (tx) => {
        await tx.query("UPDATE tenants SET name=$2 WHERE tenant_id=$1", [appH.a.tenantId, name]);
        await tx.query("UPDATE sms_numbers SET help_reply=$2 WHERE tenant_id=$1", [appH.a.tenantId, help]);
      });
      await setInfo("Renamed", "Renamed: call +15555550198.");
      try {
        expect([(await inApp(appH.a.tenantId, inForm(NUMBER_A, from, "STOP", stopSid))).body,
          (await inApp(appH.a.tenantId, inForm(NUMBER_A, from, "START", startSid))).body,
          (await inApp(appH.a.tenantId, inForm(NUMBER_A, from, "HELP", helpSid))).body]).toEqual([wStop, wStart, wHelp]);
      } finally { await setInfo("Halden & Rowe", HELP_A); }
      for (const reason of ["bounce", "manual"]) {
        const addr = phone();
        await seedSup(appH.b.tenantId, addr, reason, appH);
        expect([(await inApp(appH.b.tenantId, inForm(NUMBER_B, addr, "START"))).body, await supOf(appH.b.tenantId, addr, appH)])
          .toEqual([EMPTY, [{ channel: "sms", address: addr, reason, source: "test:seed" }]]);
      }
      const b1 = await snap(appH);
      for (const [tid, p] of [[appH.a.tenantId, inForm(NUMBER_A, phone(), "Thanks!")],
        [appH.b.tenantId, inForm(NUMBER_A, phone(), "STOP")], [appH.a.tenantId, inForm(NUMBER_A, "12345", "HELP")]] as const)
        expect((await inApp(tid, p)).body).toBe(EMPTY);
      expect(await snap(appH)).toEqual(b1);
    } finally { await appH.close(); }
  });

  it.each(["55P03", "40001", "40P01"])("status callback hitting %s -> 503, retry records once", async (sqlstate) => {
    const d = await sent(h.a);
    const restore = await injectFailTrigger(h.database.pool, "sms_status_events", "provider_message_id", d.messageSid, sqlstate);
    const res = await twilioPost(h, stPath(d.tenantId, d.deliveryId), stForm(d));
    await restore();
    expect([res.status, JSON.parse(res.text).error.code, await evs(d.tenantId, d.deliveryId), await pSt(d),
      (await evs(d.tenantId, d.deliveryId)).length]).toEqual([503, "Unavailable", [], OK, 1]);
  });

  it("STOP lock wait -> 503 Retry-After, retry suppresses once; unconfigured app -> 404", async () => {
    const [from, sid] = [phone(), newSid()];
    const restore = await injectFailTrigger(h.database.pool, "suppressions", "address", from, "55P03");
    const params = inForm(NUMBER_A, from, "STOP", sid);
    const first = await h.app.request(inPath(h.a.tenantId), { method: "POST", body: params.toString(), headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "X-Twilio-Signature": signTwilioRequest(TWILIO_AUTH_TOKEN, TWILIO_WEBHOOK_BASE_URL + inPath(h.a.tenantId), params),
    } });
    await restore();
    expect([first.status, first.headers.get("retry-after"), await supOf(h.a.tenantId, from)]).toEqual([503, "1", []]);
    expect([await pIn(h.a.tenantId, params), await supOf(h.a.tenantId, from)])
      .toEqual([expect.objectContaining({ status: 200, body: EMPTY }),
        [{ channel: "sms", address: from, reason: "stop", source: `sms:${sid}` }]]);
    const off = await createApiHarness();
    try {
      const d = { tenantId: off.a.tenantId, deliveryId: randomUUID(), to: phone(), messageSid: newSid() };
      expect([await pSt(d, stForm(d), {}, off), (await pIn(off.a.tenantId, inForm(NUMBER_A, phone(), "STOP"), {}, off)).status])
        .toEqual([expect.objectContaining({ status: 404, body: { error: expect.objectContaining({ code: "NotFound" }) } }), 404]);
    } finally { await off.close(); }
  });
});
