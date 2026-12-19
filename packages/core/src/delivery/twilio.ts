// M5 Twilio SMS adapter behind DeliveryProvider (twilio.md T-1..T-5, T-9).
import { z } from "zod";
import { asRecord, classifyHttpOutcome, parseEnvKeys, parseOrThrow, postProvider, secureUrlField, type Fetch } from "./http.js";
import type { DeliveryProvider, ProviderLookupOutcome, ProviderSendOutcome, ProviderSendRequest } from "./provider.js";

export const TWILIO_DEFAULT_BASE_URL = "https://api.twilio.com";
export const TWILIO_BODY_MAX = 1600;
export const TWILIO_DEFAULT_OUTCOME_WAIT_MS = 86_400_000;
export const TWILIO_MAX_OUTCOME_WAIT_MS = 259_200_000;
const SID_RE = /^(SM|MM)[0-9a-f]{32}$/;
const E164_RE = /^\+[1-9][0-9]{1,14}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const twilioConfigSchema = z.strictObject({
  accountSid: z.string().regex(/^AC[0-9a-f]{32}$/, "accountSid must be AC followed by 32 hex digits"),
  authToken: z.string().regex(/^[0-9a-f]{32}$/i, "authToken must be 32 hex digits").optional(),
  apiKeySid: z.string().regex(/^SK[0-9a-f]{32}$/, "apiKeySid must be SK followed by 32 hex digits").optional(),
  apiKeySecret: z.string().min(16, "apiKeySecret is too short").max(200, "apiKeySecret is too long")
    .refine((v) => /^[\x21-\x7e]+$/.test(v), "apiKeySecret must be printable ASCII").optional(),
  webhookBaseUrl: secureUrlField("webhookBaseUrl").refine(
    (v) => { const u = URL.parse(v); return !u || (!u.search && !u.hash); }, "webhookBaseUrl must not carry a query or fragment"),
  baseUrl: secureUrlField("baseUrl").default(TWILIO_DEFAULT_BASE_URL),
  name: z.string().min(1).max(100).default("twilio"),
  outcomeWaitMs: z.number().int().positive().max(TWILIO_MAX_OUTCOME_WAIT_MS).default(TWILIO_DEFAULT_OUTCOME_WAIT_MS),
}).superRefine((c, ctx) => {
  const key = c.apiKeySid !== undefined || c.apiKeySecret !== undefined;
  const err = c.authToken !== undefined && key ? ["authToken", "give authToken or an API key, not both"]
    : key && c.apiKeySid === undefined ? ["apiKeySid", "apiKeySid is required with apiKeySecret"]
    : key && c.apiKeySecret === undefined ? ["apiKeySecret", "apiKeySecret is required with apiKeySid"]
    : !key && c.authToken === undefined ? ["authToken", "give authToken or apiKeySid with apiKeySecret"] : null;
  if (err) ctx.addIssue({ code: "custom", path: [err[0]!], message: err[1]! });
});
export type TwilioConfig = z.input<typeof twilioConfigSchema>;
export type TwilioSenderLookup = (tenantId: string, options: { readonly signal: AbortSignal }) => Promise<string | null>;
export type TwilioStatusLookup = (
  input: { readonly tenantId: string; readonly deliveryId: string }, options: { readonly signal: AbortSignal },
) => Promise<{ readonly messageSid: string } | null>;

const errorCode = (body: unknown): string | null => {
  const c = asRecord(body)?.code;
  const s = typeof c === "number" && Number.isSafeInteger(c) && c >= 0 ? String(c) : typeof c === "string" ? c : "";
  return /^[0-9]{1,10}$/.test(s) ? s : null;
};

/** T-4: no idempotency key; 400/413/422 reject, other 4xx fail, 2xx without SID or 5xx stay uncertain. */
export const classifyTwilioResponse = (status: number, body: unknown): ProviderSendOutcome =>
  classifyHttpOutcome("twilio", status, body, { idKey: "sid", idRe: SID_RE, errorSuffix: errorCode });

const requestProblem = (req: ProviderSendRequest) =>
  req.channel !== "sms" ? "twilio_channel_not_sms"
    : !UUID_RE.test(req.tenantId) || !UUID_RE.test(req.deliveryId) ? "twilio_invalid_id"
    : !E164_RE.test(req.to) ? "twilio_invalid_recipient"
    : !req.text.length || req.text.length > TWILIO_BODY_MAX || req.text.includes("\u0000") ? "twilio_invalid_body" : null;

export function createTwilioProvider(deps: {
  readonly config: TwilioConfig; readonly senderFor: TwilioSenderLookup;
  readonly findStatus: TwilioStatusLookup; readonly fetch?: Fetch;
}): DeliveryProvider {
  const cfg = parseOrThrow(twilioConfigSchema, deps.config, "Invalid Twilio config");
  const doFetch: Fetch = deps.fetch ?? ((input, init) => fetch(input, init));
  const endpoint = `${cfg.baseUrl.replace(/\/+$/, "")}/2010-04-01/Accounts/${cfg.accountSid}/Messages.json`;
  const webhookBase = cfg.webhookBaseUrl.replace(/\/+$/, "");
  const pass = (cfg.apiKeySid ? cfg.apiKeySecret : cfg.authToken) ?? "";
  const auth = `Basic ${Buffer.from(`${cfg.apiKeySid ?? cfg.accountSid}:${pass}`).toString("base64")}`;

  return {
    name: cfg.name, dedupeWindowMs: 0, outcomeWaitMs: cfg.outcomeWaitMs,
    async send(req, { signal }) {
      const problem = requestProblem(req);
      if (problem) return { status: "rejected", code: problem };
      let sender: string | null;
      try { sender = await deps.senderFor(req.tenantId, { signal }); } catch { return { status: "failed", code: "twilio_sender_lookup" }; }
      if (sender === null) return { status: "rejected", code: "twilio_no_sender" };
      if (typeof sender !== "string" || !E164_RE.test(sender)) return { status: "rejected", code: "twilio_invalid_sender" };
      if (signal.aborted) return { status: "failed", code: "twilio_timeout_before_send" };
      const body = new URLSearchParams([
        ["To", req.to], ["From", sender], ["Body", req.text],
        ["StatusCallback", `${webhookBase}/webhooks/twilio/status/${req.tenantId}/${req.deliveryId}`],
      ]).toString();
      return postProvider(doFetch, endpoint, {
        method: "POST",
        headers: {
          Authorization: auth, "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json", "User-Agent": "zs-business-delivery",
        },
        body,
      }, "twilio", 64 * 1024, signal, classifyTwilioResponse);
    },
    async lookup(key, { signal, tenantId, deliveryId }): Promise<ProviderLookupOutcome> {
      if (!UUID_RE.test(tenantId) || !UUID_RE.test(deliveryId)) return { status: "unknown", code: "twilio_invalid_id" };
      if (key !== `zsd-${deliveryId}`) return { status: "unknown", code: "twilio_key_mismatch" };
      let found: { readonly messageSid: string } | null;
      try { found = await deps.findStatus({ tenantId, deliveryId }, { signal }); }
      catch { return { status: "unknown", code: "twilio_status_lookup" }; }
      if (found === null) return { status: "unknown", code: "twilio_no_status_evidence" };
      const sid = asRecord(found)?.messageSid;
      return typeof sid === "string" && SID_RE.test(sid)
        ? { status: "accepted", providerMessageId: sid } : { status: "unknown", code: "twilio_unreadable_status" };
    },
  };
}

export function parseTwilioEnv(env: Readonly<Record<string, string | undefined>>): TwilioConfig {
  // Local schema & map keep env var names tree-shakeable out of API bundles.
  const { TWILIO_API_KEY_SID: sid, TWILIO_API_KEY_SECRET: sec, TWILIO_AUTH_TOKEN: tok, ...v } = parseEnvKeys(z.object({
    TWILIO_ACCOUNT_SID: z.string().min(1), TWILIO_AUTH_TOKEN: z.string().min(1).optional(),
    TWILIO_API_KEY_SID: z.string().min(1).optional(), TWILIO_API_KEY_SECRET: z.string().min(1).optional(),
    TWILIO_WEBHOOK_BASE_URL: z.string().min(1), TWILIO_BASE_URL: z.string().min(1).optional(),
    TWILIO_OUTCOME_WAIT_MS: z.coerce.number().int().optional(),
  }), env);
  if ((sid !== undefined) !== (sec !== undefined))
    throw new Error("Invalid environment: TWILIO_API_KEY_SID and TWILIO_API_KEY_SECRET must be set together");
  if (sid === undefined && tok === undefined)
    throw new Error("Invalid environment: TWILIO_AUTH_TOKEN, or TWILIO_API_KEY_SID with TWILIO_API_KEY_SECRET");
  const cfg: TwilioConfig = {
    accountSid: v.TWILIO_ACCOUNT_SID, ...(sid !== undefined ? { apiKeySid: sid, apiKeySecret: sec! } : { authToken: tok! }),
    webhookBaseUrl: v.TWILIO_WEBHOOK_BASE_URL,
    ...(v.TWILIO_BASE_URL === undefined ? {} : { baseUrl: v.TWILIO_BASE_URL }),
    ...(v.TWILIO_OUTCOME_WAIT_MS === undefined ? {} : { outcomeWaitMs: v.TWILIO_OUTCOME_WAIT_MS }),
  };
  parseOrThrow(twilioConfigSchema, cfg, "Invalid environment", {
    accountSid: "TWILIO_ACCOUNT_SID", authToken: "TWILIO_AUTH_TOKEN", apiKeySid: "TWILIO_API_KEY_SID",
    apiKeySecret: "TWILIO_API_KEY_SECRET", webhookBaseUrl: "TWILIO_WEBHOOK_BASE_URL",
    baseUrl: "TWILIO_BASE_URL", outcomeWaitMs: "TWILIO_OUTCOME_WAIT_MS",
  });
  return cfg;
}
