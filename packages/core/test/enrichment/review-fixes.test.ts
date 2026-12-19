// Sol review fixes (E-1, E-7, E-12, E-13): locations, Aland, LinkedIn paths, Treg redirects/redaction/bodies.
import { describe, expect, it, vi } from "vitest";
import {
  createTregEnrichment, domainInRefusedRegion, refusedCountryInLocation, regionVerdict, type EnrichmentCall,
} from "../../src/index.js";
import { minimizeField } from "../../src/enrichment/minimize.js";

const TOKEN = "treg_secret_token_value_0123456789";
const clock = { now: () => new Date("2026-10-23T09:00:00.000Z") };
const call: EnrichmentCall = {
  op: "company.enrich", domain: "acme.example", idempotencyKey: "enrichment:req-1",
  priceCents: 5, tenantId: "11111111-2222-4333-8444-555555555555",
};

describe("free-text locations, Aland, LinkedIn and Treg (E-1, E-7, E-12, E-13)", () => {
  it("parses punctuated locations, refuses Aland, and drops normalized non-/company/ LinkedIn URLs", () => {
    for (const [loc, code] of [
      ["Paris (France)", "FR"], ["Paris / France", "FR"], ["Paris - France", "FR"],
      ["Mariehamn, Åland Islands", "AX"], ["Austin, Texas, United States", null],
    ] as const) expect(refusedCountryInLocation(loc), loc).toBe(code);
    expect(domainInRefusedRegion("firma.ax")).toBe(true);
    expect(regionVerdict({ phone: null, country: "AX", companyDomain: null, emailDomain: null, attested: false })).toBe("blocked");
    expect(minimizeField("linkedin_url", "https://www.linkedin.com/company/acme", clock.now())).not.toBeNull();
    expect(minimizeField("linkedin_url", "https://www.linkedin.com/company/../in/person", clock.now())).toBeNull();
  });

  it("refuses redirects/non-HTTPS, redacts token, and treats unreadable 200 as uncertain", async () => {
    const seen: RequestInit[] = [];
    const stub = (res: () => Response) => vi.fn(async (_u: string | URL | Request, init?: RequestInit) => {
      seen.push(init ?? {});
      return res();
    }) as unknown as typeof fetch;
    const body = JSON.stringify({ error: `bad token ${TOKEN}` });
    const f1 = stub(() => new Response(body, { status: 400, headers: { "content-type": "application/json" } }));
    const out = await createTregEnrichment({ token: TOKEN, fetch: f1, clock }).run(call);
    expect([seen[0]!.redirect, out.status, JSON.stringify(out).includes(TOKEN)]).toEqual(["error", "rejected", false]);
    expect(() => createTregEnrichment({ token: TOKEN, baseUrl: "http://api.treg.example", fetch: f1, clock })).toThrow(/HTTPS/);
    const f2 = stub(() => new Response("{not json", { status: 200 }));
    expect(await createTregEnrichment({ token: TOKEN, fetch: f2, clock }).run(call))
      .toMatchObject({ status: "uncertain", code: "unreadable_response" });
  });
});
