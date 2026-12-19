import { describe, expect, it } from "vitest";
import { addressBucket, canonicalIp, createClientAddress, trustedProxyList, UNKNOWN_ADDRESS } from "../src/public/client-ip.js";
const hdr = (v: Record<string, string>) => (n: string) => v[n.toLowerCase()];

describe("client address (public-intake.md P-10)", () => {
  it("canonicalizes, walks trusted proxies, validates CIDRs, and buckets IPv6 /64", () => {
    for (const [raw, exp] of [[" 192.0.2.1 ", "192.0.2.1"], ["192.0.2.1:8080", "192.0.2.1"], ["::ffff:192.0.2.1", "192.0.2.1"],
      ["[::FFFF:c000:0201]:443", "192.0.2.1"], ["2001:DB8:0:0:0:0:0:1", "2001:db8::1"], ["fe80::1%eth0", "fe80::1"],
    ] as const) expect(canonicalIp(raw)).toBe(exp);
    for (const bad of ["", "unknown", "192.0.2", "192.0.2.256", "2001:db8::1::2", "example.com", "1.2.3.4, 5.6.7.8"])
      expect(canonicalIp(bad), bad).toBeNull();
    const sock = createClientAddress();
    expect([sock("192.0.2.9", hdr({ "x-forwarded-for": "198.51.100.1", "x-real-ip": "198.51.100.2" })),
      sock("::ffff:192.0.2.9", hdr({})), sock(undefined, hdr({})),]).toEqual(["192.0.2.9", "192.0.2.9", UNKNOWN_ADDRESS]);
    const plat = createClientAddress({ header: "x-vercel-forwarded-for" });
    expect(plat("10.1.1.1", hdr({ "x-vercel-forwarded-for": "198.51.100.7" }))).toBe("198.51.100.7");
    for (const v of [undefined, "", "not-an-ip", "198.51.100.7, 198.51.100.8"])
      expect(plat("10.1.1.1", hdr(v === undefined ? {} : { "x-vercel-forwarded-for": v }))).toBe("10.1.1.1");
    expect(plat("10.1.1.1", hdr({ "x-forwarded-for": "198.51.100.9" }))).toBe("10.1.1.1");
    const proxy = createClientAddress({ trustedProxies: ["10.0.0.0/8", "fd00::/8"] });
    for (const [peer, xff, exp] of [["203.0.113.5", "192.0.2.1", "203.0.113.5"], ["10.0.0.1", "spoofed, 192.0.2.1", "192.0.2.1"],
      ["10.0.0.1", "192.0.2.66, 192.0.2.1, 10.2.3.4, fd00::5", "192.0.2.1"], ["10.0.0.1", "10.9.9.9", "10.9.9.9"],
      ["10.0.0.1", "192.0.2.1, garbage, 10.2.3.4", "10.2.3.4"], ["10.0.0.1", "", "10.0.0.1"], ["::ffff:10.0.0.1", "192.0.2.1", "192.0.2.1"],
    ] as const) expect(proxy(peer, hdr({ "x-forwarded-for": xff }))).toBe(exp);
    for (const entry of ["10.0.0.0/33", "fd00::/129", "10.0.0.0/8/8", "proxy.internal", "10.0.0.0/x"])
      expect(() => trustedProxyList([entry])).toThrow(/Invalid trusted proxy/);
    expect(trustedProxyList(["10.0.0.0/8", "192.0.2.1", "fd00::/8"]).check("10.4.5.6")).toBe(true);
    for (const [ip, b] of [["192.0.2.1", "192.0.2.1"], ["2001:db8:1:2::1", "2001:db8:1:2::/64"],
      ["2001:db8:1:2:ffff:ffff:ffff:ffff", "2001:db8:1:2::/64"], ["2001:db8::1", "2001:db8:0:0::/64"],
      ["::1", "0:0:0:0::/64"], [UNKNOWN_ADDRESS, UNKNOWN_ADDRESS],] as const) expect(addressBucket(ip)).toBe(b);
  });
});
