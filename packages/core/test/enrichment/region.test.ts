import { describe, expect, it } from "vitest";
import {
  domainInRefusedRegion, ENRICHMENT_REFUSED_REGION, phoneInRefusedRegion, refusedCountryInLocation, regionVerdict,
} from "../../src/index.js";
import { minimizeField } from "../../src/enrichment/minimize.js";

type Signals = Parameters<typeof regionVerdict>[0];
const none: Signals = { phone: null, country: null, companyDomain: null, emailDomain: null, attested: false };
const EU27 = [
  "AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "DE", "GR", "HU", "IE",
  "IT", "LV", "LT", "LU", "MT", "NL", "PL", "PT", "RO", "SK", "SI", "ES", "SE",
];

describe("refused region list, signal order, locations and LinkedIn paths (E-7, E-13)", () => {
  it("covers EU27, EEA, UK/dependencies, Aland, prefixes, ccTLDs, and LinkedIn /company/ normalization", () => {
    const codes = new Set(ENRICHMENT_REFUSED_REGION.map((c) => c.code));
    for (const c of [...EU27, "IS", "LI", "NO", "GB", "GG", "JE", "IM", "GI"]) expect(codes.has(c), c).toBe(true);
    expect(ENRICHMENT_REFUSED_REGION.filter((c) => EU27.includes(c.code))).toHaveLength(27);
    for (const c of ENRICHMENT_REFUSED_REGION) {
      for (const p of c.prefixes) expect(phoneInRefusedRegion(`${p}1234567`), `${c.code} ${p}`).toBe(true);
      for (const t of c.tlds) expect(domainInRefusedRegion(`firma.${t}`), `${c.code} .${t}`).toBe(true);
    }
    expect(["firma.eu", "FIRMA.DE", "firma.ax"].map(domainInRefusedRegion)).toEqual([true, true, true]);
    for (const p of ["+14155550123", "+12125550123", "+61412345678", "+81312345678", "+5215512345678", "+919812345678", null])
      expect(phoneInRefusedRegion(p), String(p)).toBe(false);
    for (const d of ["acme.com", "acme.example", "acme.io", "de.acme.com", "acme.co.jp", "acme.com.au", "localhost", null])
      expect(domainInRefusedRegion(d), String(d)).toBe(false);
    const now = new Date("2026-10-23T09:00:00.000Z");
    expect(minimizeField("linkedin_url", "https://www.linkedin.com/company/acme", now)).not.toBeNull();
    expect(minimizeField("linkedin_url", "https://www.linkedin.com/company/../in/person", now)).toBeNull();
  });

  it.each<[Partial<Signals>, "blocked" | "outside" | "unknown"]>([
    [{ phone: "+447700900123", attested: true }, "blocked"], [{ country: "FR", attested: true }, "blocked"],
    [{ country: "AX" }, "blocked"], [{ companyDomain: "firma.de", attested: true, phone: "+14155550123" }, "blocked"],
    [{ emailDomain: "firma.nl", phone: "+14155550123" }, "blocked"],
    [{ phone: "+14155550123", companyDomain: "acme.com" }, "outside"], [{ country: "US" }, "outside"],
    [{ attested: true }, "outside"], [{ companyDomain: "acme.com", emailDomain: "acme.com" }, "unknown"],
  ])("regionVerdict(%j) -> %s", (patch, expected) => { expect(regionVerdict({ ...none, ...patch })).toBe(expected); });

  it.each<[string, string | null]>([
    ["Paris, France", "FR"], ["Paris (France)", "FR"], ["Paris / France", "FR"], ["Paris - France", "FR"],
    ["Mariehamn, Åland Islands", "AX"], ["Munich, Deutschland", "DE"], ["London, England, United Kingdom", "GB"],
    ["Lyon, FR", "FR"], ["  AMSTERDAM ; The Netherlands ", "NL"],
    ["Austin, Texas, United States", null], ["Toronto, Canada", null], ["", null],
  ])("refusedCountryInLocation(%j) -> %j", (loc, expected) => { expect(refusedCountryInLocation(loc)).toBe(expected); });
});
