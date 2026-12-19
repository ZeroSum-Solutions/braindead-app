// M5 Twilio webhook verification (docs/requirements/twilio.md T-6, T-8). No database.
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  formFields, parseTwilioForm, signTwilioRequest, twiml,
  twilioInboundSchema, twilioStatusCallbackSchema, verifyTwilioSignature,
} from "../../src/index.js";

const [TOKEN, PREVIOUS] = [randomBytes(16).toString("hex"), randomBytes(16).toString("hex")];
const URL = "https://api.example.test/webhooks/twilio/status/0d9c1c6e-4f0e-4c4e-9a36-1b7f43a1c0aa/7b2f6a1e-2d3c-4b5a-8c9d-0e1f2a3b4c5d";
const [SID, ACCOUNT] = [`SM${"0a".repeat(16)}`, `AC${"1b".repeat(16)}`];
const params = () => new URLSearchParams({
  MessageStatus: "delivered", AccountSid: ACCOUNT, MessageSid: SID, To: "+15555550123", ErrorCode: "",
});

describe("X-Twilio-Signature, form bodies, schemas and TwiML (T-6, T-8)", () => {
  it("matches fixed HMAC-SHA1 vector, checks current/previous tokens, order independence and rejects tampering", () => {
    expect(signTwilioRequest("5f".repeat(16), URL, params())).toBe("Ica+Msi1Jx/B8DAao+AU/kwRYkI=");
    const [tokens, sig] = [{ current: TOKEN, previous: PREVIOUS }, signTwilioRequest(TOKEN, URL, params())];
    const verify = (s: string | undefined, u = URL, p = params(), t: { current: string; previous?: string } = tokens) =>
      verifyTwilioSignature({ tokens: t, url: u, params: p, signature: s });
    expect([verify(sig), verify(signTwilioRequest(PREVIOUS, URL, params()))]).toEqual([true, true]);
    expect(verify(signTwilioRequest(randomBytes(16).toString("hex"), URL, params()))).toBe(false);
    expect(verify(signTwilioRequest(PREVIOUS, URL, params()), URL, params(), { current: TOKEN })).toBe(false);
    expect(signTwilioRequest(TOKEN, URL, new URLSearchParams([...params().entries()].reverse()))).toBe(sig);
    expect(signTwilioRequest(TOKEN, URL, new URLSearchParams([["Media", "b"], ["Media", "a"]])))
      .toBe(signTwilioRequest(TOKEN, URL, new URLSearchParams([["Media", "a"], ["Media", "b"]])));

    const changed = params(); changed.set("To", "+15555550999");
    const added = params(); added.append("Extra", "1");
    const removed = params(); removed.delete("ErrorCode");
    const bad: [string | undefined, string, URLSearchParams][] = [
      [sig, URL.replace("api.example.test", "evil.example"), params()], [sig, URL, changed], [sig, URL, added], [sig, URL, removed],
      ...[undefined, "", "not base64!", "A".repeat(300), sig.slice(0, -4)]
        .map((b): [string | undefined, string, URLSearchParams] => [b, URL, params()]),
    ];
    for (const [s, u, p] of bad) expect(verify(s, u, p, { current: TOKEN })).toBe(false);
  });

  it("parses UTF-8 forms, keeps first duplicate, validates status/inbound schemas and escapes TwiML", () => {
    const parsed = parseTwilioForm(new TextEncoder().encode("Body=Caf%C3%A9+STOP&From=%2B15555550123"));
    expect([parsed && formFields(parsed), parseTwilioForm(new Uint8Array([0x42, 0x3d, 0xff, 0xfe])),
      formFields(new URLSearchParams("To=%2B1&To=%2B2"))]).toEqual([{ Body: "Café STOP", From: "+15555550123" }, null, { To: "+1" }]);
    const base = formFields(params());
    expect(twilioStatusCallbackSchema.parse(base)).toEqual({
      AccountSid: ACCOUNT, MessageSid: SID, MessageStatus: "delivered", ErrorCode: null, To: "+15555550123",
    });
    expect(twilioStatusCallbackSchema.parse({ ...base, MessageStatus: "Undelivered", ErrorCode: "30007" }))
      .toMatchObject({ MessageStatus: "undelivered", ErrorCode: "30007" });
    for (const bad of [{ MessageSid: "SMshort" }, { MessageSid: `AC${"0a".repeat(16)}` }, { AccountSid: "AC1" },
      { MessageStatus: "sent; drop" }, { ErrorCode: "30007x" }])
      expect(twilioStatusCallbackSchema.safeParse({ ...base, ...bad }).success).toBe(false);
    expect(twilioInboundSchema.parse({ AccountSid: ACCOUNT, MessageSid: SID, From: "+15555550123", To: "+15555550100" }))
      .toMatchObject({ Body: "" });
    expect(twilioInboundSchema.safeParse({ AccountSid: ACCOUNT, MessageSid: SID, From: "+1", To: "+1", Body: "x".repeat(1601) }).success)
      .toBe(false);
    expect(twiml(null)).toBe('<?xml version="1.0" encoding="UTF-8"?><Response/>');
    expect(twiml('Halden & Rowe: <STOP> "now" \'ok\'')).toBe('<?xml version="1.0" encoding="UTF-8"?>'
      + '<Response><Message>Halden &amp; Rowe: &lt;STOP&gt; &quot;now&quot; &apos;ok&apos;</Message></Response>');
  });
});
