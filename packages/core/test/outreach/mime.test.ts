import { describe, expect, it } from "vitest";
import {
  buildRawMessage, decodeQuotedPrintable, encodeQuotedPrintable, MimeError, parseRawMessage, type RawMessageInput,
} from "../../src/outreach/mime.js";

const base: RawMessageInput = {
  fromName: "Sam Sender", fromAddress: "sam@sender.example", to: "pat@acme.example", subject: "Quick idea for Acme",
  body: "Hi Pat,\n\nA short note.\n\n--\nSender Co\n1 Example Way\nTo stop these emails: https://hub.example/u/tok  (or reply \"stop\")\n",
  date: new Date("2026-11-09T16:05:00.000Z"), sendId: "0b5f6f7e-1d6b-4a52-9b8a-0a7d5a1c9e11", unsubscribeUrl: "https://hub.example/u/tok",
};
const text = (raw: string) => Buffer.from(raw, "base64url").toString("utf8");

describe("buildRawMessage (OS-17)", () => {
  it("writes CRLF headers, threads/folds long References, and encodes UTF-8/QP/Q-words", () => {
    const raw = buildRawMessage(base), whole = text(raw), split = whole.indexOf("\r\n\r\n");
    expect(raw).not.toMatch(/[=+/]/);
    expect(whole.slice(0, split).split("\r\n")).toEqual([
      'From: "Sam Sender" <sam@sender.example>', "To: pat@acme.example", "Subject: Quick idea for Acme",
      "Date: Mon, 09 Nov 2026 16:05:00 +0000", "MIME-Version: 1.0", 'Content-Type: text/plain; charset="UTF-8"',
      "Content-Transfer-Encoding: quoted-printable", "List-Unsubscribe: <https://hub.example/u/tok>",
      "List-Unsubscribe-Post: List-Unsubscribe=One-Click", "X-Zs-Ref: 0b5f6f7e-1d6b-4a52-9b8a-0a7d5a1c9e11",
    ]);
    expect(whole.slice(split + 4)).toContain("Hi Pat,\r\n\r\nA short note.");
    expect(whole).not.toMatch(/[^\r]\n/);
    const parsed = parseRawMessage(raw);
    expect([parsed.body, parsed.headers["in-reply-to"]]).toEqual([base.body, undefined]);

    const rep = buildRawMessage({
      ...base, subject: "Re: Quick idea for Acme", body: "Third note.\n",
      inReplyTo: "<m2@mail.example>", references: ["<m1@mail.example>", "m2@mail.example"],
    });
    const repHead = text(rep).split("\r\n\r\n")[0]!;
    expect(repHead).toContain("\r\nIn-Reply-To: <m2@mail.example>\r\nReferences: <m1@mail.example> <m2@mail.example>");
    expect(repHead.split("\r\n").at(-1)).toBe("References: <m1@mail.example> <m2@mail.example>");

    const ids = Array.from({ length: 12 }, (_, n) => `<message-number-${n}-with-a-long-id@mail.example>`);
    const folded = buildRawMessage({ ...base, inReplyTo: ids.at(-1)!, references: ids });
    expect([text(folded).split("\r\n").every((l) => l.length <= 998),
      text(folded).split("\r\n\r\n")[0]!.split("\r\n").every((l) => l.length <= 78),
      parseRawMessage(folded).headers.references]).toEqual([true, true, ids.join(" ")]);

    const subject = "Idée rapide pour Café Müller — 日本語のご案内 and a rather long tail to force more than one encoded word";
    const uni = buildRawMessage({ ...base, subject, fromName: "Zoë Müller" }), uHead = text(uni).split("\r\n\r\n")[0]!;
    expect(uHead).toMatch(/Subject: =\?UTF-8\?B\?/);
    expect(uHead.split("\r\n").every((l) => l.length <= 78)).toBe(true);
    expect(parseRawMessage(uni).headers).toMatchObject({ subject, from: "Zoë Müller <sam@sender.example>" });

    const lookalike = "=?UTF-8?B?SGVsbG8=?= from Acme", lit = buildRawMessage({ ...base, subject: lookalike });
    expect([text(lit).split("\r\n\r\n")[0]!.includes(`Subject: ${lookalike}`), parseRawMessage(lit).headers.subject])
      .toEqual([false, lookalike]);

    const body = `Café ${"é".repeat(60)} = sign\nline with trailing space \nlast ${"word ".repeat(40)}\n`;
    const enc = encodeQuotedPrintable(body);
    expect([enc.split("\r\n").every((l) => l.length <= 76), /[^\x20-\x7e\r\n]/.test(enc),
      decodeQuotedPrintable(enc).replace(/\r\n/g, "\n"), parseRawMessage(buildRawMessage({ ...base, body })).body])
      .toEqual([true, false, body, body]);

    const q = Buffer.from(
      "Subject: =?UTF-8?Q?Caf=C3=A9_au_lait?=\r\n =?UTF-8?B?4pyT?=\r\nX-Other: plain\r\n\r\nbody").toString("base64url");
    expect(parseRawMessage(q)).toMatchObject({ headers: { subject: "Café au lait✓", "x-other": "plain" }, body: "body" });
  });

  it.each<[string, Partial<RawMessageInput>]>([
    ["from name crlf", { fromName: "Sam\r\nBcc: x@y.z" }], ["from name quote", { fromName: 'Sam"' }],
    ["from name angle", { fromName: "Sam <x@y.z>" }], ["from name lf", { fromName: "Sam\nX" }],
    ["from addr crlf", { fromAddress: "a@b.c\r\nBcc: x@y.z" }], ["from addr space", { fromAddress: "a b@c.d" }],
    ["to crlf", { to: "pat@acme.example\r\nBcc: x@y.z" }], ["to list", { to: "a@b.c, d@e.f" }], ["to nul", { to: "a\0@b.c" }],
    ["subject crlf", { subject: "Hello\r\nBcc: x@y.z" }], ["subject lf", { subject: "Hello\nBcc: x@y.z" }],
    ["subject nul", { subject: "Hello\0" }], ["unsub crlf", { unsubscribeUrl: "https://hub.example/u/t\r\nBcc: x@y.z" }],
    ["unsub scheme", { unsubscribeUrl: "javascript:alert(1)" }], ["send id crlf", { sendId: "abc\r\nBcc: x" }],
    ["in-reply-to crlf", { inReplyTo: "<a@b.c>\r\nBcc: x@y.z" }],
    ["refs lf", { inReplyTo: "<a@b.c>", references: ["<a@b.c>", "<d@e.f>\nBcc: x@y.z"] }],
    ["refs without in-reply-to", { references: ["<a@b.c>"] }], ["invalid date", { date: new Date(Number.NaN) }],
  ])("refuses %s", (_label, change) => { expect(() => buildRawMessage({ ...base, ...change })).toThrow(MimeError); });
});
