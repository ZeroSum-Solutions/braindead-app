// M5 Twilio webhooks (twilio.md T-6, T-8): HMAC-SHA1 checks and TwiML output.
import { createHmac } from "node:crypto";
import { z } from "zod";
import { anyHmacMatch } from "./http.js";

export const TWILIO_WEBHOOK_BODY_LIMIT = 64 * 1024;
export const TWILIO_OPTED_OUT_ERROR = "21610";
export const twilioAuthTokenSchema = z.string().regex(/^[0-9a-f]{32}$/i, "A Twilio auth token is 32 hex characters");
export const twilioAccountSidSchema = z.string().regex(/^AC[0-9a-f]{32}$/, "A Twilio account SID is AC and 32 hex characters");
const messageSidSchema = z.string().regex(/^(SM|MM)[0-9a-f]{32}$/);
export interface TwilioAuthTokens { readonly current: string; readonly previous?: string | undefined }

const signedText = (url: string, params: URLSearchParams) =>
  url + [...params.entries()]
    .sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0))
    .map(([k, v]) => k + v).join("");
const sign = (token: string, text: string) => createHmac("sha1", token).update(text, "utf8").digest();

export const signTwilioRequest = (authToken: string, url: string, params: URLSearchParams) =>
  sign(authToken, signedText(url, params)).toString("base64");
export function verifyTwilioSignature(input: {
  readonly tokens: TwilioAuthTokens; readonly url: string;
  readonly params: URLSearchParams; readonly signature: string | undefined;
}): boolean {
  const { signature } = input;
  if (!signature || signature.length > 200 || !/^[A-Za-z0-9+/]+={0,2}$/.test(signature)) return false;
  const text = signedText(input.url, input.params);
  return anyHmacMatch(Buffer.from(signature, "base64"), input.tokens, (t) => sign(t, text));
}
export function parseTwilioForm(body: Uint8Array): URLSearchParams | null {
  try { return new URLSearchParams(new TextDecoder("utf-8", { fatal: true }).decode(body)); } catch { return null; }
}
export const formFields = (params: URLSearchParams): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [k, v] of params) if (!(k in out)) out[k] = v;
  return out;
};

export const twilioStatusCallbackSchema = z.object({
  AccountSid: twilioAccountSidSchema, MessageSid: messageSidSchema,
  MessageStatus: z.string().transform((v) => v.toLowerCase()).pipe(z.string().regex(/^[a-z_]{1,40}$/)),
  ErrorCode: z.string().max(10).optional().transform((v) => v || null).pipe(z.string().regex(/^[0-9]{1,10}$/).nullable()),
  To: z.string().min(1).max(64),
});
export type TwilioStatusCallback = z.infer<typeof twilioStatusCallbackSchema>;
export const twilioInboundSchema = z.object({
  AccountSid: twilioAccountSidSchema, MessageSid: messageSidSchema,
  From: z.string().min(1).max(64), To: z.string().min(1).max(64), Body: z.string().max(1600).default(""),
});
export type TwilioInbound = z.infer<typeof twilioInboundSchema>;

const XML_ESC: Readonly<Record<string, string>> = { "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" };
export const twiml = (reply: string | null): string => {
  const body = reply === null ? "<Response/>" : `<Response><Message>${reply.replace(/[<>&"']/g, (c) => XML_ESC[c]!)}</Message></Response>`;
  return `<?xml version="1.0" encoding="UTF-8"?>${body}`;
};
