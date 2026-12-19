// activepieces.md W-2, W-8: receiver URL policy and HTTP transport (127.0.0.1 only).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addressRefused, createNodeWebhookTransport, webhookUrlProblem } from "../../src/index.js";
import { readBody, startHttpServer } from "../delivery/fakes.js";

describe("receiver URL policy (W-2)", () => {
  it.each([
    ["https://cloud.activepieces.com/api/v1/webhooks/abc", undefined, null],
    ["https://automations.haldenrowe.example:8443/hook?x=1", undefined, null],
    ["https://93.184.216.34/hook", undefined, null], ["https://[2606:4700::1111]/hook", undefined, null],
    ["https://cloud.activepieces.com./hook", undefined, null], ["https://[::ffff:5db8:d822]/hook", undefined, null],
    ["https://[::5db8:d822]/hook", undefined, null], ["https://[2002:5db8:d822::1]/hook", undefined, null],
    ["http://127.0.0.1:9999/hook", { allowLoopback: true }, null], ["http://localhost:9999/hook", { allowLoopback: true }, null],
    ["http://localhost.:9999/hook", { allowLoopback: true }, null], ["https://[::1]/hook", { allowLoopback: true }, null],
    ["https://[::7f00:1]/hook", { allowLoopback: true }, null], ["http://10.0.0.1/hook", { allowLoopback: true }, "https_required"],
    ["https://10.0.0.1/hook", { allowLoopback: true }, "private_address"],
    ["https://[::a00:1]/hook", { allowLoopback: true }, "private_address"],
    ["http://cloud.activepieces.com/hook", undefined, "https_required"],
    ["https://user:pass@cloud.activepieces.com/hook", undefined, "credentials_in_url"], ["not a url", undefined, "not_a_url"],
  ] as const)("webhookUrlProblem(%s, %j) -> %s", (url, policy, exp) => expect(webhookUrlProblem(url, policy)).toBe(exp));

  it("refuses private/reserved/trailing-dot/IPv4-in-IPv6 URLs and checks addressRefused", () => {
    for (const url of [
      "https://localhost/hook", "https://intranet/hook", "https://box.local/hook", "https://api.internal/hook",
      "https://127.0.0.1/hook", "https://10.1.2.3/hook", "https://172.20.0.1/hook", "https://192.168.1.10/hook",
      "https://169.254.169.254/latest/meta-data", "https://100.64.0.1/hook", "https://0.0.0.0/hook",
      "https://[::1]/hook", "https://[fd00::1]/hook", "https://[fe80::1]/hook", "https://[::ffff:127.0.0.1]/hook",
      "https://[::ffff:a9fe:a9fe]/hook", "https://[::127.0.0.1]/hook", "https://[::7f00:1]/hook", "https://[::10.0.0.1]/hook",
      "https://[::a00:1]/hook", "https://[::ffff:0:127.0.0.1]/hook", "https://[::ffff:0:7f00:1]/hook",
      "https://[::ffff:a00:1]/hook", "https://[0:0:0:0:0:ffff:a9fe:a9fe]/hook", "https://[2002:a00:1::]/hook",
      "https://[2002:7f00:1::1]/hook", "https://[::]/hook", "https://localhost./hook", "https://intranet./hook",
      "https://box.local./hook", "https://svc.internal./hook", "https://x.localhost./hook", "https://nas.home.arpa./hook",
    ]) expect(webhookUrlProblem(url), url).toBe("private_address");
    for (const [addr, refused] of [["::ffff:10.0.0.1", true], ["::ffff:93.184.216.34", false], ["0:0:0:0:0:ffff:7f00:1", true],
      ["::ffff:0:a00:1", true], ["93.184.216.34", false], ["not-an-ip", true]] as const) expect(addressRefused(addr)).toBe(refused);
  });
});

describe("node transport (W-8)", () => {
  const seen: { headers: Record<string, unknown>; body: string }[] = [];
  let server: Awaited<ReturnType<typeof startHttpServer>>;
  beforeAll(async () => {
    server = await startHttpServer(async (req, res) => {
      seen.push({ headers: req.headers, body: await readBody(req) });
      if (req.url === "/redirect") return void res.writeHead(307, { location: "http://127.0.0.1:1/elsewhere" }).end();
      if (req.url === "/slow") return void setTimeout(() => res.writeHead(200).end(), 2_000);
      if (req.url === "/big") return void res.writeHead(200).end("x".repeat(100_000));
      res.writeHead(req.url === "/gone" ? 410 : 204).end();
    });
  });
  afterAll(async () => { await server?.close(); });
  const post = (path: string, t = createNodeWebhookTransport({ allowLoopback: true }), signal = new AbortController().signal) =>
    t.post({
      url: `${server.url}${path}`, headers: { "webhook-id": "evt_1", "content-type": "application/json" }, body: '{"a":1}', signal,
    });

  it("posts exact body/headers, never follows redirects, blocks loopback/rebinding, handles aborts & ECONNREFUSED", async () => {
    expect(await post("/ok")).toEqual({ status: 204 });
    expect(seen.at(-1)).toMatchObject({ body: '{"a":1}', headers: { "webhook-id": "evt_1", "content-length": "7" } });
    expect([await post("/gone"), await post("/big")]).toEqual([{ status: 410 }, { status: 200 }]);
    const b1 = seen.length;
    expect(await post("/redirect")).toEqual({ status: 307 });
    expect(seen.length).toBe(b1 + 1);

    expect(await post("/ok", createNodeWebhookTransport())).toEqual({ error: "url_https_required" });
    const rebind = (addrs: { address: string; family: number }[]) => createNodeWebhookTransport({
      lookup: (_h, _o, cb) => cb(null, addrs),
    }).post({ url: "https://hooks.haldenrowe.example/x", headers: {}, body: "{}", signal: new AbortController().signal });
    expect(await rebind([{ address: "93.184.216.34", family: 4 }, { address: "10.0.0.7", family: 4 }]))
      .toEqual({ error: "address_refused" });
    expect(await rebind([{ address: "127.0.0.1", family: 4 }])).toEqual({ error: "address_refused" });
    expect(seen.length).toBe(b1 + 1);

    const ac = new AbortController(); setTimeout(() => ac.abort(), 100);
    expect(await post("/slow", undefined, ac.signal)).toEqual({ error: "timeout" });
    const t = createNodeWebhookTransport({ allowLoopback: true });
    expect(await t.post({ url: "http://127.0.0.1:1/x", headers: {}, body: "{}", signal: new AbortController().signal }))
      .toEqual({ error: "network_econnrefused" });
  });
});
