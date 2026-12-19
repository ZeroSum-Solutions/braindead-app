import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer as createHttpServer, type Server } from "node:http";
import { connect, createServer } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { childEnv } from "./child-env";
import { createFakeGoTrue, memoryAuthStore, serveFakeGoTrue, type FakeGoTrue } from "./fake-gotrue";
import { redactJwts } from "./redact";

// Raw-socket body-limit checks against .next-live (2 KiB /api/sign-in, 64 KiB /api/v1 proxy).
const dashboardDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
interface Upload { sent: number; response: string; hungUp: boolean }

const freePort = () => new Promise<number>((resolve, reject) => {
  const s = createServer();
  s.once("error", reject);
  s.listen(0, "127.0.0.1", () => {
    const addr = s.address();
    s.close(() => (addr && typeof addr === "object" ? resolve(addr.port) : reject(new Error("no port"))));
  });
});

function completeBody(res: string): boolean {
  const [head, ...rest] = res.split("\r\n\r\n");
  if (/\r\ntransfer-encoding: *chunked/i.test(head ?? "")) return res.endsWith("\r\n0\r\n\r\n");
  const len = /\r\ncontent-length: *(\d+)/i.exec(head ?? "")?.[1];
  return len === undefined || rest.join("\r\n\r\n").length >= Number(len);
}

async function upload(port: number, head: string, pieces: { bytes: Buffer; size: number }[]): Promise<Upload> {
  const socket = connect(port, "127.0.0.1");
  await new Promise<void>((resolve, reject) => socket.once("connect", resolve).once("error", reject));
  const out: Upload = { sent: 0, response: "", hungUp: false };
  socket.on("data", (d: Buffer) => { out.response += d.toString("latin1"); });
  for (const ev of ["end", "close", "error"] as const) socket.on(ev, () => { out.hungUp = true; });
  socket.write(head);
  for (const p of pieces) {
    if (out.hungUp || out.response.includes("\r\n\r\n")) break;
    socket.write(p.bytes);
    out.sent += p.size;
    await sleep(5);
  }
  for (let w = 0; !out.hungUp && w < 3000; w += 20) {
    if (/\r\n\r\n/.test(out.response) && !/^HTTP\/1\.1 1/.test(out.response) && completeBody(out.response)) break;
    await sleep(20);
  }
  socket.destroy();
  return out;
}

const chunkedPieces = (count: number, size: number) => {
  const frame = Buffer.concat([Buffer.from(`${size.toString(16)}\r\n`), Buffer.alloc(size, "a"), Buffer.from("\r\n")]);
  return Array.from({ length: count }, () => ({ bytes: frame, size }));
};
const statusOf = (u: Upload) => Number(/^HTTP\/1\.1 (\d{3})/.exec(u.response)?.[1] ?? 0);

test.describe("request body limits on a running server", () => {
  test.describe.configure({ mode: "serial" });
  let web: ChildProcess | undefined;
  let log = "";
  let port = 0;
  let origin = "";
  let gotrue: FakeGoTrue;
  let closeAuth: (() => Promise<void>) | undefined;
  let api: Server | undefined;
  let apiCalls = 0;
  let cookie = "";
  const owner = { id: randomUUID(), email: "owner@example.com", appMetadata: { tenant_id: randomUUID() } };
  const head = (p: string, headers: Record<string, string>) => [
    `POST ${p} HTTP/1.1`, `Host: 127.0.0.1:${port}`, `Origin: ${origin}`, "Sec-Fetch-Site: same-origin",
    "Content-Type: application/json", ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`), "", "",
  ].join("\r\n");
  const askForLink = () => fetch(`${origin}/api/sign-in`, {
    method: "POST", headers: { "Content-Type": "application/json", Origin: origin, "Sec-Fetch-Site": "same-origin" },
    body: JSON.stringify({ email: owner.email }),
  });

  test.beforeAll(async ({}, info) => {
    test.skip(info.project.name !== "desktop", "HTTP-only checks against one extra server; one project is enough");
    test.setTimeout(120_000);
    const anonKey = randomBytes(24).toString("base64url");
    gotrue = createFakeGoTrue({
      jwtSecret: randomBytes(32).toString("hex"), issuer: "http://127.0.0.1/auth/v1", anonKey, store: memoryAuthStore([owner]),
    });
    const auth = await serveFakeGoTrue(gotrue);
    closeAuth = auth.close;
    api = createHttpServer((req, res) => {
      req.resume();
      if (req.url === "/public/v1/sign-in/admit") { res.writeHead(204).end(); return; }
      apiCalls += 1;
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ items: [] }));
    });
    await new Promise<void>((r) => api!.listen(0, "127.0.0.1", r));
    port = await freePort();
    origin = `http://127.0.0.1:${port}`;
    web = spawn("pnpm", ["exec", "next", "start", "--hostname", "127.0.0.1", "--port", String(port)], {
      cwd: dashboardDir, detached: true, stdio: ["ignore", "pipe", "pipe"],
      env: childEnv({
        NEXT_DIST_DIR: ".next-live", ZS_API_URL: `http://127.0.0.1:${(api.address() as { port: number }).port}`,
        SUPABASE_URL: auth.url, SUPABASE_ANON_KEY: anonKey,
        DASHBOARD_SIGN_IN_PER_ADDRESS: "10000", DASHBOARD_SIGN_IN_GLOBAL: "10000",
        DASHBOARD_SIGN_IN_LIMITER_SECRET: randomBytes(32).toString("hex"), NEXT_TELEMETRY_DISABLED: "1",
      }) as NodeJS.ProcessEnv,
    });
    for (const s of [web.stdout!, web.stderr!]) s.on("data", (c: Buffer) => { log += c; });
    for (let i = 0; ; i += 1) {
      if (web.exitCode !== null) throw new Error(`next start exited: ${redactJwts(log)}`);
      if (i > 240) throw new Error(`next start did not answer: ${redactJwts(log)}`);
      if (await fetch(`${origin}/api/session`).then((r) => r.status < 500, () => false)) break;
      await sleep(250);
    }
    expect((await askForLink()).status).toBe(204);
    const link = new URL(gotrue.lastLink(owner.email)!);
    const confirmed = await fetch(`${origin}${link.pathname}${link.search}`, { redirect: "manual" });
    expect(confirmed.status).toBe(303);
    cookie = confirmed.headers.getSetCookie().map((h) => h.split(";")[0]).join("; ");
    expect(cookie).toContain("zs-auth");
  });

  test.afterAll(async () => {
    if (web?.pid !== undefined && web.exitCode === null) {
      const exited = new Promise((r) => web!.once("exit", r));
      try { process.kill(-web.pid, "SIGTERM"); } catch { /* gone */ }
      await exited;
    }
    await closeAuth?.();
    await new Promise((r) => (api ? api.close(r) : r(undefined)));
  });

  test.afterEach(() => {
    expect(web?.exitCode ?? null, redactJwts(log)).toBeNull();
    expect(redactJwts(log)).not.toMatch(/uncaught|unhandled/i);
  });

  for (const c of [
    { name: "sign-in: a declared Content-Length over 2 KiB gets 413 before any body is sent",
      path: "/api/sign-in", headers: { "Content-Length": "1000000" }, body: '{"error":"too_large"}',
      pieces: [] as { bytes: Buffer; size: number }[], sent: [0, 0] as const, check: "otp" as const },
    { name: "sign-in: a chunked upload past 2 KiB gets 413 while the client is still sending",
      path: "/api/sign-in", headers: { "Transfer-Encoding": "chunked" }, body: '{"error":"too_large"}',
      pieces: chunkedPieces(128, 512), sent: [2049, 16 * 1024 - 1] as const, check: "otp" as const },
    { name: "proxy: a declared Content-Length over 64 KiB gets 413 before any body is sent",
      path: "/api/v1/crm/contacts", headers: { "Content-Length": "10000000" }, body: '"code":"ValidationFailed"',
      pieces: [] as { bytes: Buffer; size: number }[], sent: [0, 0] as const, check: "api" as const },
    { name: "proxy: a chunked upload past 64 KiB gets 413 while the client is still sending",
      path: "/api/v1/crm/contacts", headers: { "Transfer-Encoding": "chunked" }, body: '"code":"ValidationFailed"',
      pieces: chunkedPieces(256, 4096), sent: [64 * 1024 + 1, 256 * 1024 - 1] as const, check: "api" as const },
  ]) {
    test(c.name, async () => {
      const otpBefore = gotrue.calls.filter((x) => x.path === "/auth/v1/otp").length;
      const headers = c.check === "api" ? { Cookie: cookie, ...c.headers } : c.headers;
      const res = await upload(port, head(c.path, headers), c.pieces);
      expect(statusOf(res), res.response).toBe(413);
      expect(res.response).toContain(c.body);
      if (c.sent[0] === 0 && c.sent[1] === 0) expect(res.sent).toBe(0);
      else { expect(res.sent).toBeGreaterThanOrEqual(c.sent[0]); expect(res.sent).toBeLessThanOrEqual(c.sent[1]); }
      if (c.check === "otp") expect(gotrue.calls.filter((x) => x.path === "/auth/v1/otp")).toHaveLength(otpBefore);
      else expect(apiCalls).toBe(0);
    });
  }

  test("a client that hangs up mid-body does not hurt the server", async () => {
    const callsBefore = apiCalls;
    for (const [target, headers] of [
      ["/api/sign-in", { "Content-Length": "1000" }],
      ["/api/sign-in", { "Transfer-Encoding": "chunked" }],
      ["/api/v1/crm/contacts", { Cookie: cookie, "Content-Length": "20000" }],
      ["/api/v1/crm/contacts", { Cookie: cookie, "Transfer-Encoding": "chunked" }],
    ] as const) {
      const socket = connect(port, "127.0.0.1");
      await new Promise<void>((r, rej) => socket.once("connect", r).once("error", rej));
      socket.on("error", () => {});
      socket.write(head(target, headers));
      socket.write("Transfer-Encoding" in headers ? "64\r\n" + "a".repeat(50) : "a".repeat(100));
      await sleep(200);
      socket.destroy();
    }
    await sleep(500);
    expect((await askForLink()).status).toBe(204);
    const proxied = await fetch(`${origin}/api/v1/crm/contacts`, {
      method: "POST", body: JSON.stringify({ name: "Ada" }),
      headers: { Cookie: cookie, "Content-Type": "application/json", Origin: origin, "Sec-Fetch-Site": "same-origin" },
    });
    expect(proxied.status).toBe(200);
    expect(apiCalls).toBe(callsBefore + 1);
  });
});
