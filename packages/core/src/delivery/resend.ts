// M5 Resend email adapter behind DeliveryProvider (resend.md R-1..R-6).
import { z } from "zod";
import { asRecord, classifyHttpOutcome, parseEnvKeys, parseOrThrow, postProvider, secureUrlField, type Fetch } from "./http.js";
import type { DeliveryProvider, ProviderSendOutcome, ProviderSendRequest } from "./provider.js";

export const RESEND_DEDUPE_WINDOW_MS = 86_400_000;
export const RESEND_DEFAULT_BASE_URL = "https://api.resend.com";
const RESPONSE_LIMIT = 64 * 1024;
const TAG_RE = /^[A-Za-z0-9_-]{1,256}$/;
const RESERVED = new Set([
  "from", "to", "cc", "bcc", "subject", "reply-to", "sender", "content-type",
  "content-transfer-encoding", "mime-version", "message-id", "date", "return-path", "dkim-signature",
]);
const oneLine = (max: number) => z.string().min(1).max(max).refine((v) => !/[\r\n\u0000]/.test(v), "Must be one line");

export const resendConfigSchema = z.strictObject({
  apiKey: z.string().min(8).max(500).refine((v) => /^[\x21-\x7e]+$/.test(v), "API key must be printable ASCII"),
  from: oneLine(320).refine((v) => v.includes("@"), "from must name an address"),
  replyTo: oneLine(320).refine((v) => v.includes("@"), "replyTo must name an address").optional(),
  baseUrl: secureUrlField("baseUrl").default(RESEND_DEFAULT_BASE_URL),
  name: z.string().min(1).max(100).default("resend"),
  dedupeWindowMs: z.number().int().positive().max(RESEND_DEDUPE_WINDOW_MS).default(RESEND_DEDUPE_WINDOW_MS),
});
export type ResendConfig = z.input<typeof resendConfigSchema>;

const errorName = (body: unknown): string | null => {
  const n = asRecord(body)?.name;
  return typeof n === "string" ? (n.toLowerCase().replace(/[^a-z0-9_]/g, "").slice(0, 60) || null) : null;
};

/** R-3: 408/409 stay `uncertain`; 400/413/422 `rejected`; other 4xx `failed`. */
export const classifyResendResponse = (status: number, body: unknown): ProviderSendOutcome =>
  classifyHttpOutcome("resend", status, body, {
    idKey: "id", idRe: /^[\x21-\x7e]{1,500}$/, errorSuffix: errorName, uncertain4xx: [408, 409],
  });

function buildBody(
  cfg: z.infer<typeof resendConfigSchema>, req: ProviderSendRequest,
): { ok: true; body: string } | { ok: false; code: string } {
  const bad = ([
    [req.channel !== "email", "channel_not_email"],
    [!/^[\x21-\x7e]{1,256}$/.test(req.idempotencyKey), "invalid_idempotency_key"],
    [!req.subject || /[\r\n]/.test(req.subject), "invalid_subject"],
    [!req.to.includes("@") || /[\s,;<>]/.test(req.to), "invalid_recipient"],
    [!TAG_RE.test(req.tenantId) || !TAG_RE.test(req.deliveryId), "invalid_tag"],
  ] as const).find(([hit]) => hit);
  if (bad) return { ok: false, code: `resend_${bad[1]}` };
  const headers: Record<string, string> = {};
  const lower = new Map<string, string>();
  for (const [k, v] of Object.entries(req.headers)) {
    if (!/^[A-Za-z0-9-]{1,100}$/.test(k) || RESERVED.has(k.toLowerCase()) || /[\r\n\u0000]/.test(v) || v.length > 2000)
      return { ok: false, code: "resend_invalid_header" };
    headers[k] = v;
    lower.set(k.toLowerCase(), v);
  }
  const unsub = lower.get("list-unsubscribe");
  if (!unsub || !/<https:\/\/[^<>\s]+>/.test(unsub) || lower.get("list-unsubscribe-post") !== "List-Unsubscribe=One-Click")
    return { ok: false, code: "resend_unsubscribe_missing" };
  return {
    ok: true,
    body: JSON.stringify({
      from: cfg.from, to: [req.to], subject: req.subject, text: req.text, headers,
      ...(cfg.replyTo === undefined ? {} : { reply_to: cfg.replyTo }),
      tags: [{ name: "zs_tenant", value: req.tenantId }, { name: "zs_delivery", value: req.deliveryId }],
    }),
  };
}

export function createResendProvider(deps: { readonly config: ResendConfig; readonly fetch?: Fetch }): DeliveryProvider {
  const cfg = parseOrThrow(resendConfigSchema, deps.config, "Invalid Resend config");
  const doFetch: Fetch = deps.fetch ?? ((input, init) => fetch(input, init));
  const endpoint = `${cfg.baseUrl.replace(/\/+$/, "")}/emails`;
  return {
    name: cfg.name, dedupeWindowMs: cfg.dedupeWindowMs,
    async send(req, { signal }) {
      const built = buildBody(cfg, req);
      if (!built.ok) return { status: "rejected", code: built.code };
      return postProvider(doFetch, endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${cfg.apiKey}`, "Content-Type": "application/json",
          "Idempotency-Key": req.idempotencyKey, "User-Agent": "zs-business-delivery",
        },
        body: built.body,
      }, "resend", RESPONSE_LIMIT, signal, classifyResendResponse);
    },
  };
}

export function parseResendEnv(env: Readonly<Record<string, string | undefined>>): ResendConfig {
  // Local schema keeps env var names tree-shakeable out of API bundles.
  const d = parseEnvKeys(z.object({
    RESEND_API_KEY: z.string().min(1), RESEND_FROM: z.string().min(1),
    RESEND_REPLY_TO: z.string().min(1).optional(), RESEND_BASE_URL: z.string().min(1).optional(),
  }), env);
  const cfg: ResendConfig = {
    apiKey: d.RESEND_API_KEY, from: d.RESEND_FROM,
    ...(d.RESEND_REPLY_TO === undefined ? {} : { replyTo: d.RESEND_REPLY_TO }),
    ...(d.RESEND_BASE_URL === undefined ? {} : { baseUrl: d.RESEND_BASE_URL }),
  };
  parseOrThrow(resendConfigSchema, cfg, "Invalid environment",
    { apiKey: "RESEND_API_KEY", from: "RESEND_FROM", replyTo: "RESEND_REPLY_TO", baseUrl: "RESEND_BASE_URL" });
  return cfg;
}
