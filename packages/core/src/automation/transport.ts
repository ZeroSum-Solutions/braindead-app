// M5 Activepieces webhook transport (W-2, W-8): HTTPS only, no redirects, blocks private/loopback IPs at save and DNS lookup.
import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";

const blocked = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) blocked.addSubnet(net, prefix, "ipv4");
for (const [net, prefix] of [
  ["::", 128], ["::1", 128], ["64:ff9b::", 96], ["64:ff9b:1::", 48], ["100::", 64], ["2001::", 23], ["2001:db8::", 32],
  ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8],
] as const) blocked.addSubnet(net, prefix, "ipv6");
const loopback = new BlockList();
loopback.addSubnet("127.0.0.0", 8, "ipv4");
loopback.addAddress("::1", "ipv6");

function ipv6Groups(address: string): number[] | null {
  if (isIP(address) !== 6) return null;
  let text = address.toLowerCase().split("%")[0]!;
  const tail = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (tail) {
    const [a, b, c, d] = tail.slice(1).map(Number) as [number, number, number, number];
    text = `${text.slice(0, tail.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, rest] = text.includes("::") ? text.split("::") as [string, string] : [text, null];
  const left = head ? head.split(":") : [];
  const right = rest ? rest.split(":") : [];
  const fill = rest === null ? [] : Array<string>(8 - left.length - right.length).fill("0");
  const groups = [...left, ...fill, ...right].map((g) => Number.parseInt(g, 16));
  return groups.length === 8 && groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? groups : null;
}

/** Extract IPv4 from `::/96`, `::ffff:0:0/96`, SIIT `::ffff:0:0:0/96`, or 6to4 `2002::/16` (excluding `::` and `::1`). */
function embeddedIpv4(address: string): string | null {
  const g = ipv6Groups(address);
  if (!g) return null;
  const v4 = (hi: number, lo: number) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  const zero = (from: number, to: number) => g.slice(from, to).every((x) => x === 0);
  if (zero(0, 6) && g[6] === 0 && g[7]! <= 1) return null;
  if (zero(0, 5) && (g[5] === 0 || g[5] === 0xffff)) return v4(g[6]!, g[7]!);
  if (zero(0, 4) && g[4] === 0xffff && g[5] === 0) return v4(g[6]!, g[7]!);
  return g[0] === 0x2002 ? v4(g[1]!, g[2]!) : null;
}

export interface UrlPolicy { readonly allowLoopback?: boolean }

export function addressRefused(address: string, policy: UrlPolicy = {}): boolean {
  const v4 = embeddedIpv4(address);
  const family = v4 ? 4 : isIP(address);
  if (family === 0) return true;
  const type = family === 4 ? "ipv4" : "ipv6";
  const value = v4 ?? address;
  return !(policy.allowLoopback && loopback.check(value, type)) && blocked.check(value, type);
}

const PRIVATE_SUFFIXES = [".localhost", ".local", ".internal", ".home.arpa"];

export function webhookUrlProblem(raw: string, policy: UrlPolicy = {}): string | null {
  let url: URL;
  try { url = new URL(raw); } catch { return "not_a_url"; }
  const host = url.hostname.toLowerCase();
  const bare = host.startsWith("[") ? host.slice(1, -1) : host.replace(/\.$/, "");
  const literal = isIP(bare) !== 0;
  const isLoopback = bare === "localhost" || (literal && !addressRefused(bare, { allowLoopback: true }) && addressRefused(bare));
  if (url.username || url.password) return "credentials_in_url";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback && policy.allowLoopback)) return "https_required";
  if (literal) return addressRefused(bare, policy) ? "private_address" : null;
  if (bare === "localhost") return policy.allowLoopback ? null : "private_address";
  return !bare.includes(".") || PRIVATE_SUFFIXES.some((s) => bare.endsWith(s)) ? "private_address" : null;
}

export interface WebhookPost {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly signal: AbortSignal;
}
export type WebhookResponse = { readonly status: number } | { readonly error: string };
export interface WebhookTransport { post(request: WebhookPost): Promise<WebhookResponse> }
type Lookup = (
  hostname: string, options: { all: true },
  callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void,
) => void;

const RESPONSE_LIMIT = 4096;

export function createNodeWebhookTransport(options: UrlPolicy & { readonly lookup?: Lookup } = {}): WebhookTransport {
  const resolve: Lookup = options.lookup ?? ((hostname, opts, cb) => dnsLookup(hostname, opts, cb));
  const guardedLookup = (hostname: string, opts: object, cb: (...args: unknown[]) => void) => {
    resolve(hostname, { all: true }, (error, addresses) => {
      if (error) return cb(error);
      if (addresses.length === 0 || addresses.some((e) => addressRefused(e.address, options))) {
        return cb(Object.assign(new Error("Address refused by the webhook URL policy"), { code: "EADDRREFUSED" }));
      }
      return (opts as { all?: boolean }).all ? cb(null, addresses) : cb(null, addresses[0]!.address, addresses[0]!.family);
    });
  };
  return {
    post: (input) => new Promise<WebhookResponse>((settle) => {
      const problem = webhookUrlProblem(input.url, options);
      if (problem) return settle({ error: `url_${problem}` });
      const url = new URL(input.url);
      const send = url.protocol === "https:" ? httpsRequest : httpRequest;
      const literal = isIP(url.hostname.replace(/^\[|\]$/g, "")) !== 0;
      let done = false;
      const finish = (result: WebhookResponse) => { if (!done) { done = true; settle(result); } };
      const req = send(url, {
        method: "POST",
        headers: { ...input.headers, "content-length": Buffer.byteLength(input.body).toString() },
        ...(literal ? {} : { lookup: guardedLookup as never }), // IP literals skip lookup; already checked above.
        signal: input.signal,
      }, (res) => {
        let read = 0;
        res.on("data", (chunk: Buffer) => { read += chunk.length; if (read > RESPONSE_LIMIT) res.destroy(); });
        res.on("close", () => finish({ status: res.statusCode ?? 0 }));
        res.on("error", () => finish({ status: res.statusCode ?? 0 }));
      });
      req.on("error", (error: NodeJS.ErrnoException) => {
        if (input.signal.aborted) return finish({ error: "timeout" });
        finish({ error: error.code === "EADDRREFUSED" ? "address_refused" : `network_${(error.code ?? "error").toLowerCase()}` });
      });
      req.end(input.body);
    }),
  };
}
