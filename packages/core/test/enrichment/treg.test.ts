// enrichment.md E-1, E-2, E-11..E-13, E-18, E-20: Treg adapter against stubbed fetch.
import { describe, expect, it, vi } from "vitest";
import { ENRICHMENT_TOOLS, createTregEnrichment, isAllowedTool, type EnrichmentCall } from "../../src/index.js";

const TOKEN = "treg_secret_token_value_0123456789", TENANT = "11111111-2222-4333-8444-555555555555";
const clock = { now: () => new Date("2026-10-23T09:00:00.000Z") };
const call: EnrichmentCall = {
  op: "company.enrich", domain: "acme.example", idempotencyKey: "enrichment:req-1", priceCents: 5, tenantId: TENANT,
};
const stub = (respond: (seen: { url: string; init: RequestInit }) => Response | Promise<Response>) => {
  const seen: Array<{ url: string; init: RequestInit }> = [];
  const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const e = { url: String(url), init: init ?? {} }; seen.push(e); return respond(e);
  });
  return { seen, fetcher: fetcher as unknown as typeof fetch };
};
const json = (body: unknown, init: ResponseInit & { headers?: Record<string, string> } = {}) =>
  new Response(JSON.stringify(body), { status: 200, ...init, headers: { "content-type": "application/json", ...init.headers } });
const adapter = (fetcher: typeof fetch) => createTregEnrichment({ token: TOKEN, fetch: fetcher, clock });
const run = (response: () => Response) => adapter(stub(response).fetcher).run(call);
const HIT = {
  output: {
    name: "Acme Inc", domain: "acme.example", industry: "Software", employees: 120, founded: 2011,
    location: "Austin, Texas, United States", linkedin_url: "https://www.linkedin.com/company/acme",
    raw: { ssn: "000-00-0000" }, ceo_email: "ceo@acme.example", phone: "+15125550100",
  },
};

describe("Treg adapter (E-1..E-20)", () => {
  it("sends POST headers/body, filters answers, formats prices, enforces allowlist & HTTPS", async () => {
    const s1 = stub(() => json(HIT, { headers: { "x-treg-call-id": "call-9", "x-treg-cost-micro": "40000", "x-treg-provider": "pdl" } }));
    const out = await adapter(s1.fetcher).run(call), { url, init } = s1.seen[0]!;
    expect([s1.seen.length, url, init.method, init.redirect, JSON.parse(String(init.body))])
      .toEqual([1, "https://api.treg.to/v1/call", "POST", "error", { tool: "treg.companies.enrich", input: { domain: "acme.example" } }]);
    expect(init.headers).toMatchObject({
      "X-Treg-Token": TOKEN, "Idempotency-Key": "enrichment:req-1", "X-Treg-Route-Max-Cost": "0.05",
      "X-Treg-Meta": `tenant=${TENANT}, feature=company.enrich`,
    });
    expect(out).toEqual({
      status: "hit", callId: "call-9", provider: "pdl", costMicro: 40000,
      fields: { name: "Acme Inc", domain: "acme.example", industry: "Software", employees: "120", founded: "2011",
        location: "Austin, Texas, United States", linkedin_url: "https://www.linkedin.com/company/acme" },
    });
    expect(JSON.stringify(out)).not.toMatch(/ssn|ceo@|\+1512/);

    expect([
      await run(() => json({ output: {
        name: "x".repeat(201), industry: "Software", employees: -4, founded: 1999, linkedin_url: "http://evil.example/company/x",
      } }, { headers: { "x-treg-call-id": "c" } })),
      await run(() => json({ output: null }, { headers: { "x-treg-call-id": "c-miss", "x-treg-cost-micro": "0" } })),
      await run(() => json(HIT)),
    ]).toEqual([
      { status: "hit", callId: "c", provider: "treg", costMicro: 0, fields: { industry: "Software", founded: "1999" } },
      { status: "miss", callId: "c-miss", provider: "treg", costMicro: 0 }, { status: "uncertain", code: "no_call_id" },
    ]);

    for (const [cents, header] of [
      [1, "0.01"], [5, "0.05"], [10, "0.10"], [99, "0.99"], [100, "1.00"], [105, "1.05"], [1234, "12.34"],
    ] as const) {
      const s = stub(() => json({ output: {} }));
      await adapter(s.fetcher).run({ ...call, priceCents: cents });
      expect((s.seen[0]!.init.headers as Record<string, string>)["X-Treg-Route-Max-Cost"]).toBe(header);
    }
    const sBad = stub(() => json({}));
    for (const bad of [0, -1, 1.5, Number.NaN])
      await expect(adapter(sBad.fetcher).run({ ...call, priceCents: bad })).rejects.toMatchObject({ code: "ValidationFailed" });
    expect([ENRICHMENT_TOOLS, Object.isFrozen(ENRICHMENT_TOOLS), isAllowedTool("treg.companies.enrich")])
      .toEqual([{ "company.enrich": "treg.companies.enrich" }, true, true]);
    for (const t of ["treg.people.enrich", "treg.people.search", "treg.email.find", "treg.email.verify",
      "treg.companies.search", "treg.companies.enrich ", ""]) expect(isAllowedTool(t), t).toBe(false);
    await expect(adapter(sBad.fetcher).run({ ...call, op: "people.enrich" as never })).rejects.toMatchObject({ code: "ValidationFailed" });
    expect(sBad.seen).toHaveLength(0);
    expect(() => createTregEnrichment({ token: "", clock })).toThrow();
    expect(() => createTregEnrichment({ token: TOKEN, baseUrl: "http://api.treg.example", fetch: sBad.fetcher, clock })).toThrow(/HTTPS/);
  });

  const errH = { "x-treg-error": "1" };
  it.each<[() => Response, object]>([
    [() => json({}, { status: 409 }), { status: "uncertain", code: "in_flight" }],
    [() => json({}, { status: 410, headers: { "x-treg-call-id": "c-old" } }), { status: "key_expired", callId: "c-old" }],
    [() => json({ error: { code: "insufficient_balance" } }, { status: 402, headers: errH }),
      { status: "failed", kind: "insufficient_balance" }],
    [() => json({ error: { code: "route_max_cost" } }, { status: 400, headers: errH }),
      { status: "failed", kind: "route_max_cost", code: "route_max_cost" }],
    [() => json({}, { status: 403 }), { status: "failed", kind: "refused" }],
    [() => json({ error: "nope" }, { status: 401 }), { status: "failed", kind: "refused" }],
    [() => json({}, { status: 429, headers: { "retry-after": "30" } }), { status: "failed", kind: "rate_limited", retryAfterS: 30 }],
    [() => json({}, { status: 429, headers: { "retry-after": "999999" } }), { retryAfterS: 86_400 }],
    [() => json({}, { status: 503 }), { status: "failed", kind: "provider_error" }],
    [() => json({ error: { code: "bad input <script>" } }, { status: 422, headers: { "x-treg-cost-micro": "0" } }),
      { status: "rejected", code: "bad_input__script_", callId: null, costMicro: 0 }],
    [() => new Response("{not json", { status: 200 }), { status: "uncertain", code: "unreadable_response" }],
  ])("maps HTTP status/error #%#", async (res, expected) => { expect(await run(res)).toMatchObject(expected); });

  it("maps thrown/timeout, redacts token, checks lookup/balance/whoami, and writes nothing to logs", async () => {
    const red = await run(() => json({ error: `bad token ${TOKEN}` }, { status: 400 }));
    const slow = createTregEnrichment({ token: TOKEN, clock, timeoutMs: 20, fetch: ((_u: unknown, init: RequestInit) =>
      new Promise((_r, rej) => { init.signal!.addEventListener("abort", () => rej(init.signal!.reason)); })) as unknown as typeof fetch });
    expect([red.status, JSON.stringify(red).includes(TOKEN),
      await adapter((async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch).run(call),
      await slow.run(call)]).toEqual(["rejected", false, { status: "uncertain", code: "provider_unreachable" },
      { status: "uncertain", code: "provider_timeout" }]);

    const s = stub((e) => e.url.includes("idempotency_key") ? json({ calls: [] }) : e.url.endsWith("balance")
      ? json({ balance_micro: 4_990_000 }) : e.url.endsWith("whoami") ? json({ role: "agent" }) : json({ id: "call-9" }));
    const port = adapter(s.fetcher);
    expect([
      await port.lookup({ callId: "call-9", idempotencyKey: "enrichment:r" }),
      await port.lookup({ callId: null, idempotencyKey: "enrichment:r" }),
      await port.balance(), await port.whoami(),
      await adapter(stub(() => json({}, { status: 404 })).fetcher).lookup({ callId: "x", idempotencyKey: "k" }),
      await adapter(stub(() => json({}, { status: 500 })).fetcher).lookup({ callId: "x", idempotencyKey: "k" }),
    ]).toEqual([{ status: "charged", callId: "call-9" }, { status: "not_found" }, { balanceMicro: 4_990_000 }, { role: "agent" },
      { status: "not_found" }, { status: "unknown", code: "http_500" }]);
    expect(s.seen.map((e) => e.url)).toContain("https://api.treg.to/v1/calls?idempotency_key=enrichment%3Ar");
    expect(s.seen.every((e) => (e.init.headers as Record<string, string>)["X-Treg-Token"] === TOKEN)).toBe(true);
    await expect(adapter(stub(() => json({}, { status: 500 })).fetcher).balance()).rejects.toThrow("balance_http_500");
    await expect(adapter(stub(() => json({ nope: 1 })).fetcher).balance()).rejects.toThrow("balance_unreadable");

    const written: string[] = [];
    const spies = [
      ...(["log", "info", "warn", "error", "debug"] as const).map((m) =>
        vi.spyOn(console, m).mockImplementation((...a: unknown[]) => { written.push(a.map(String).join(" ")); })),
      vi.spyOn(process.stdout, "write").mockImplementation(((c: unknown) => { written.push(String(c)); return true; }) as never),
      vi.spyOn(process.stderr, "write").mockImplementation(((c: unknown) => { written.push(String(c)); return true; }) as never),
    ];
    try {
      for (const res of [
        () => json(HIT, { headers: { "x-treg-call-id": "c" } }), () => json({ error: { code: "boom" } }, { status: 500 }),
        () => json({}, { status: 409 }), () => { throw new TypeError("network down"); },
      ]) {
        const p = adapter(stub(res).fetcher);
        await p.run(call); await p.lookup({ callId: "c", idempotencyKey: "k" });
        await p.balance().catch(() => undefined); await p.whoami().catch(() => undefined);
      }
    } finally { for (const sp of spies) sp.mockRestore(); }
    expect(written).toHaveLength(0);
  });
});
