// Client IP canonicalization, trusted proxy parsing, and IPv6 /64 bucketing (public-intake.md P-10).
import { BlockList, isIP } from "node:net";

export interface ClientIpConfig {
  readonly header?: string | undefined;
  readonly trustedProxies?: readonly string[] | undefined;
}
export type HeaderReader = (name: string) => string | undefined;
export const UNKNOWN_ADDRESS = "unknown";

const IPV4_MAPPED = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/;
const ipType = (ip: string) => (isIP(ip) === 4 ? "ipv4" : "ipv6");

export function canonicalIp(raw: string): string | null {
  let value = raw.trim();
  const bracketed = /^\[([^\]]+)\](?::\d{1,5})?$/.exec(value);
  if (bracketed) value = bracketed[1]!;
  else if (/^\d{1,3}(\.\d{1,3}){3}:\d{1,5}$/.test(value)) value = value.slice(0, value.lastIndexOf(":"));
  const zone = value.indexOf("%");
  if (zone !== -1) value = value.slice(0, zone);
  const version = isIP(value);
  if (version === 4) return value;
  if (version !== 6) return null;
  const compressed = new URL(`http://[${value}]/`).hostname.slice(1, -1);
  const mapped = IPV4_MAPPED.exec(compressed);
  if (!mapped) return compressed;
  const hi = Number.parseInt(mapped[1]!, 16), lo = Number.parseInt(mapped[2]!, 16);
  return [hi >> 8, hi & 255, lo >> 8, lo & 255].join(".");
}

export function trustedProxyList(entries: readonly string[]): BlockList {
  const list = new BlockList();
  for (const entry of entries) {
    const [address = "", prefix, extra] = entry.trim().split("/");
    const ip = canonicalIp(address);
    if (ip === null || extra !== undefined) throw new Error(`Invalid trusted proxy: ${entry}`);
    const type = ipType(ip);
    if (prefix === undefined) { list.addAddress(ip, type); continue; }
    const bits = /^\d{1,3}$/.test(prefix) ? Number(prefix) : Number.NaN;
    if (!(bits >= 0 && bits <= (type === "ipv4" ? 32 : 128))) throw new Error(`Invalid trusted proxy: ${entry}`);
    list.addSubnet(ip, bits, type);
  }
  return list;
}

export function createClientAddress(config: ClientIpConfig = {}) {
  const header = config.header?.toLowerCase();
  const proxies = config.trustedProxies?.length ? trustedProxyList(config.trustedProxies) : null;
  return (socketAddress: string | undefined, read: HeaderReader): string => {
    const socket = socketAddress === undefined ? null : canonicalIp(socketAddress);
    if (header !== undefined) {
      const value = read(header);
      return (value === undefined || value.includes(",") ? null : canonicalIp(value)) ?? socket ?? UNKNOWN_ADDRESS;
    }
    if (proxies === null || socket === null || !proxies.check(socket, ipType(socket))) return socket ?? UNKNOWN_ADDRESS;
    const hops = (read("x-forwarded-for") ?? "").split(",").map((e) => e.trim()).filter(Boolean);
    let caller = socket;
    for (let i = hops.length - 1; i >= 0; i -= 1) {
      const ip = canonicalIp(hops[i]!);
      if (ip === null) break;
      caller = ip;
      if (!proxies.check(ip, ipType(ip))) break;
    }
    return caller;
  };
}

export function addressBucket(address: string): string {
  if (isIP(address) !== 6) return address;
  const [head = "", tail = ""] = address.split("::");
  const left = head ? head.split(":") : [], right = tail ? tail.split(":") : [];
  const groups = address.includes("::") ? [...left, ...Array<string>(8 - left.length - right.length).fill("0"), ...right] : left;
  return `${groups.slice(0, 4).map((g) => Number.parseInt(g, 16).toString(16)).join(":")}::/64`;
}
