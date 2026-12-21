// G-3: X25519 + HKDF-SHA-256 + AES-256-GCM sealed refresh tokens bound to tenant + connection AAD.
import {
  createCipheriv, createDecipheriv, createPrivateKey, createPublicKey, diffieHellman,
  generateKeyPairSync, hkdfSync, randomBytes, type KeyObject,
} from "node:crypto";

const VERSION = "zsg1";
const SEALED_RE = /^zsg1\.([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{16})\.([A-Za-z0-9_-]{22,2800})$/;
const SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");
export interface SealContext { readonly tenantId: string; readonly connectionId: string }

const aad = (ctx: SealContext) => Buffer.from(`${VERSION}:${ctx.tenantId.toLowerCase()}:${ctx.connectionId.toLowerCase()}`);
const deriveKey = (shared: Buffer, eph: Buffer, recip: Buffer) =>
  Buffer.from(hkdfSync("sha256", shared, Buffer.concat([eph, recip]), `${VERSION} refresh token`, 32));
const rawPublic = (k: KeyObject) => (k.export({ type: "spki", format: "der" }) as Buffer).subarray(SPKI_PREFIX.length);
const assertX25519 = (key: KeyObject, label: string) => {
  if (key.asymmetricKeyType !== "x25519") throw new Error(`The token ${label} key must be an X25519 key`);
  return key;
};

export const parseSealPublicKey = (value: string): KeyObject =>
  assertX25519(createPublicKey({ key: Buffer.from(value, "base64"), format: "der", type: "spki" }), "public");
export const parseSealPrivateKey = (value: string): KeyObject =>
  assertX25519(createPrivateKey({ key: Buffer.from(value, "base64"), format: "der", type: "pkcs8" }), "private");
export function generateSealKeyPair(): { publicKey: string; privateKey: string } {
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  return {
    publicKey: (publicKey.export({ type: "spki", format: "der" }) as Buffer).toString("base64"),
    privateKey: (privateKey.export({ type: "pkcs8", format: "der" }) as Buffer).toString("base64"),
  };
}

export function sealRefreshToken(publicKey: KeyObject, ctx: SealContext, token: string): string {
  if (!token.length || Buffer.byteLength(token, "utf8") > 2000) throw new Error("A refresh token is 1 to 2000 characters");
  const eph = generateKeyPairSync("x25519");
  const ephRaw = rawPublic(eph.publicKey);
  const iv = randomBytes(12);
  const cipher = createCipheriv(
    "aes-256-gcm", deriveKey(diffieHellman({ privateKey: eph.privateKey, publicKey }), ephRaw, rawPublic(publicKey)), iv);
  cipher.setAAD(aad(ctx));
  const sealed = Buffer.concat([cipher.update(token, "utf8"), cipher.final(), cipher.getAuthTag()]);
  return [VERSION, ephRaw.toString("base64url"), iv.toString("base64url"), sealed.toString("base64url")].join(".");
}

export function openRefreshToken(privateKey: KeyObject, ctx: SealContext, sealed: string): string | null {
  const m = SEALED_RE.exec(sealed);
  if (!m) return null;
  try {
    const [ephRaw, iv, body] = [Buffer.from(m[1]!, "base64url"), Buffer.from(m[2]!, "base64url"), Buffer.from(m[3]!, "base64url")];
    if (ephRaw.length !== 32 || iv.length !== 12 || body.length < 17) return null;
    const eph = createPublicKey({ key: Buffer.concat([SPKI_PREFIX, ephRaw]), format: "der", type: "spki" });
    const key = deriveKey(diffieHellman({ privateKey, publicKey: eph }), ephRaw, rawPublic(createPublicKey(privateKey)));
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(aad(ctx));
    decipher.setAuthTag(body.subarray(body.length - 16));
    return Buffer.concat([decipher.update(body.subarray(0, body.length - 16)), decipher.final()]).toString("utf8");
  } catch { return null; }
}
