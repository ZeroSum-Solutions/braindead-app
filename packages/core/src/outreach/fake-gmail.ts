// OS-25: in-memory Gmail + Google token endpoint for tests.
import {
  GmailRequestFailed, isRateLimitError,
  type GmailCallOptions, type GmailHistoryPage, type GmailMessageMetadata, type GmailPort, type GmailSendResult,
} from "./gmail-port.js";
import { parseRawMessage } from "./mime.js";

export type FakeOp = "send" | "getMessage" | "getThread" | "history" | "profile" | "refresh";
export type FakeOutcome =
  | "accept" | "timeout_before" | "timeout_after" | "history_404"
  | { readonly status: 400 | 401 | 404 | 429 | 500 | 503 }
  | { readonly status: 403; readonly reason: string } | { readonly status: "invalid_grant" };
export interface FakeSentMessage {
  readonly mailbox: string; readonly id: string; readonly threadId: string; readonly to: string;
  readonly subject: string; readonly body: string; readonly headers: Readonly<Record<string, string>>;
  readonly raw: string; readonly at: Date;
}
export interface FakeCall { readonly op: FakeOp; readonly mailbox: string | null; }
interface StoredMessage {
  readonly id: string; readonly threadId: string; readonly labelIds: string[];
  readonly headers: Record<string, string>; readonly historyId: number; readonly at: Date;
}
interface Mailbox {
  readonly address: string; readonly refreshToken: string; historyId: number; oldestHistoryId: number;
  readonly messages: Map<string, StoredMessage>; readonly threads: Map<string, string[]>;
  readonly script: Map<FakeOp, FakeOutcome[]>; historyPageSize: number;
}
const normSubj = (s: string) => s.replace(/^(\s*re:\s*)+/i, "").trim().toLowerCase();

export class FakeGmail implements GmailPort {
  readonly sent: FakeSentMessage[] = [];
  readonly calls: FakeCall[] = [];
  readonly revoked: string[] = [];
  readonly accessTokens: string[] = [];
  private readonly mailboxes = new Map<string, Mailbox>();
  private readonly tokens = new Map<string, string>();
  private counter = 0;

  constructor(private readonly clock: { now(): Date }) {}
  private next = (p: string) => `${p}${(this.counter += 1)}`;
  private box(address: string): Mailbox {
    const b = this.mailboxes.get(address.toLowerCase());
    if (!b) throw new Error(`FakeGmail has no mailbox ${address}`);
    return b;
  }
  addMailbox(address: string, refreshToken = `fake-refresh-${address}`): string {
    const key = address.toLowerCase();
    this.mailboxes.set(key, { address: key, refreshToken, historyId: 1000, oldestHistoryId: 0,
      messages: new Map(), threads: new Map(), script: new Map(), historyPageSize: 100 });
    return refreshToken;
  }
  script(address: string, op: FakeOp, ...outcomes: FakeOutcome[]): void {
    const b = this.box(address);
    b.script.set(op, [...(b.script.get(op) ?? []), ...outcomes]);
  }
  setHistoryPageSize(address: string, size: number) { this.box(address).historyPageSize = size; }
  expireHistoryThrough(address: string, historyId: number) { this.box(address).oldestHistoryId = historyId; }
  deleteThread(address: string, threadId: string) {
    const b = this.box(address);
    for (const id of b.threads.get(threadId) ?? []) b.messages.delete(id);
    b.threads.delete(threadId);
  }
  private take(box: Mailbox | null, op: FakeOp): FakeOutcome {
    this.calls.push({ op, mailbox: box?.address ?? null });
    return box?.script.get(op)?.shift() ?? "accept";
  }
  private fail(outcome: FakeOutcome): never {
    if (typeof outcome === "object") {
      if (outcome.status === "invalid_grant") throw new GmailRequestFailed("invalid_grant", false, 400);
      const reason = "reason" in outcome ? outcome.reason : null;
      const lower = reason?.toLowerCase() ?? null;
      throw new GmailRequestFailed(`google_${outcome.status}${lower ? `_${lower}` : ""}`,
        outcome.status >= 500 || isRateLimitError(outcome.status, lower), outcome.status, reason);
    }
    throw new GmailRequestFailed("gmail_network", true);
  }
  private begin(token: string, op: FakeOp, opts?: GmailCallOptions, check = true) {
    if (opts?.signal?.aborted) throw new GmailRequestFailed("gmail_network", true);
    const addr = this.tokens.get(token);
    const box = addr === undefined ? null : this.box(addr);
    const outcome = this.take(box, op);
    if (!box) throw new GmailRequestFailed("google_401", false, 401);
    if (check && outcome !== "accept") this.fail(outcome);
    return { box, outcome };
  }
  private store(box: Mailbox, input: { threadId: string; labelIds: string[]; headers: Record<string, string> }) {
    const msg: StoredMessage = { id: this.next("msg-"), ...input, historyId: (box.historyId += 1), at: this.clock.now() };
    box.messages.set(msg.id, msg);
    box.threads.set(msg.threadId, [...(box.threads.get(msg.threadId) ?? []), msg.id]);
    return msg;
  }
  private meta(msg: StoredMessage, names: readonly string[]): GmailMessageMetadata {
    const wanted = new Set(names.map((n) => n.toLowerCase()));
    return { id: msg.id, threadId: msg.threadId, labelIds: [...msg.labelIds],
      headers: Object.fromEntries(Object.entries(msg.headers).filter(([k]) => wanted.has(k))) };
  }

  readonly oauth = {
    refreshAccessToken: async (refreshToken: string) => {
      const box = [...this.mailboxes.values()].find((b) => b.refreshToken === refreshToken) ?? null;
      const outcome = this.take(box, "refresh");
      if (!box) throw new GmailRequestFailed("invalid_grant", false, 400);
      if (outcome !== "accept") this.fail(outcome);
      const accessToken = `fake-access-${this.next("")}-${box.address}`;
      this.tokens.set(accessToken, box.address);
      this.accessTokens.push(accessToken);
      return { accessToken, expiresInSeconds: 3600 };
    },
    revoke: async (refreshToken: string) => { this.revoked.push(refreshToken); },
  };

  async send(
    tok: string, input: { readonly raw: string; readonly threadId?: string }, opts?: GmailCallOptions,
  ): Promise<GmailSendResult> {
    const { box, outcome } = this.begin(tok, "send", opts, false);
    if (outcome !== "accept" && outcome !== "timeout_after") this.fail(outcome);
    const parsed = parseRawMessage(input.raw);
    const subject = parsed.headers.subject ?? "";
    const thread = input.threadId === undefined ? undefined : box.threads.get(input.threadId);
    const first = thread === undefined ? undefined : box.messages.get(thread[0]!);
    const joins = thread && first && parsed.headers["in-reply-to"] !== undefined
      && parsed.headers.references !== undefined && normSubj(first.headers.subject ?? "") === normSubj(subject);
    const threadId = joins ? input.threadId! : this.next("thr-");
    const headers = { ...parsed.headers, "message-id": `<${this.next("fake-")}@mail.fake.example>` };
    const stored = this.store(box, { threadId, labelIds: ["SENT"], headers });
    this.sent.push({ mailbox: box.address, id: stored.id, threadId, to: parsed.headers.to ?? "",
      subject, body: parsed.body, headers, raw: input.raw, at: stored.at });
    if (outcome === "timeout_after") this.fail("timeout_after");
    return { id: stored.id, threadId, labelIds: ["SENT"] };
  }
  async getMessageHeaders(tok: string, id: string, names: readonly string[], opts?: GmailCallOptions) {
    const msg = this.begin(tok, "getMessage", opts).box.messages.get(id);
    return msg ? this.meta(msg, names) : null;
  }
  async getThreadHeaders(tok: string, id: string, names: readonly string[], opts?: GmailCallOptions) {
    const { box } = this.begin(tok, "getThread", opts);
    const ids = box.threads.get(id);
    return ids === undefined ? null : ids.map((mid) => this.meta(box.messages.get(mid)!, names));
  }
  async listHistory(
    tok: string, input: { readonly startHistoryId: string; readonly pageToken?: string }, opts?: GmailCallOptions,
  ): Promise<GmailHistoryPage> {
    const { box, outcome } = this.begin(tok, "history", opts, false);
    const start = Number(input.startHistoryId);
    if (outcome === "history_404" || !Number.isFinite(start) || start < box.oldestHistoryId)
      throw new GmailRequestFailed("history_expired", false, 404);
    if (outcome !== "accept") this.fail(outcome);
    const after = [...box.messages.values()].filter((m) => m.historyId > start).sort((a, b) => a.historyId - b.historyId);
    const offset = input.pageToken === undefined ? 0 : Number(input.pageToken);
    const page = after.slice(offset, offset + box.historyPageSize);
    return { messages: page.map(({ id, threadId, labelIds }) => ({ id, threadId, labelIds })),
      historyId: String(box.historyId),
      nextPageToken: offset + box.historyPageSize < after.length ? String(offset + box.historyPageSize) : null };
  }
  async getProfile(tok: string, opts?: GmailCallOptions) {
    const { box } = this.begin(tok, "profile", opts);
    return { emailAddress: box.address, historyId: String(box.historyId) };
  }

  sentTo = (addr: string) => this.sent.filter((m) => m.to.toLowerCase() === addr.toLowerCase());
  sendCalls = () => this.calls.filter((c) => c.op === "send").length;
  currentHistoryId = (addr: string) => String(this.box(addr).historyId);
  receive(
    addr: string,
    input: { from: string; subject?: string; threadId?: string; headers?: Record<string, string>; labels?: string[] },
  ) {
    const b = this.box(addr);
    const threadId = input.threadId !== undefined && b.threads.has(input.threadId) ? input.threadId : this.next("thr-");
    const msg = this.store(b, { threadId, labelIds: input.labels ?? ["INBOX"],
      headers: { from: input.from, subject: input.subject ?? "Re: hello",
        "message-id": `<${this.next("in-")}@mail.fake.example>`, ...input.headers } });
    return { id: msg.id, threadId };
  }
  reply = (addr: string, threadId: string, from: string, headers: Record<string, string> = {}) =>
    this.receive(addr, { from, threadId, headers });
  bounce = (addr: string, threadId: string | undefined, failed: string) => this.receive(addr, {
    from: "Mail Delivery Subsystem <mailer-daemon@googlemail.com>", subject: "Delivery Status Notification (Failure)",
    ...(threadId === undefined ? {} : { threadId }),
    headers: { "x-failed-recipients": failed, "auto-submitted": "auto-replied",
      "content-type": 'multipart/report; report-type=delivery-status; boundary="b"' },
  });
  outOfOffice = (addr: string, threadId: string, from: string) =>
    this.receive(addr, { from, threadId, subject: "Automatic reply", headers: { "auto-submitted": "auto-replied" } });
}
