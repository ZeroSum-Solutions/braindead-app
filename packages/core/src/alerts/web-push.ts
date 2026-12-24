// Web Push with node:crypto: the encrypted message (RFC 8291 in RFC 8188 framing) and the sender's signature (RFC 8292).
import { createCipheriv, createECDH, createPrivateKey, hkdfSync, randomBytes, sign } from "node:crypto";
import { isPushEndpoint, type AlertSubscription } from "@zs/contracts";

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url"), bytes = (text: string) => Buffer.from(text, "base64url");
const hkdf = (salt: Uint8Array, key: Uint8Array, info: Uint8Array, length: number) => Buffer.from(hkdfSync("sha256", key, salt, info, length));
const RECORD_SIZE = 4096;

/** `fixed` is for the RFC's own example only: every real message has a fresh key and salt. */
export function encryptPush(
  keys: AlertSubscription["keys"], message: string, fixed?: { readonly privateKey: string; readonly salt: string },
): Buffer {
  const own = createECDH("prime256v1"), salt = fixed ? bytes(fixed.salt) : randomBytes(16), phone = bytes(keys.p256dh);
  if (fixed) own.setPrivateKey(bytes(fixed.privateKey)); else own.generateKeys();
  const ownPublic = own.getPublicKey(), text = Buffer.from(message, "utf8");
  if (text.length > 2048) throw new RangeError("An alert is a few words, not a document");
  const input = hkdf(bytes(keys.auth), own.computeSecret(phone), Buffer.concat([Buffer.from("WebPush: info\0"), phone, ownPublic]), 32);
  const cipher = createCipheriv("aes-128-gcm", hkdf(salt, input, Buffer.from("Content-Encoding: aes128gcm\0"), 16),
    hkdf(salt, input, Buffer.from("Content-Encoding: nonce\0"), 12));
  const size = Buffer.alloc(5);
  size.writeUInt32BE(RECORD_SIZE); size[4] = ownPublic.length;
  // The 2 after the text marks the last record.
  return Buffer.concat([salt, size, ownPublic, cipher.update(Buffer.concat([text, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
}

export interface PushKeys { readonly publicKey: string; readonly privateKey: string; /** `mailto:` or `https:`, for the push service's operator. */ readonly contact: string }
/** The public half of a private key, or null when the text is not one. */
export function publicPushKey(privateKey: string): string | null {
  if (!/^[A-Za-z0-9_-]{43}$/.test(privateKey)) return null;
  const pair = createECDH("prime256v1");
  try { pair.setPrivateKey(bytes(privateKey)); return b64(pair.getPublicKey()); } catch { return null; }
}
export function pushAuthorization(keys: PushKeys, endpoint: string, now: Date): string {
  const point = bytes(keys.publicKey), json = (v: object) => b64(Buffer.from(JSON.stringify(v)));
  const key = createPrivateKey({ format: "jwk",
    key: { kty: "EC", crv: "P-256", d: keys.privateKey, x: b64(point.subarray(1, 33)), y: b64(point.subarray(33, 65)) } });
  const claims = `${json({ typ: "JWT", alg: "ES256" })}.${json({
    aud: new URL(endpoint).origin, exp: Math.floor(now.getTime() / 1000) + 12 * 3600, sub: keys.contact })}`;
  return `vapid t=${claims}.${b64(sign("sha256", Buffer.from(claims), { key, dsaEncoding: "ieee-p1363" }))}, k=${keys.publicKey}`;
}

/**
 * `sent`: the service took it. `gone`: it dropped this subscription. `refused`: it answered that it did not take it.
 * `unknown`: no clear answer, so the message may still arrive.
 */
export interface PushAnswer { readonly outcome: "sent" | "gone" | "refused" | "unknown"; readonly status: number | null }
export type PushSender = (to: AlertSubscription, message: string, ttlSeconds: number) => Promise<PushAnswer>;
const outcomeOf = (status: number): PushAnswer["outcome"] =>
  status >= 200 && status < 300 ? "sent" : status === 404 || status === 410 ? "gone" : status < 500 || status === 503 ? "refused" : "unknown";

export const createPushSender = (cfg: {
  readonly keys: PushKeys; readonly fetch: (url: string, init: RequestInit) => Promise<Response>; readonly clock: { now(): Date }; readonly timeoutMs: number;
}): PushSender => async (to, message, ttlSeconds) => {
  if (!isPushEndpoint(to.endpoint)) return { outcome: "refused", status: null };
  let body: Uint8Array<ArrayBuffer>, authorization: string;
  try { [body, authorization] = [new Uint8Array(encryptPush(to.keys, message)), pushAuthorization(cfg.keys, to.endpoint, cfg.clock.now())]; }
  catch { return { outcome: "refused", status: null }; } // Nothing left this machine.
  try {
    const res = await cfg.fetch(to.endpoint, {
      method: "POST", body, redirect: "manual", signal: AbortSignal.timeout(cfg.timeoutMs),
      headers: { Authorization: authorization, "Content-Encoding": "aes128gcm",
        "Content-Type": "application/octet-stream", TTL: String(ttlSeconds), Urgency: "high" },
    });
    await res.body?.cancel().catch(() => undefined);
    return { outcome: outcomeOf(res.status), status: res.status };
  } catch { return { outcome: "unknown", status: null }; }
};
