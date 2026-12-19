import { createHash, createHmac } from "node:crypto";
import type { SiteObjectStore } from "@zs/contracts";

export interface R2SiteStoreConfig {
  readonly endpoint: string; readonly bucket: string; readonly accessKeyId: string; readonly secretAccessKey: string;
  readonly region?: string; readonly keyPrefix?: string; readonly timeoutMs?: number;
}
export interface R2SiteStoreDeps { readonly fetch: typeof fetch; readonly clock: { now(): Date } }
export interface S3SignInput {
  readonly method: string; readonly host: string; readonly path: string; readonly query?: string;
  readonly headers?: Readonly<Record<string, string>>; readonly payloadHash: string; readonly date: Date;
  readonly region: string; readonly service?: string; readonly accessKeyId: string; readonly secretAccessKey: string;
}
export interface S3SignedRequest { readonly headers: Record<string, string>; readonly canonicalRequest: string; readonly signature: string }

export const EMPTY_PAYLOAD_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
export const amzDate = (d: Date) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
const sha256Hex = (d: string | Uint8Array) => createHash("sha256").update(d).digest("hex");
const hmac = (k: string | Buffer, d: string) => createHmac("sha256", k).update(d).digest();
const enc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const miss = async (res: Response): Promise<null> => { await res.body?.cancel().catch(() => undefined); return null; };

export function signS3Request(input: S3SignInput): S3SignedRequest {
  const stamp = amzDate(input.date), day = stamp.slice(0, 8), scope = `${day}/${input.region}/${input.service ?? "s3"}/aws4_request`;
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(input.headers ?? {})) headers[k.toLowerCase()] = v;
  Object.assign(headers, { "x-amz-content-sha256": input.payloadHash, "x-amz-date": stamp });
  const signed = Object.entries({ ...headers, host: input.host })
    .map(([k, v]) => [k, v.trim().replace(/ +/g, " ")] as const).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const signedHeaders = signed.map(([k]) => k).join(";");
  const canonicalRequest = [input.method, input.path, input.query ?? "", ...signed.map(([k, v]) => `${k}:${v}`), "", signedHeaders, input.payloadHash].join("\n");
  const key = scope.split("/").slice(1).reduce((k, part) => hmac(k, part), hmac(`AWS4${input.secretAccessKey}`, day));
  const signature = createHmac("sha256", key).update(["AWS4-HMAC-SHA256", stamp, scope, sha256Hex(canonicalRequest)].join("\n")).digest("hex");
  headers.authorization = `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return { headers, canonicalRequest, signature };
}

export function createR2SiteStore(config: R2SiteStoreConfig, deps: R2SiteStoreDeps): SiteObjectStore {
  let origin: URL;
  try { origin = new URL(config.endpoint); } catch { throw new Error("R2 endpoint is not a URL"); }
  const loopback = origin.hostname === "127.0.0.1" || origin.hostname === "localhost";
  const failIf = (bad: boolean, msg: string) => { if (bad) throw new Error(msg); };
  failIf(origin.protocol !== "https:" && !(origin.protocol === "http:" && loopback), "R2 endpoint must use https");
  failIf(Boolean(origin.username || origin.password || origin.search || origin.hash || origin.pathname.replace(/\/+$/, "")),
    "R2 endpoint must be an origin without path, query or credentials");
  failIf(!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(config.bucket), "R2 bucket name is not valid");
  failIf(!config.accessKeyId || !config.secretAccessKey, "R2 credentials are missing");
  const region = config.region ?? "auto", prefix = config.keyPrefix ?? "", timeoutMs = config.timeoutMs ?? 10_000;
  async function send(op: string, method: string, key: string, body?: Uint8Array, headers?: Record<string, string>) {
    const full = prefix + key, segs = full.split("/");
    failIf(!full || segs.some((s) => s === "." || s === ".."), `R2 ${op}: key is not valid`);
    const path = `/${config.bucket}/${segs.map(enc).join("/")}`;
    const { headers: signed } = signS3Request({
      method, host: origin.host, path, ...(headers ? { headers } : {}),
      payloadHash: body ? sha256Hex(body) : EMPTY_PAYLOAD_SHA256,
      date: deps.clock.now(), region, accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey,
    });
    try {
      return await deps.fetch(`${origin.origin}${path}`, {
        method, headers: signed, ...(body ? { body: body as Uint8Array<ArrayBuffer> } : {}), signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new Error(err instanceof Error && err.name === "TimeoutError" ? `R2 ${op} timed out` : `R2 ${op} request failed`, { cause: err });
    }
  }
  const fail = async (op: string, res: Response): Promise<never> => { await miss(res); throw new Error(`R2 ${op} failed with status ${res.status}`); };
  const etagOf = (op: string, res: Response) => {
    const etag = res.headers.get("etag"); failIf(!etag, `R2 ${op} answered without an ETag`); return etag!;
  };
  const getOrHead = async (op: "get" | "head", key: string) => {
    const res = await send(op, op.toUpperCase(), key);
    if (res.status === 404) return miss(res);
    if (res.status !== 200) return fail(op, res);
    return res;
  };
  return {
    async get(key) {
      const res = await getOrHead("get", key);
      if (!res) return null;
      return { body: new Uint8Array(await res.arrayBuffer()), contentType: res.headers.get("content-type"), etag: etagOf("get", res) };
    },
    async head(key) {
      const res = await getOrHead("head", key);
      if (!res) return null;
      const size = Number(res.headers.get("content-length"));
      if (!Number.isSafeInteger(size) || size < 0) throw new Error("R2 head answered without a content length");
      return { etag: etagOf("head", res), size };
    },
    async put(key, body, opts) {
      const headers: Record<string, string> = { "content-type": opts.contentType };
      if (opts.onlyIf) Object.assign(headers, "absent" in opts.onlyIf ? { "if-none-match": "*" } : { "if-match": opts.onlyIf.etagMatches });
      const res = await send("put", "PUT", key, body, headers);
      if (opts.onlyIf && (res.status === 412 || res.status === 409)) return miss(res);
      if (res.status !== 200) return fail("put", res);
      await miss(res);
      return { etag: etagOf("put", res) };
    },
    async delete(key) {
      const res = await send("delete", "DELETE", key);
      if (res.status === 404) {
        const body = await res.text().catch(() => null);
        if (!body?.includes("<Code>NoSuchKey</Code>")) throw new Error("R2 delete failed with status 404");
        return;
      }
      if (res.status !== 200 && res.status !== 204) return fail("delete", res);
      await miss(res);
    },
  };
}
