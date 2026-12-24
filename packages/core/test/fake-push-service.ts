// A push service and the phones it serves, in memory. It checks a request as RFC 8030 and RFC 8292 ask, and opens the
// message with the phone's private key as RFC 8291 says, written apart from the sender's code.
import { createDecipheriv, createECDH, createPublicKey, hkdfSync, randomBytes, randomUUID, verify, type ECDH } from "node:crypto";
import type { AlertSubscription } from "@zs/contracts";

const bytes = (text: string) => Buffer.from(text, "base64url");
const derive = (salt: Buffer, key: Buffer, info: Buffer | string, length: number) =>
  Buffer.from(hkdfSync("sha256", key, salt, typeof info === "string" ? Buffer.from(info) : info, length));

export function openPush(phone: { ecdh: ECDH; auth: Buffer }, body: Buffer): string {
  const salt = body.subarray(0, 16), keyLength = body[20]!, sender = body.subarray(21, 21 + keyLength), sealed = body.subarray(21 + keyLength);
  if (body.readUInt32BE(16) < sealed.length) throw new Error("More than one record");
  const secret = derive(phone.auth, phone.ecdh.computeSecret(sender), Buffer.concat([Buffer.from("WebPush: info\0"), phone.ecdh.getPublicKey(), sender]), 32);
  const open = createDecipheriv("aes-128-gcm", derive(salt, secret, "Content-Encoding: aes128gcm\0", 16), derive(salt, secret, "Content-Encoding: nonce\0", 12));
  open.setAuthTag(sealed.subarray(-16));
  const text = Buffer.concat([open.update(sealed.subarray(0, -16)), open.final()]);
  if (text.at(-1) !== 2) throw new Error("No end mark");
  return text.subarray(0, -1).toString("utf8");
}

export interface Received { readonly phone: string; readonly message: unknown; readonly ttl: number; readonly headers: Headers }
export function createFakePushService(publicKey: string, clock: { now(): Date }) {
  const phones = new Map<string, { ecdh: ECDH; auth: Buffer }>(), received: Received[] = [];
  /** What the next requests get instead: a status, or no answer at all. */
  const next: (number | "timeout")[] = [];
  const point = bytes(publicKey);
  const signer = createPublicKey({ format: "jwk", key: { kty: "EC", crv: "P-256",
    x: point.subarray(1, 33).toString("base64url"), y: point.subarray(33).toString("base64url") } });
  const authorized = (header: string | null, url: URL): boolean => {
    const m = /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(header ?? "");
    if (!m || m[4] !== publicKey) return false;
    const [head, claims] = [m[1]!, m[2]!].map((p) => JSON.parse(bytes(p).toString("utf8")) as Record<string, unknown>), now = clock.now().getTime() / 1000;
    return head!.alg === "ES256" && claims!.aud === url.origin && /^(mailto:|https:)/.test(String(claims!.sub))
      && Number(claims!.exp) > now && Number(claims!.exp) <= now + 86_400
      && verify("sha256", Buffer.from(`${m[1]}.${m[2]}`), { key: signer, dsaEncoding: "ieee-p1363" }, bytes(m[3]!));
  };
  return {
    received, next,
    /** A browser that subscribed with the server's public key. */
    phone(endpoint = `https://fcm.googleapis.com/fcm/send/${randomUUID()}`): AlertSubscription {
      const ecdh = createECDH("prime256v1"), auth = randomBytes(16);
      ecdh.generateKeys(); phones.set(endpoint, { ecdh, auth });
      return { endpoint, keys: { p256dh: ecdh.getPublicKey().toString("base64url"), auth: auth.toString("base64url") } };
    },
    forget: (endpoint: string) => phones.delete(endpoint),
    fetch: async (url: string, init: RequestInit): Promise<Response> => {
      const forced = next.shift(), headers = new Headers(init.headers), phone = phones.get(url);
      if (forced === "timeout") throw new DOMException("The operation timed out", "TimeoutError");
      if (forced !== undefined) return new Response("refused", { status: forced });
      if (init.method !== "POST" || headers.get("content-encoding") !== "aes128gcm" || !/^\d+$/.test(headers.get("ttl") ?? "")) return new Response(null, { status: 400 });
      if (!authorized(headers.get("authorization"), new URL(url))) return new Response(null, { status: 403 });
      if (!phone) return new Response(null, { status: 410 });
      received.push({ phone: url, message: JSON.parse(openPush(phone, Buffer.from(init.body as Uint8Array))) as unknown, ttl: Number(headers.get("ttl")), headers });
      return new Response(null, { status: 201 });
    },
  };
}
export type FakePushService = ReturnType<typeof createFakePushService>;
