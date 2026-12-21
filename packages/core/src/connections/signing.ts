// Connections C-3: HMAC-SHA256 signing & replay-protected verification on API-to-worker requests.
import { createHash, createHmac, randomBytes } from "node:crypto";
import { MINUTE, verifyHmacTags } from "./shared.js";
import type { ConnectionStateSecrets } from "./tokens.js";

export const CONNECTOR_SIGNATURE_HEADERS = Object.freeze({
  env: "x-zs-conn-env", timestamp: "x-zs-conn-timestamp", jti: "x-zs-conn-jti", signature: "x-zs-conn-signature",
});
export const CONNECTOR_MAX_SKEW_MS = MINUTE;
export const CONNECTOR_NONCE_TTL_MS = 5 * MINUTE; // C-3: outlives skew window both ways.
export const CONNECTOR_PATH_PREFIX = "/internal/connections/";
export type ConnectorEnv = "production" | "preview";
export type ConnectorRequestRefusal = "unsigned" | "stale" | "wrong_env" | "bad_signature" | "replayed";

const canonical = (p: { env: string; host: string; method: string; path: string; timestamp: string; jti: string; body: string }) =>
  ["zcs1", p.env, p.host.toLowerCase(), p.method.toUpperCase(), p.path, p.timestamp, p.jti,
    createHash("sha256").update(p.body).digest("hex")].join("\n");

export function signConnectorRequest(input: {
  readonly secret: string; readonly env: ConnectorEnv; readonly host: string; readonly method?: string;
  readonly path: string; readonly body: string; readonly now: Date; readonly jti?: string;
}): Record<string, string> {
  const jti = input.jti ?? randomBytes(16).toString("base64url");
  const timestamp = String(input.now.getTime());
  const text = canonical({
    env: input.env, host: input.host, method: input.method ?? "POST", path: input.path, timestamp, jti, body: input.body,
  });
  return {
    [CONNECTOR_SIGNATURE_HEADERS.env]: input.env, [CONNECTOR_SIGNATURE_HEADERS.timestamp]: timestamp,
    [CONNECTOR_SIGNATURE_HEADERS.jti]: jti,
    [CONNECTOR_SIGNATURE_HEADERS.signature]: createHmac("sha256", input.secret).update(text).digest("base64url"),
  };
}

/** Verifies tag (constant time) before calling `takeNonce`, so forgers cannot fill the nonce table. */
export async function verifyConnectorRequest(input: {
  readonly secrets: ConnectionStateSecrets; readonly env: ConnectorEnv; readonly host: string | undefined;
  readonly method: string; readonly path: string; readonly headers: { get(name: string): string | null | undefined };
  readonly body: string; readonly now: Date; readonly takeNonce: (jti: string, expiresAt: Date) => Promise<boolean>;
}): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: ConnectorRequestRefusal }> {
  const h = (name: string) => input.headers.get(name) ?? undefined;
  const [given, timestamp, jti, env] = [
    h(CONNECTOR_SIGNATURE_HEADERS.signature), h(CONNECTOR_SIGNATURE_HEADERS.timestamp),
    h(CONNECTOR_SIGNATURE_HEADERS.jti), h(CONNECTOR_SIGNATURE_HEADERS.env),
  ];
  if (!given || !timestamp || !jti || !env || !input.host) return { ok: false, reason: "unsigned" };
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(jti) || !/^[0-9]{1,16}$/.test(timestamp) || !/^[A-Za-z0-9_-]{43}$/.test(given)) {
    return { ok: false, reason: "unsigned" };
  }
  if (Math.abs(input.now.getTime() - Number(timestamp)) > CONNECTOR_MAX_SKEW_MS) return { ok: false, reason: "stale" };
  if (env !== input.env) return { ok: false, reason: "wrong_env" };
  const text = canonical({ env, host: input.host, method: input.method, path: input.path, timestamp, jti, body: input.body });
  if (!verifyHmacTags(input.secrets, text, given, "base64url")) return { ok: false, reason: "bad_signature" };
  return (await input.takeNonce(jti, new Date(input.now.getTime() + CONNECTOR_NONCE_TTL_MS)))
    ? { ok: true } : { ok: false, reason: "replayed" };
}
