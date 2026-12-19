// OS-17: RFC 5322/2045/2047 outgoing message builder and decoder. Rejects CR/LF/NUL in headers.
export class MimeError extends Error {
  constructor(message: string) { super(message); this.name = "MimeError"; }
}
export interface RawMessageInput {
  readonly fromName: string; readonly fromAddress: string; readonly to: string; readonly subject: string;
  readonly body: string; readonly date: Date; readonly sendId: string; readonly unsubscribeUrl: string;
  readonly inReplyTo?: string; readonly references?: readonly string[];
}
export interface ParsedMessage {
  readonly headers: Readonly<Record<string, string>>;
  readonly headerList: ReadonlyArray<readonly [string, string]>;
  readonly body: string;
}

const CRLF = "\r\n";
const BAD_HDR = /[\r\n\0]/;
const ASCII = /^[\x20-\x7e]*$/;
const ADDRESS = /^[^\s<>,;"@]+@[^\s<>,;"@]+$/;
const safe = (name: string, val: string) => {
  if (BAD_HDR.test(val)) throw new MimeError(`${name} holds a line break or NUL`);
  return val;
};
const address = (name: string, val: string) => {
  if (BAD_HDR.test(val) || !ADDRESS.test(val)) throw new MimeError(`${name} is not a plain address`);
  return val;
};
const messageId = (val: string) => {
  const bare = safe("Message-ID", val).trim().replace(/^<|>$/g, "");
  if (!bare || /[\s<>]/.test(bare)) throw new MimeError("Message-ID is not a message id");
  return `<${bare}>`;
};

function wrap(parts: readonly string[], limit: number, sepLen: number, joiner: string, hard = false): string {
  const lines: string[] = [];
  let cur = parts[0] ?? "";
  for (const part of parts.slice(1)) {
    if (cur.length + sepLen + part.length > limit) { lines.push(cur); cur = part; }
    else cur += (hard ? "" : " ") + part;
  }
  return [...lines, cur].join(joiner);
}

/** RFC 2047 UTF-8 B-encoding; also encodes plain ASCII containing `=?` so input is never re-decoded. */
export function encodeHeaderText(value: string): string {
  if (ASCII.test(value) && !value.includes("=?")) return value;
  const words: string[] = [];
  let [chunk, size] = ["", 0];
  for (const ch of value) {
    const b = Buffer.byteLength(ch, "utf8");
    if (size + b > 42) { words.push(chunk); chunk = ""; size = 0; }
    chunk += ch;
    size += b;
  }
  if (chunk) words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w, "utf8").toString("base64")}?=`).join(`${CRLF} `);
}

const header = (name: string, value: string) => {
  const line = `${name}: ${value}`;
  return line.length <= 78 || value.includes(CRLF) ? line : wrap(line.split(" "), 78, 1, `${CRLF} `);
};

export const encodeQuotedPrintable = (text: string): string =>
  text.replace(/\r\n|\r|\n/g, "\n").split("\n").map((line) => {
    const bytes = Buffer.from(line, "utf8");
    const toks = Array.from(bytes, (b, i) =>
      (b >= 33 && b <= 126 && b !== 61) || ((b === 32 || b === 9) && i < bytes.length - 1)
        ? String.fromCharCode(b) : `=${b.toString(16).toUpperCase().padStart(2, "0")}`);
    return wrap(toks, 75, 0, `=${CRLF}`, true);
  }).join(CRLF);

const decodeHexBytes = (src: string, underscoreSpace = false): string => {
  const bytes: number[] = [];
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i]!;
    if (underscoreSpace && ch === "_") bytes.push(32);
    else if (ch === "=" && /^[0-9A-Fa-f]{2}$/.test(src.slice(i + 1, i + 3))) {
      bytes.push(Number.parseInt(src.slice(i + 1, i + 3), 16));
      i += 2;
    } else bytes.push(...Buffer.from(ch, "utf8"));
  }
  return Buffer.from(bytes).toString("utf8");
};
export const decodeQuotedPrintable = (text: string): string => decodeHexBytes(text.replace(/=\r?\n/g, ""));
export const decodeHeaderText = (value: string): string =>
  value.replace(/(=\?[^?\s]+\?[BbQq]\?[^?\s]*\?=)\s+(?==\?)/g, "$1")
    .replace(/=\?([^?\s]+)\?([BbQq])\?([^?\s]*)\?=/g, (_w, _cs: string, enc: string, text: string) =>
      enc.toUpperCase() === "B" ? Buffer.from(text, "base64").toString("utf8") : decodeHexBytes(text, true));

export function buildRawMessage(input: RawMessageInput): string {
  safe("display name", input.fromName);
  if (/["<>\\]/.test(input.fromName) || !input.fromName.trim())
    throw new MimeError("display name holds a character a From header cannot carry");
  safe("subject", input.subject);
  if (!/^https?:\/\/[^\s<>]+$/.test(safe("unsubscribe URL", input.unsubscribeUrl)))
    throw new MimeError("The unsubscribe URL is not a URL");
  if (!/^[A-Za-z0-9-]{1,64}$/.test(safe("send id", input.sendId))) throw new MimeError("The send id is not a plain id");
  if (Number.isNaN(input.date.getTime())) throw new MimeError("The message date is not a date");
  const from = ASCII.test(input.fromName) ? `"${input.fromName}"` : encodeHeaderText(input.fromName);
  const lines = [
    header("From", `${from} <${address("from address", input.fromAddress)}>`),
    header("To", address("recipient", input.to)), header("Subject", encodeHeaderText(input.subject)),
    `Date: ${input.date.toUTCString().replace(/ GMT$/, " +0000")}`, "MIME-Version: 1.0",
    'Content-Type: text/plain; charset="UTF-8"', "Content-Transfer-Encoding: quoted-printable",
    `List-Unsubscribe: <${input.unsubscribeUrl}>`, "List-Unsubscribe-Post: List-Unsubscribe=One-Click", `X-Zs-Ref: ${input.sendId}`,
  ];
  if (input.inReplyTo !== undefined) {
    lines.push(header("In-Reply-To", messageId(input.inReplyTo)));
    lines.push(header("References", (input.references ?? [input.inReplyTo]).map(messageId).join(" ")));
  } else if (input.references?.length) throw new MimeError("References need In-Reply-To");
  return Buffer.from(`${lines.join(CRLF)}${CRLF}${CRLF}${encodeQuotedPrintable(input.body)}`, "utf8").toString("base64url");
}

export function parseRawMessage(raw: string): ParsedMessage {
  const text = Buffer.from(raw, "base64url").toString("utf8");
  const split = text.indexOf(`${CRLF}${CRLF}`);
  const [head, rest] = split < 0 ? [text, ""] : [text.slice(0, split), text.slice(split + 4)];
  const headerList: Array<readonly [string, string]> = [];
  const headers: Record<string, string> = {};
  for (const line of head.replace(/\r\n[ \t]+/g, " ").split(CRLF)) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const [name, value] = [line.slice(0, colon), decodeHeaderText(line.slice(colon + 1).trim())];
    headerList.push([name, value]);
    headers[name.toLowerCase()] ??= value;
  }
  const enc = (headers["content-transfer-encoding"] ?? "7bit").toLowerCase();
  const body = (enc === "quoted-printable" ? decodeQuotedPrintable(rest) : rest).replace(/\r\n/g, "\n");
  return { headers, headerList, body };
}
