// activepieces.md W-2, W-5, W-6, W-8, W-9: URL policy, HTTP transport, derived secrets & tokens.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addressRefused, createNodeWebhookTransport, signAutomationToken, signingSecrets, signWebhookBody,
  verifyAutomationToken, verifyResendWebhook, webhookSignatureHeader, webhookSigningSecret, webhookUrlProblem,
} from "../../src/index.js";
import { openSignal, readBody, startHttpServer } from "../delivery/fakes.js";
import { has } from "../delivery/helpers.js";
import { KEY, OTHER_KEY } from "./helpers.js";

describe("receiver URL policy (W-2)", () => {
  const lb = { allowLoopback: true };
  it.each([
    ...[
      "https://cloud.activepieces.com/api/v1/webhooks/abc", "https://automations.haldenrowe.example:8443/hook?x=1",
      "https://93.184.216.34/hook", "https://[2606:4700::1111]/hook", "https://cloud.activepieces.com./hook",
      "https://[::ffff:5db8:d822]/hook", "https://[::5db8:d822]/hook", "https://[2002:5db8:d822::1]/hook",
    ].map((u): [string, { allowLoopback?: boolean } | undefined, string | null] => [u, undefined, null]),
    ...["http://127.0.0.1:9999/hook", "http://localhost:9999/hook", "http://localhost.:9999/hook",
      "https://[::1]/hook", "https://[::7f00:1]/hook"]
      .map((u): [string, { allowLoopback?: boolean } | undefined, string | null] => [u, lb, null]),
    ["http://10.0.0.1/hook", lb, "https_required"], ["https://10.0.0.1/hook", lb, "private_address"],
    ["https://[::a00:1]/hook", lb, "private_address"], ["http://cloud.activepieces.com/hook", undefined, "https_required"],
    ["https://user:pass@cloud.activepieces.com/hook", undefined, "credentials_in_url"], ["not a url", undefined, "not_a_url"],
  ])("webhookUrlProblem(%s, %j) -> %s", (url, policy, exp) => expect(webhookUrlProblem(url, policy)).toBe(exp));

  it("refuses private/reserved/trailing-dot/IPv4-in-IPv6 URLs and checks addressRefused", () => {
    for (const host of [
      "localhost", "intranet", "box.local", "api.internal", "127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.10", "169.254.169.254",
      "100.64.0.1", "0.0.0.0", "[::1]", "[fd00::1]", "[fe80::1]", "[::ffff:127.0.0.1]", "[::ffff:a9fe:a9fe]", "[::127.0.0.1]",
      "[::7f00:1]", "[::10.0.0.1]", "[::a00:1]", "[::ffff:0:127.0.0.1]", "[::ffff:0:7f00:1]", "[::ffff:a00:1]",
      "[0:0:0:0:0:ffff:a9fe:a9fe]", "[2002:a00:1::]", "[2002:7f00:1::1]", "[::]", "localhost.", "intranet.", "box.local.",
      "svc.internal.", "x.localhost.", "nas.home.arpa.",
    ]) expect(webhookUrlProblem(`https://${host}/hook`), host).toBe("private_address");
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
  const post = (path: string, t = createNodeWebhookTransport({ allowLoopback: true }), signal = openSignal().signal) => t.post({
    url: `${server.url}${path}`, headers: { "webhook-id": "evt_1", "content-type": "application/json" }, body: '{"a":1}', signal,
  });

  it("posts exact body/headers, never follows redirects, blocks loopback/rebinding, handles aborts & ECONNREFUSED", async () => {
    expect([await post("/ok"), seen.at(-1), await post("/gone"), await post("/big")]).toEqual([
      { status: 204 }, has({ body: '{"a":1}', headers: has({ "webhook-id": "evt_1", "content-length": "7" }) }),
      { status: 410 }, { status: 200 },
    ]);
    const b1 = seen.length;
    expect([await post("/redirect"), seen.length, await post("/ok", createNodeWebhookTransport())])
      .toEqual([{ status: 307 }, b1 + 1, { error: "url_https_required" }]);
    const rebind = (addrs: { address: string; family: number }[]) => createNodeWebhookTransport({
      lookup: (_h, _o, cb) => cb(null, addrs),
    }).post({ url: "https://hooks.haldenrowe.example/x", headers: {}, body: "{}", signal: openSignal().signal });
    const ac = new AbortController(); setTimeout(() => ac.abort(), 100);
    expect([
      await rebind([{ address: "93.184.216.34", family: 4 }, { address: "10.0.0.7", family: 4 }]),
      await rebind([{ address: "127.0.0.1", family: 4 }]), seen.length, await post("/slow", undefined, ac.signal),
      await createNodeWebhookTransport({ allowLoopback: true })
        .post({ url: "http://127.0.0.1:1/x", headers: {}, body: "{}", signal: openSignal().signal }),
    ]).toEqual([
      { error: "address_refused" }, { error: "address_refused" }, b1 + 1, { error: "timeout" }, { error: "network_econnrefused" },
    ]);
  });
});

describe("derived secrets, signatures and tokens (W-5, W-6, W-9)", () => {
  const [tenantId, endpointId, tokenId] = [randomUUID(), randomUUID(), randomUUID()];

  it("derives per-tenant/endpoint/version whsec_ secrets, signs and rotates version+key (W-5, W-6)", () => {
    const s = webhookSigningSecret(KEY, tenantId, endpointId, 1);
    expect([s, webhookSigningSecret(KEY, tenantId.toUpperCase(), endpointId, 1)])
      .toEqual([expect.stringMatching(/^whsec_[A-Za-z0-9+/]{43}=$/), s]);
    for (const other of [webhookSigningSecret(KEY, tenantId, endpointId, 2), webhookSigningSecret(KEY, randomUUID(), endpointId, 1),
      webhookSigningSecret(KEY, tenantId, randomUUID(), 1), webhookSigningSecret(OTHER_KEY, tenantId, endpointId, 1)])
      expect(other).not.toBe(s);
    const [body, now] = [JSON.stringify({ id: "evt_1", type: "lead.created", data: { name: "Rowan" } }), new Date("2026-10-19T08:00:00Z")];
    const ts = Math.floor(now.getTime() / 1000);
    const check = (sig: string, raw = body) => verifyResendWebhook({
      secrets: { current: s }, headers: { id: "evt_1", timestamp: String(ts), signature: sig }, body: Buffer.from(raw), now,
    });
    const hdr = webhookSignatureHeader([s], "evt_1", ts, body);
    expect([check(hdr), check(hdr, `${body} `),
      check(signWebhookBody(webhookSigningSecret(KEY, tenantId, endpointId, 2), "evt_1", ts, body))])
      .toEqual([has({ ok: true, id: "evt_1" }), has({ ok: false, reason: "bad_signature" }), has({ ok: false, reason: "bad_signature" })]);
    const both = signingSecrets({ current: KEY, previous: OTHER_KEY }, tenantId, endpointId, { secretVersion: 2, previousVersion: 1 });
    const multi = webhookSignatureHeader(both, "evt_2", 1_000, "{}");
    expect([signingSecrets({ current: KEY }, tenantId, endpointId, { secretVersion: 2, previousVersion: null }),
      both.length, both.includes(webhookSigningSecret(OTHER_KEY, tenantId, endpointId, 1)), multi.split(" ").length])
      .toEqual([[webhookSigningSecret(KEY, tenantId, endpointId, 2)], 4, true, 4]);
    for (const sec of both)
      expect(verifyResendWebhook({ secrets: { current: sec }, headers: { id: "evt_2", timestamp: "1000", signature: multi },
        body: Buffer.from("{}"), now: new Date(1_000_000) }).ok).toBe(true);
  });

  it("round-trips automation tokens under current/previous key and refuses swapped or malformed (W-9)", () => {
    const token = signAutomationToken(KEY, { tenantId, tokenId });
    expect([token, verifyAutomationToken({ current: KEY }, token), verifyAutomationToken({ current: OTHER_KEY }, token),
      verifyAutomationToken({ current: OTHER_KEY, previous: KEY }, token)])
      .toEqual([expect.stringMatching(/^zsap1_[A-Za-z0-9_-]{86}$/), { tenantId, tokenId }, null, { tenantId, tokenId }]);
    const swapped = Buffer.concat([
      Buffer.from(randomUUID().replaceAll("-", ""), "hex"), Buffer.from(token.slice(6), "base64url").subarray(16),
    ]);
    for (const bad of [`zsap1_${swapped.toString("base64url")}`, "", "zsap1_", token.slice(0, -1), `${token}A`,
      token.replace("zsap1_", "zsap2_"), token.toUpperCase()]) expect(verifyAutomationToken({ current: KEY }, bad)).toBeNull();
  });
});
