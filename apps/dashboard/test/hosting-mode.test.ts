import { readdirSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hostingModeGuard, hostingModeProblem } from "../src/lib/server/hosting-mode";
import { config as proxyConfig, proxy } from "../src/proxy";

const LIVE = { ZS_API_URL: "https://api.example.test", ZS_API_TOKEN: "t" };

describe("hosting mode guard", () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  it("passes matching modes, logs once on mismatch, and omits URL/token secrets", async () => {
    expect([hostingModeProblem("live", LIVE), hostingModeProblem("demo", {}),
      hostingModeProblem("demo", { ZS_API_URL: "  " }), hostingModeGuard("demo", {}, () => undefined)])
      .toEqual([null, null, null, null]);
    const log = vi.fn(), demoRes = hostingModeGuard("demo", LIVE, log)!, demoText = await demoRes.text();
    expect([demoRes.status, demoRes.headers.get("cache-control")]).toEqual([500, "no-store"]);
    expect(demoText).toMatch(/built for demo mode .* server has ZS_API_URL set/);
    expect(demoText).not.toContain(LIVE.ZS_API_URL);
    expect(demoText).not.toContain("api.example.test");
    hostingModeGuard("demo", LIVE, log);
    expect([log.mock.calls.length, String(log.mock.calls[0]![0])]).toEqual([1, expect.stringMatching(/Hosting mode mismatch/)]);
    const liveRes = hostingModeGuard("live", {}, () => undefined)!;
    expect([liveRes.status, await liveRes.text()]).toEqual([500, expect.stringMatching(/built for live mode .* server has no ZS_API_URL/)]);
    expect(hostingModeProblem(undefined, LIVE)).toMatch(/built for demo mode/);
  });

  it("checks proxy directionality and matcher exclusion of /api", () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    for (const [mode, url, status] of [["demo", LIVE.ZS_API_URL, 500], ["live", "", 500], ["live", LIVE.ZS_API_URL, 200]] as const) {
      vi.stubEnv("NEXT_PUBLIC_API_MODE", mode); vi.stubEnv("ZS_API_URL", url);
      const res = proxy();
      expect(res.status).toBe(status);
      if (status === 200) expect(res.headers.get("x-middleware-next")).toBe("1");
    }
    const matchers = proxyConfig.matcher.map((s) => new RegExp(`^${s}$`)), proxied = (p: string) => matchers.some((m) => m.test(p));
    for (const p of ["/", "/inbox", "/sign-in", "/sign-up", "/auth/confirm", "/sw.js"]) expect(proxied(p), p).toBe(true);
    for (const p of ["/api/sign-in", "/api/sign-up", "/api/sign-up/finish", "/api/sign-out", "/api/session", "/api/v1/crm/contacts", "/_next/static/chunk.js"]) {
      expect(proxied(p), p).toBe(false);
    }
  });

  it("guards core /api routes in both directions and every exported handler under src/app/api", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const fetchSpy = vi.spyOn(globalThis, "fetch"), ctx = { params: Promise.resolve({ path: ["v1", "crm", "contacts"] }) };
    const [session, signIn, signOut, apiProxy] = await Promise.all([
      import("../src/app/api/session/route"), import("../src/app/api/sign-in/route"),
      import("../src/app/api/sign-out/route"), import("../src/app/api/[...path]/route")]);
    const post = (p: string) => new Request(`http://127.0.0.1${p}`, { method: "POST", body: "{}" });
    for (const [built, url] of [["demo", LIVE.ZS_API_URL], ["live", ""]] as const) {
      vi.stubEnv("NEXT_PUBLIC_API_MODE", built); vi.stubEnv("ZS_API_URL", url);
      const answers = await Promise.all([
        session.GET(new Request("http://127.0.0.1/api/session")), signIn.POST(post("/api/sign-in")), signOut.POST(post("/api/sign-out")),
        apiProxy.GET(new Request("http://127.0.0.1/api/v1/crm/contacts"), ctx), apiProxy.POST(post("/api/v1/crm/contacts"), ctx),
        apiProxy.DELETE(new Request("http://127.0.0.1/api/v1/crm/contacts", { method: "DELETE" }), ctx)]);
      for (const a of answers) expect([a.status, await a.text()]).toEqual([500, expect.stringMatching(/Dashboard misconfigured/)]);
    }
    vi.stubEnv("NEXT_PUBLIC_API_MODE", "demo"); vi.stubEnv("ZS_API_URL", LIVE.ZS_API_URL);
    const apiDir = new URL("../src/app/api/", import.meta.url);
    const files = readdirSync(apiDir, { recursive: true, encoding: "utf8" }).filter((f) => /(^|\/)route\.ts$/.test(f));
    expect(files.length).toBeGreaterThanOrEqual(4);
    let handlers = 0;
    for (const file of files) {
      const route = (await import(new URL(file, apiDir).href)) as Record<string, unknown>;
      for (const method of ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
        if (typeof route[method] !== "function") continue;
        handlers += 1;
        const body = method === "GET" || method === "HEAD" ? null : "{}";
        const ans = await (route[method] as (r: Request, c: unknown) => Promise<Response>)(
          new Request("http://127.0.0.1/api/x", { method, body }), { params: Promise.resolve({ path: ["v1", "me"] }) });
        expect(ans.status, `${method} ${file}`).toBe(500);
      }
    }
    expect([handlers >= 6, fetchSpy.mock.calls.length]).toEqual([true, 0]);
  });
});
