// OS-21: Gmail adapter seam; never stores or logs tokens.
export interface GmailCallOptions { readonly signal?: AbortSignal; }
export class GmailRequestFailed extends Error {
  constructor(
    readonly code: string, readonly retry: boolean,
    readonly status: number | null = null, readonly reason: string | null = null,
  ) { super(`Gmail request failed: ${code}`); this.name = "GmailRequestFailed"; }
}
export interface GmailSendResult { readonly id: string; readonly threadId: string; readonly labelIds: readonly string[]; }
export interface GmailMessageMetadata {
  readonly id: string; readonly threadId: string;
  readonly labelIds: readonly string[]; readonly headers: Readonly<Record<string, string>>;
}
export interface GmailHistoryMessage { readonly id: string; readonly threadId: string; readonly labelIds: readonly string[]; }
export interface GmailHistoryPage {
  readonly messages: readonly GmailHistoryMessage[]; readonly historyId: string; readonly nextPageToken: string | null;
}

type Opts = GmailCallOptions;
export interface GmailPort {
  send(tok: string, input: { readonly raw: string; readonly threadId?: string }, opts?: Opts): Promise<GmailSendResult>;
  getMessageHeaders(tok: string, id: string, names: readonly string[], opts?: Opts): Promise<GmailMessageMetadata | null>;
  getThreadHeaders(tok: string, id: string, names: readonly string[], opts?: Opts): Promise<GmailMessageMetadata[] | null>;
  listHistory(tok: string, input: { readonly startHistoryId: string; readonly pageToken?: string }, opts?: Opts): Promise<GmailHistoryPage>;
  getProfile(tok: string, opts?: Opts): Promise<{ readonly emailAddress: string; readonly historyId: string }>;
}

export const INBOUND_HEADER_NAMES: readonly string[] = Object.freeze([
  "From", "To", "Auto-Submitted", "X-Failed-Recipients", "Content-Type", "Message-ID", "In-Reply-To", "X-Zs-Ref", "Subject",
]);
export const isRateLimitError = (status: number | null, reason: string | null) =>
  status === 429 || (status === 403 && (reason === "ratelimitexceeded" || reason === "userratelimitexceeded"));
export const isAuthError = (status: number | null, reason: string | null, code?: string) =>
  code === "invalid_grant" || status === 401 || (status === 403 && reason === "insufficientpermissions");
