// Connections C-22: AES-256-GCM sealed Shopify tokens bound via AAD to shopId, column, and keyId.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { B64_32_RE } from "../connections/shared.js";

export class SealError extends Error { constructor(message: string) { super(message); this.name = "SealError"; } }
export interface SealKeys {
  readonly current: { readonly id: string; readonly key: Buffer };
  readonly previous?: { readonly id: string; readonly key: Buffer };
}
export interface SealContext { readonly shopId: string; readonly column: "access" | "refresh" }
export interface Sealed { readonly text: string; readonly keyId: string }

const VERSION = "zss1", KEY_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
const SEALED_RE = /^zss1\.([A-Za-z0-9_-]{16})\.([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{1,4096})$/;
const aad = (ctx: SealContext, keyId: string) => Buffer.from(`${VERSION}|${ctx.shopId}|${ctx.column}|${keyId}`);
const parseKey = (value: string, what: string): Buffer => {
  const key = Buffer.from(value, "base64");
  if (!B64_32_RE.test(value) || key.length !== 32) throw new Error(`${what} must be 32 bytes of base64`);
  return key;
};

export function parseSealKeys(input: { current: string; currentId: string; previous?: string; previousId?: string }): SealKeys {
  if (!KEY_ID_RE.test(input.currentId)) throw new Error("The seal key id is 1 to 32 letters, digits, - or _");
  const current = { id: input.currentId, key: parseKey(input.current, "The seal key") };
  if (input.previous === undefined) return { current };
  if (input.previousId === undefined || !KEY_ID_RE.test(input.previousId)) throw new Error("The previous seal key needs its own id");
  if (input.previousId === input.currentId) throw new Error("The previous seal key id must differ from the current one");
  const previous = { id: input.previousId, key: parseKey(input.previous, "The previous seal key") };
  if (previous.key.equals(current.key)) throw new Error("The previous seal key must differ from the current one");
  return { current, previous };
}
export function sealToken(keys: SealKeys, context: SealContext, token: string): Sealed {
  const bytes = Buffer.from(token, "utf8");
  if (!bytes.length || bytes.length > 2000) throw new SealError("A token is 1 to 2000 bytes");
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keys.current.key, nonce).setAAD(aad(context, keys.current.id));
  const body = Buffer.concat([cipher.update(bytes), cipher.final()]);
  const tag = cipher.getAuthTag().toString("base64url");
  return {
    text: `${VERSION}.${nonce.toString("base64url")}.${tag}.${body.toString("base64url")}`,
    keyId: keys.current.id,
  };
}
export function openToken(keys: SealKeys, context: SealContext, sealed: Sealed): string {
  const key = [keys.current, keys.previous].find((c) => c?.id === sealed.keyId);
  if (!key) throw new SealError("No key for this sealed value");
  const m = SEALED_RE.exec(sealed.text);
  if (!m) throw new SealError("Not a sealed value");
  const [nonce, tag, body] = [m[1]!, m[2]!, m[3]!].map((p) => Buffer.from(p, "base64url")) as [Buffer, Buffer, Buffer];
  if (nonce.length !== 12 || tag.length !== 16) throw new SealError("Not a sealed value");
  try {
    const decipher = createDecipheriv("aes-256-gcm", key.key, nonce).setAAD(aad(context, key.id)).setAuthTag(tag);
    return Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
  } catch { throw new SealError("The sealed value did not open"); }
}
