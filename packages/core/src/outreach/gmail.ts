// OS-21: Gmail API v1 client over injected fetch. Tokens stay in Authorization headers; responses capped at 1 MiB.
import { z } from "zod";
import { secureUrlProblem } from "../edge/auth.js";
import {
  GmailRequestFailed, isRateLimitError,
  type GmailCallOptions, type GmailMessageMetadata, type GmailPort,
} from "./gmail-port.js";

export const GMAIL_DEFAULT_BASE_URL = "https://gmail.googleapis.com";
export const GMAIL_RESPONSE_LIMIT_BYTES = 1024 * 1024;
export const REAL_GOOGLE_CALL_IN_TEST = "real_google_call_in_test";
const TOO_LARGE = Symbol("too large");
type Fetch = (input: string, init: RequestInit) => Promise<Response>;

export const gmailClientConfigSchema = z.strictObject({
  baseUrl: z.string().superRefine((v, ctx) => {
    const problem = secureUrlProblem("baseUrl", v);
    if (problem) ctx.addIssue({ code: "custom", message: problem });
  }).default(GMAIL_DEFAULT_BASE_URL),
});
export type GmailClientConfig = z.input<typeof gmailClientConfigSchema>;

async function readJson(response: Response): Promise<unknown> {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if ((size += value.byteLength) > GMAIL_RESPONSE_LIMIT_BYTES) { await reader.cancel().catch(() => {}); return TOO_LARGE; }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  try { return size === 0 ? null : JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { return null; }
}

const word = (v: unknown) => (typeof v === "string" && /^[A-Za-z]{1,60}$/.test(v) ? v.toLowerCase() : null);
const obj = (v: unknown) => (v !== null && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : null);
// Only HTTP status and one letters-only reason word are kept; never provider message text.
function failure(status: number, body: unknown): GmailRequestFailed {
  const err = obj(obj(body)?.error);
  const first = Array.isArray(err?.errors) ? obj(err.errors[0]) : null;
  const reason = word(first?.reason) ?? word(err?.status);
  return new GmailRequestFailed(`google_${status}${reason ? `_${reason}` : ""}`,
    status >= 500 || isRateLimitError(status, reason), status, reason);
}

const idStr = z.string().min(1).max(100);
const labels = z.array(z.string().max(100)).max(100).default([]);
const sendSchema = z.object({ id: idStr, threadId: idStr, labelIds: labels });
const messageSchema = sendSchema.extend({
  payload: z.object({ headers: z.array(z.object({ name: z.string().max(200), value: z.string().max(10_000) })).max(200).default([]) })
    .default({ headers: [] }),
});
const threadSchema = z.object({ messages: z.array(messageSchema).max(500).default([]) });
const historySchema = z.object({
  history: z.array(z.object({ messagesAdded: z.array(z.object({ message: sendSchema })).default([]) })).max(1000).default([]),
  nextPageToken: z.string().min(1).max(4096).optional(), historyId: z.string().min(1).max(40),
});
const profileSchema = z.object({ emailAddress: z.string().min(3).max(254), historyId: z.string().min(1).max(40) });

const toMeta = (msg: z.infer<typeof messageSchema>, wanted: ReadonlySet<string>): GmailMessageMetadata => {
  const headers: Record<string, string> = {};
  for (const { name, value } of msg.payload.headers) {
    const key = name.toLowerCase();
    if (wanted.has(key)) headers[key] ??= value;
  }
  return { id: msg.id, threadId: msg.threadId, labelIds: msg.labelIds, headers };
};

export function createGmailClient(deps: { readonly config?: GmailClientConfig; readonly fetch?: Fetch } = {}): GmailPort {
  const parsed = gmailClientConfigSchema.safeParse(deps.config ?? {});
  if (!parsed.success) throw new Error(`Invalid Gmail config: ${parsed.error.issues.map((i) => i.message).join("; ")}`);
  const users = `${parsed.data.baseUrl.replace(/\/+$/, "")}/gmail/v1/users/me`;
  const doFetch: Fetch = deps.fetch ?? ((input, init) => fetch(input, init));
  const metaPath = (kind: "messages" | "threads", id: string, names: readonly string[]) =>
    `/${kind}/${encodeURIComponent(id)}?format=metadata&${names.map((n) => `metadataHeaders=${encodeURIComponent(n)}`).join("&")}`;

  async function req<T>(
    method: "GET" | "POST", path: string, token: string, schema: z.ZodType<T>,
    opts: { json?: unknown; options?: GmailCallOptions | undefined; on404?: "null" | "expired" } = {},
  ): Promise<T | null> {
    let [status, body]: [number, unknown] = [0, null];
    try {
      const res = await doFetch(`${users}${path}`, {
        method, redirect: "manual",
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json",
          ...(opts.json === undefined ? {} : { "Content-Type": "application/json" }) },
        ...(opts.json === undefined ? {} : { body: JSON.stringify(opts.json) }),
        ...(opts.options?.signal ? { signal: opts.options.signal } : {}),
      });
      [status, body] = [res.status, await readJson(res)];
    } catch (error) {
      if (error instanceof Error && error.message === REAL_GOOGLE_CALL_IN_TEST) throw error;
      throw new GmailRequestFailed("gmail_network", true); // drop cause: may hold URL
    }
    if (body === TOO_LARGE) throw new GmailRequestFailed("gmail_response_too_large", false, status);
    if (status === 404 && opts.on404 === "null") return null;
    if (status === 404 && opts.on404 === "expired") throw new GmailRequestFailed("history_expired", false, 404);
    if (status < 200 || status >= 300) throw failure(status, body);
    const out = schema.safeParse(body);
    if (!out.success) throw new GmailRequestFailed("gmail_unreadable_response", true, status);
    return out.data;
  }

  return {
    send: async (token, input, options) => (await req("POST", "/messages/send", token, sendSchema,
      { json: { raw: input.raw, ...(input.threadId === undefined ? {} : { threadId: input.threadId }) }, options }))!,
    async getMessageHeaders(token, id, names, options) {
      const msg = await req("GET", metaPath("messages", id, names), token, messageSchema, { options, on404: "null" });
      return msg ? toMeta(msg, new Set(names.map((n) => n.toLowerCase()))) : null;
    },
    async getThreadHeaders(token, id, names, options) {
      const thread = await req("GET", metaPath("threads", id, names), token, threadSchema, { options, on404: "null" });
      if (!thread) return null;
      const wanted = new Set(names.map((n) => n.toLowerCase()));
      return thread.messages.map((m) => toMeta(m, wanted));
    },
    async listHistory(token, input, options) {
      const q = new URLSearchParams({ startHistoryId: input.startHistoryId, historyTypes: "messageAdded", maxResults: "100" });
      if (input.pageToken !== undefined) q.set("pageToken", input.pageToken);
      const page = (await req("GET", `/history?${q.toString()}`, token, historySchema, { options, on404: "expired" }))!;
      return { messages: page.history.flatMap((e) => e.messagesAdded.map((a) => a.message)),
        historyId: page.historyId, nextPageToken: page.nextPageToken ?? null };
    },
    getProfile: async (token, options) => (await req("GET", "/profile", token, profileSchema, { options }))!,
  };
}
