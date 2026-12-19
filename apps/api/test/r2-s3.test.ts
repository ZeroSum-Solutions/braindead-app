import { createHash } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createR2SiteStore, EMPTY_PAYLOAD_SHA256, signS3Request, type R2SiteStoreConfig } from "../src/sites/r2-s3.js";

const ACCESS_KEY = "AKIDTESTONLY0000", SECRET = "test-only-secret-not-a-real-key-0123456789";
const clock = { now: () => new Date("2026-10-20T12:34:56.789Z") };

describe("signS3Request", () => {
  it("reproduces the published SigV4 'GET Object' example", () => {
    const s = signS3Request({
      method: "GET", host: "examplebucket.s3.amazonaws.com", path: "/test.txt",
      headers: { Range: "bytes=0-9" }, payloadHash: EMPTY_PAYLOAD_SHA256,
      date: new Date("2013-05-24T00:00:00Z"), region: "us-east-1",
      accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    });
    expect(s.canonicalRequest).toBe([
      "GET", "/test.txt", "", "host:examplebucket.s3.amazonaws.com", "range:bytes=0-9",
      `x-amz-content-sha256:${EMPTY_PAYLOAD_SHA256}`, "x-amz-date:20130524T000000Z", "",
      "host;range;x-amz-content-sha256;x-amz-date", EMPTY_PAYLOAD_SHA256,
    ].join("\n"));
    const sig = "f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41";
    expect(s.signature).toBe(sig);
    expect(s.headers.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, "
      + `SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=${sig}`);
    expect(s.headers).not.toHaveProperty("host");
  });
});

const objects = new Map<string, { body: Buffer; contentType: string; etag: string }>();
const seen: { method: string; url: string; headers: IncomingHttpHeaders }[] = [];
let forceStatus: number | undefined, forceBody: string | undefined, server: Server, endpoint: string;

function verifySig(method: string, url: string, hdrs: IncomingHttpHeaders, body: Buffer): string | null {
  const re = new RegExp(
    "^AWS4-HMAC-SHA256 Credential=([^/]+)/(\\d{8})/([^/]+)/s3/aws4_request, "
    + "SignedHeaders=([a-z0-9;-]+), Signature=([0-9a-f]{64})$",
  );
  const m = re.exec(String(hdrs.authorization ?? ""));
  if (!m) return "malformed authorization";
  const [, accessKey, day, region, signedList, signature] = m as unknown as string[];
  if (accessKey !== ACCESS_KEY) return "unknown access key";
  const names = signedList!.split(";");
  for (const n of ["host", "x-amz-date", "x-amz-content-sha256", "content-type", "if-match", "if-none-match"])
    if (hdrs[n] !== undefined && !names.includes(n)) return `${n} is not signed`;
  const payloadHash = String(hdrs["x-amz-content-sha256"]);
  if (payloadHash !== createHash("sha256").update(body).digest("hex")) return "payload hash mismatch";
  const stamp = String(hdrs["x-amz-date"]);
  if (stamp.slice(0, 8) !== day) return "scope date mismatch";
  const date = new Date(stamp.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, "$1-$2-$3T$4:$5:$6Z"));
  const skip = ["host", "x-amz-date", "x-amz-content-sha256"];
  const others = Object.fromEntries(names.filter((n) => !skip.includes(n)).map((n) => [n, String(hdrs[n])]));
  const [path, query = ""] = url.split("?");
  const exp = signS3Request({
    method, host: String(hdrs.host), path: path!, query, headers: others, payloadHash,
    date, region: region!, accessKeyId: ACCESS_KEY, secretAccessKey: SECRET,
  });
  return exp.signature === signature ? null : "signature mismatch";
}

beforeAll(async () => {
  let writes = 0;
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks), method = req.method!, url = req.url!;
      seen.push({ method, url, headers: req.headers });
      const problem = verifySig(method, url, req.headers, body);
      if (problem) return res.writeHead(403, { "x-problem": problem }).end("<Error>SignatureDoesNotMatch</Error>");
      if (forceStatus) return res.writeHead(forceStatus).end(forceBody ?? "<Error/>");
      const key = decodeURIComponent(url.split("?")[0]!), cur = objects.get(key);
      if (method === "GET" || method === "HEAD") {
        if (!cur) return res.writeHead(404).end();
        res.writeHead(200, { etag: cur.etag, "content-type": cur.contentType, "content-length": cur.body.byteLength });
        return res.end(method === "GET" ? cur.body : undefined);
      }
      if (method === "DELETE") { objects.delete(key); return res.writeHead(204).end(); }
      if (method === "PUT") {
        const im = req.headers["if-match"], inm = req.headers["if-none-match"];
        if ((inm === "*" && cur) || (im !== undefined && cur?.etag !== im))
          return res.writeHead(412).end("<Error>PreconditionFailed</Error>");
        const etag = `"${createHash("md5").update(`${++writes}`).update(body).digest("hex")}"`;
        objects.set(key, { body, contentType: String(req.headers["content-type"]), etag });
        return res.writeHead(200, { etag }).end();
      }
      res.writeHead(405).end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));
beforeEach(() => { objects.clear(); seen.length = 0; forceStatus = undefined; forceBody = undefined; });

const store = (over: Partial<R2SiteStoreConfig> = {}, f: typeof fetch = fetch) =>
  createR2SiteStore({ endpoint, bucket: "sites-test", accessKeyId: ACCESS_KEY, secretAccessKey: SECRET, ...over }, { fetch: f, clock });
const bytes = (s: string) => new TextEncoder().encode(s);
const text = (d: Uint8Array) => new TextDecoder().decode(d);
const rej = (p: Promise<unknown>) => p.then(() => { throw new Error("expected a rejection"); }, (e: unknown) => e as Error);

describe("createR2SiteStore against a local S3 server", () => {
  it("round-trips CRUD, keyPrefix, encoding and SigV4 auto region", async () => {
    const r2 = store();
    expect([await r2.get("t/a/blobs/x"), await r2.head("t/a/blobs/x")]).toEqual([null, null]);
    expect(seen[0]!.headers["x-amz-date"]).toBe("20261020T123456Z");
    expect(seen[0]!.headers.authorization).toContain(`Credential=${ACCESS_KEY}/20261020/auto/s3/aws4_request`);
    expect(seen[0]!.headers["x-amz-content-sha256"]).toBe(EMPTY_PAYLOAD_SHA256);

    const put = await r2.put("t/a/blobs/x", bytes("<h1>hi</h1>"), { contentType: "text/html; charset=utf-8" });
    expect(put?.etag).toMatch(/^"[0-9a-f]{32}"$/);
    expect(await r2.head("t/a/blobs/x")).toEqual({ etag: put!.etag, size: 11 });
    const got = await r2.get("t/a/blobs/x");
    expect(got && { ...got, body: text(got.body) })
      .toEqual({ body: "<h1>hi</h1>", contentType: "text/html; charset=utf-8", etag: put!.etag });
    await r2.delete("t/a/blobs/x"); expect(await r2.get("t/a/blobs/x")).toBeNull(); await r2.delete("t/a/blobs/x");

    const enc = "t/ü ñ/a b+c(1)!*'~.txt/日本";
    await r2.put(enc, bytes("u"), { contentType: "text/plain" });
    expect(seen.at(-1)!.url).toBe("/sites-test/t/%C3%BC%20%C3%B1/a%20b%2Bc%281%29%21%2A%27~.txt/%E6%97%A5%E6%9C%AC");
    expect([text((await r2.get(enc))!.body), [...objects.keys()]]).toEqual(["u", [`/sites-test/${enc}`]]);

    seen.length = 0;
    const pref = store({ keyPrefix: "staging/" });
    await pref.put("hosts/a.example", bytes("p"), { contentType: "text/plain" });
    await pref.head("hosts/a.example"); await pref.get("hosts/a.example"); await pref.delete("hosts/a.example");
    expect(seen.map((r) => r.url)).toEqual(Array(4).fill("/sites-test/staging/hosts/a.example"));
  });

  it("handles preconditions, 409 conflict, error hygiene, and bad config/keys", async () => {
    const r2 = store(), ct = "application/json", plain = "text/plain";
    const first = await r2.put("hosts/example.com", bytes("1"), { contentType: ct, onlyIf: { absent: true } });
    expect(first).not.toBeNull();
    expect(await r2.put("hosts/example.com", bytes("2"), { contentType: ct, onlyIf: { absent: true } })).toBeNull();
    expect(await r2.put("hosts/example.com", bytes("2"), { contentType: ct, onlyIf: { etagMatches: '"stale"' } })).toBeNull();
    const second = await r2.put("hosts/example.com", bytes("3"), { contentType: ct, onlyIf: { etagMatches: first!.etag } });
    expect([second?.etag !== first!.etag, text((await r2.get("hosts/example.com"))!.body)]).toEqual([true, "3"]);
    expect(seen.filter((r) => r.method === "PUT").map((r) => [r.headers["if-none-match"], r.headers["if-match"]]))
      .toEqual([["*", undefined], ["*", undefined], [undefined, '"stale"'], [undefined, first!.etag]]);

    forceStatus = 409;
    expect(await r2.put("k", bytes("x"), { contentType: plain, onlyIf: { absent: true } })).toBeNull();
    await expect(r2.put("k", bytes("x"), { contentType: plain })).rejects.toThrow("R2 put failed with status 409");

    forceStatus = undefined;
    const e403 = await rej(store({ secretAccessKey: "wrong-secret-value-that-must-not-leak" }).get("k"));
    const sig = /Signature=([0-9a-f]+)/.exec(String(seen.at(-1)!.headers.authorization))![1]!;
    expect(e403.message).toBe("R2 get failed with status 403"); expect(e403.message).not.toContain(sig);

    forceStatus = 500;
    for (const op of [() => r2.head("k"), () => r2.put("k", bytes("x"), { contentType: plain }), () => r2.delete("k")]) {
      const e = await rej(op());
      expect(e.message).toMatch(/^R2 (head|put|delete) failed with status 500$/); expect(e.message).not.toContain(SECRET);
    }

    forceStatus = 404; forceBody = "<Error><Code>NoSuchKey</Code></Error>";
    await expect(r2.delete("t/a/blobs/x")).resolves.toBeUndefined();
    for (const b of ["<Error><Code>NoSuchBucket</Code><Message>missing</Message></Error>", ""]) {
      forceBody = b; expect((await rej(r2.delete("t/a/blobs/x"))).message).toBe("R2 delete failed with status 404");
    }
    const resetFetch: typeof fetch = async () =>
      new Response(new ReadableStream({ pull(c) { c.error(new Error("connection reset")); } }), { status: 404 });
    expect((await rej(store({}, resetFetch).delete("t/a/blobs/x"))).message).toBe("R2 delete failed with status 404");
    const netFetch: typeof fetch = async () => { throw new TypeError(`fetch failed ${SECRET}`); };
    await expect(store({}, netFetch).get("k")).rejects.toThrow(/^R2 get request failed$/);

    const deps = { fetch, clock }, base = { bucket: "sites-test", accessKeyId: ACCESS_KEY, secretAccessKey: SECRET };
    for (const [over, pat] of [
      [{ endpoint: "http://r2.example.com" }, "https"], [{ endpoint: "https://user:pw@r2.example.com" }, "credentials"],
      [{ endpoint: "https://r2.example.com/bucket" }, "path"], [{ endpoint, bucket: "Bad_Bucket" }, "bucket"],
      [{ endpoint, secretAccessKey: "" }, "credentials"],
    ] as const) expect(() => createR2SiteStore({ ...base, ...over }, deps)).toThrow(pat);
    expect(() => createR2SiteStore({ ...base, endpoint: "https://acct.r2.cloudflarestorage.com/" }, deps)).not.toThrow();
    await expect(r2.get("t/../other")).rejects.toThrow("key is not valid");
  });
});
