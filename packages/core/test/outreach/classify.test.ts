import { describe, expect, it } from "vitest";
import { addressesIn, classifyInbound, type ClassifyContext, type InboundMessage } from "../../src/outreach/classify.js";

const ctx: ClassifyContext = {
  mailboxAddress: "sam@sender.example",
  ownMessageIds: new Set(["own-1"]),
  prospectByThread: new Map([["t1", "p1"], ["t2", "p2"]]),
  prospectByAddress: new Map([["pat@acme.example", "p1"], ["lee@beta.example", "p2"], ["kim@gamma.example", "p3"]]),
};
const m = (id: string, threadId: string, headers: Record<string, string>, labelIds = ["INBOX"]): InboundMessage =>
  ({ id, threadId, labelIds, headers });

describe("classifyInbound (OS-19)", () => {
  it.each<[string, InboundMessage, unknown]>([
    ["own message", m("own-1", "t1", { from: "Sam <sam@sender.example>" }, ["SENT"]), { kind: "own" }],
    ["reply by prospect", m("m1", "t1", { from: "Pat <pat@acme.example>" }), { kind: "reply", prospectId: "p1" }],
    ["reply by assistant", m("m2", "t1", { from: "EA <ea@acme.example>" }), { kind: "reply", prospectId: "p1" }],
    ["reply new thread", m("m3", "new", { from: "kim@gamma.example" }), { kind: "reply", prospectId: "p3" }],
    ["reply mixed case", m("m4", "new", { from: '"Lee, B" <LEE@beta.example>' }), { kind: "reply", prospectId: "p2" }],
    ["mailer-daemon bounce", m("b1", "t1", { from: "Mail Delivery <mailer-daemon@googlemail.com>" }), { kind: "bounce", prospectId: "p1" }],
    ["postmaster bounce", m("b2", "t2", { from: "postmaster@a.ex", "auto-submitted": "auto-replied" }),
      { kind: "bounce", prospectId: "p2" }],
    ["X-Failed-Recipients", m("b3", "x", { from: "n@r.ex", "x-failed-recipients": "o@x.ex, Kim@Gamma.example" }),
      { kind: "bounce", prospectId: "p3" }],
    ["unknown failed recip", m("b4", "x", { from: "x@r.ex", "x-failed-recipients": "nobody@x.ex" }), { kind: "unmatched" }],
    ["delivery-status", m("b5", "t1", { from: "s@r.ex", "content-type": 'multipart/report; boundary="x"; report-type=delivery-status' }),
      { kind: "bounce", prospectId: "p1" }],
    ["quoted/case (A12)", m("b6", "t1", { from: "s@r.ex", "content-type": 'Multipart/Report;report-type="Delivery-Status";boundary=x' }),
      { kind: "bounce", prospectId: "p1" }],
    ["spaced (A12)", m("b7", "t1", { from: "s@r.ex", "content-type": "multipart/report; boundary=x; REPORT-TYPE = delivery-status" }),
      { kind: "bounce", prospectId: "p1" }],
    ["multipart/alt", m("m5", "t1", { from: "pat@acme.example", "content-type": "multipart/alternative" }),
      { kind: "reply", prospectId: "p1" }],
    ["disposition-notif", m("m6", "t1", { from: "s@r.ex", "content-type": "multipart/report; report-type=disposition-notification" }),
      { kind: "reply", prospectId: "p1" }],
    ["quoted boundary", m("m7", "t1", { from: "s@r.ex", "content-type": 'multipart/mixed; boundary="report-type=delivery-status"' }),
      { kind: "reply", prospectId: "p1" }],
    ["quoted semicolon", m("m8", "t1", { from: "s@r.ex", "content-type": 'multipart/report; boundary="a;report-type=delivery-status"' }),
      { kind: "reply", prospectId: "p1" }],
    ["out-of-office", m("a1", "t1", { from: "pat@acme.example", "auto-submitted": "auto-replied" }),
      { kind: "auto_reply", prospectId: "p1" }],
    ["Auto-Submitted: no", m("a2", "t1", { from: "pat@acme.example", "auto-submitted": " No " }), { kind: "reply", prospectId: "p1" }],
    ["owner reply", m("o1", "t1", { from: "sam@sender.example" }, ["SENT"]), { kind: "owner_reply", prospectId: "p1" }],
    ["owner new thread", m("o2", "new", { from: "sam@sender.example" }, ["SENT"]), { kind: "unmatched" }],
    ["unmatched", m("u1", "t9", { from: "newsletter@news.example" }), { kind: "unmatched" }],
    ["missing headers", m("u2", "t9", {}), { kind: "unmatched" }],
  ])("%s", (_label, input, expected) => { expect(classifyInbound(input, ctx)).toEqual(expected); });

  it.each<[string | undefined, string[]]>([
    ['"A, B" <A@x.example>, c@y.example (note)', ["a@x.example", "c@y.example"]],
    [undefined, []], ["Name<A@x.example>", ["a@x.example"]], ["<<a@x.example>>", []],
  ])("addressesIn(%j)", (input, expected) => { expect(addressesIn(input)).toEqual(expected); });

  it("stays linear on hostile header values", () => {
    const started = performance.now();
    addressesIn("<!@".repeat(50_000) + "!".repeat(50_000));
    expect(performance.now() - started).toBeLessThan(500);
  });
});
