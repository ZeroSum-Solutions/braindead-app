// OS-19: pure inbound header classification (metadata only, never body).
export interface InboundMessage {
  readonly id: string; readonly threadId: string;
  readonly labelIds: readonly string[]; readonly headers: Readonly<Record<string, string>>;
}
export interface ClassifyContext {
  readonly mailboxAddress: string; readonly ownMessageIds: ReadonlySet<string>;
  readonly prospectByThread: ReadonlyMap<string, string>; readonly prospectByAddress: ReadonlyMap<string, string>;
}
export type InboundKind = "bounce" | "auto_reply" | "owner_reply" | "reply";
export type Classification =
  | { readonly kind: "own" } | { readonly kind: "unmatched" }
  | { readonly kind: InboundKind; readonly prospectId: string };

/** Lower-case addresses from a header (linear tokenizer avoids ReDoS). */
export function addressesIn(value: string | undefined): string[] {
  if (!value) return [];
  const found: string[] = [];
  for (const raw of value.split(/[\s,;"()]/)) {
    const open = raw.lastIndexOf("<");
    const token = (open !== -1 ? raw.slice(open + 1) : raw).replace(/>$/, "");
    const at = token.indexOf("@");
    if (at > 0 && at < token.length - 1 && !token.includes("<") && !token.includes(">")) found.push(token.toLowerCase());
  }
  return found;
}

export function parseContentType(value: string | undefined): { readonly type: string; readonly params: ReadonlyMap<string, string> } {
  const params = new Map<string, string>();
  const text = value ?? "";
  let i = 0;
  const seg = (): string => {
    let [out, quoted] = ["", false];
    for (; i < text.length; i += 1) {
      const ch = text[i]!;
      if (quoted) {
        if (ch === "\\" && i + 1 < text.length) { out += text[(i += 1)]; continue; }
        if (ch === '"') quoted = false; else out += ch;
      } else if (ch === '"') quoted = true;
      else if (ch === ";") break;
      else out += ch;
    }
    i += 1;
    return out;
  };
  const type = seg().trim().toLowerCase();
  while (i < text.length) {
    const rest = text.slice(i);
    const [eq, semi] = [rest.indexOf("="), rest.indexOf(";")];
    if (eq === -1 || (semi !== -1 && semi < eq)) { seg(); continue; }
    const name = rest.slice(0, eq).trim().toLowerCase();
    i += eq + 1;
    const param = seg().trim();
    if (name && !params.has(name)) params.set(name, param);
  }
  return { type, params };
}

export function isBounce(headers: Readonly<Record<string, string>>): boolean {
  const from = addressesIn(headers.from)[0];
  if (from && ["mailer-daemon", "postmaster"].includes(from.slice(0, from.lastIndexOf("@")))) return true;
  if ((headers["x-failed-recipients"] ?? "").trim() !== "") return true;
  const ct = parseContentType(headers["content-type"]);
  return ct.type === "multipart/report" && (ct.params.get("report-type") ?? "").trim().toLowerCase() === "delivery-status";
}
export const isAutoReply = (headers: Readonly<Record<string, string>>): boolean => {
  const v = headers["auto-submitted"];
  return v !== undefined && v.trim().toLowerCase() !== "no";
};

export function classifyInbound(message: InboundMessage, ctx: ClassifyContext): Classification {
  if (ctx.ownMessageIds.has(message.id)) return { kind: "own" };
  const h = message.headers;
  const inThread = ctx.prospectByThread.get(message.threadId);
  if (isBounce(h)) {
    const id = inThread ?? addressesIn(h["x-failed-recipients"]).map((a) => ctx.prospectByAddress.get(a)).find(Boolean);
    return id ? { kind: "bounce", prospectId: id } : { kind: "unmatched" };
  }
  const sender = addressesIn(h.from)[0];
  const prospectId = inThread ?? (sender ? ctx.prospectByAddress.get(sender) : undefined);
  if (!prospectId) return { kind: "unmatched" };
  if (isAutoReply(h)) return { kind: "auto_reply", prospectId };
  return { kind: inThread !== undefined && message.labelIds.includes("SENT") ? "owner_reply" : "reply", prospectId };
}
