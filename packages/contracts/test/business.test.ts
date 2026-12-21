import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as C from "../src/index.js";
import { bad, badAll, chk, cmd, ID, ID2, ok, paths } from "./helpers.js";

// BP-2, BP-4, BP-5, BP-6, BP-13, BP-14, BP-16..BP-21
const req = (changes: unknown) => ({ expectedRevision: 1, changes });
const sql = (n: string) => readFileSync(new URL(`../../../supabase/migrations/${n}`, import.meta.url), "utf8");
const base = { displayName: "Halden & Rowe", legalName: null, phoneE164: null, timeZone: null, currency: "USD",
  postalAddress: null, revision: 1, updatedAt: "2026-10-23T08:00:00.000Z" };
const addr = { line1: "1 High St", city: "London", country: "GB" };
const HOURS: C.BusinessHours = { mon: { open: "09:00", close: "17:00" }, tue: { open: "09:00", close: "17:00" }, wed: null,
  thu: { open: "09:00", close: "24:00" }, fri: { open: "09:00", close: "17:00" }, sat: null, sun: null };

describe("business profile and company facts (BP-2..BP-21)", () => {
  it("syncs currencies, countries, and business permission with migrations", () => {
    expect([C.CURRENCIES.map((c) => c.code), [...C.CURRENCY_CODES], new Set(C.CURRENCY_CODES).size])
      .toEqual([C.CURRENCY_CODES, [...C.CURRENCY_CODES].sort(), C.CURRENCY_CODES.length]);
    expect(C.CURRENCIES.every((c) => /^[A-Z]{3}$/.test(c.code) && c.name.length > 0)).toBe(true);
    expect([C.currencyLabel("EUR"), C.currencyLabel("XXZ")]).toEqual(["EUR · Euro", "XXZ"]);
    for (const c of ["USD", "EUR", "GBP", "JPY", "XOF"]) expect(C.isCurrencyCode(c)).toBe(true);
    badAll(C.currencyCodeSchema, ["XXZ", "XAU", "XTS", "XXX", "usd", "US", ""]);
    const deals = [...sql("20261022520000_deal_currency_iso.sql").matchAll(/'([A-Z]{3})'/g)].map((m) => m[1]);
    expect(C.CURRENCY_CODES.every((c) => deals.includes(c))).toBe(true);
    const bp = sql("20261023100000_business_profiles.sql"), cs = bp.indexOf("business_profiles_currency");
    expect([...bp.slice(cs, bp.indexOf(";", cs)).matchAll(/'([A-Z]{3})'/g)].map((m) => m[1])).toEqual([...C.ACTIVE_CURRENCY_CODES]);
    const co = bp.indexOf("postal_address->>'country' IN (");
    expect([...bp.slice(co, bp.indexOf("), false)", co)).matchAll(/'([A-Z]{2})'/g)].map((m) => m[1])).toEqual([...C.COUNTRY_CODES]);
    expect(C.WITHDRAWN_CURRENCY_CODES.every((c) => C.CURRENCY_CODES.includes(c))).toBe(true);
    for (const c of ["CUC", "HRK", "SLL", "ZWL"]) {
      ok(C.currencyCodeSchema, c);
      expect(C.isActiveCurrencyCode(c)).toBe(false);
      bad(C.updateBusinessProfileRequestSchema, req({ currency: c }));
    }
    expect(C.ACTIVE_CURRENCY_CODES).toHaveLength(C.CURRENCY_CODES.length - C.WITHDRAWN_CURRENCY_CODES.length);
    ok(C.updateBusinessProfileRequestSchema, req({ currency: "EUR" }));
    expect([C.COUNTRY_CODES.length, new Set(C.COUNTRY_CODES).size]).toEqual([249, 249]);
    for (const c of ["US", "GB", "DE", "AX"]) expect(C.COUNTRY_CODES).toContain(c);
    expect([C.permissionSchema.options.includes("business"), C.roleCan("owner", "business"), C.roleCan("staff", "business")])
      .toEqual([true, true, false]);
  });
  it("validates update request, command target, records, hours, tone, policies, and prompt form", () => {
    const parsed = C.updateBusinessProfileRequestSchema.parse(req({
      displayName: "  Halden & Rowe  ", legalName: null, phoneE164: "+14155550123", timeZone: "Europe/London",
      currency: "EUR", postalAddress: addr, description: "  Fine jewelry.  ", services: [" Repairs ", "Resizing"],
    }));
    expect(parsed.changes).toMatchObject({ displayName: "Halden & Rowe", description: "Fine jewelry.", services: ["Repairs", "Resizing"] });
    chk(C.updateBusinessProfileRequestSchema, [
      { timeZone: null, postalAddress: null, phoneE164: null }, { description: null }, { services: [] },
      { phoneE164: "+12345678" }, { phoneE164: "+123456789012345" }, { displayName: "😀".repeat(120) },
      { legalName: "😀".repeat(200) }, { description: "d".repeat(2000) }, { description: "😀".repeat(2000) },
      { services: ["s".repeat(80)] }, { services: Array.from({ length: 20 }, (_, i) => `S${i}`) },
      { postalAddress: { ...addr, line2: "Floor 2", region: "Greater London", postalCode: "N1 9GU" } },
    ].map(req), [
      req({ revision: 3 }), { expectedRevision: 1, changes: { currency: "EUR" }, extra: 1 }, { changes: { currency: "EUR" } },
      ...[{ description: "" }, { description: "   " }, { description: "d".repeat(2001) }, { description: "😀".repeat(2001) },
        { description: "a\u0000b" }, { services: null }, { services: [""] }, { services: ["  "] }, { services: ["Line one\nline two"] },
        { services: ["s".repeat(81)] }, { services: ["Repairs", "repairs"] },
        { services: Array.from({ length: 21 }, (_, i) => `S${i}`) }, { services: "Repairs" }].map(req),
    ]);
    for (const [changes, want] of [
      [{}, ["changes"]], [{ timeZone: "Mars/Base" }, ["changes.timeZone"]], [{ currency: "XXZ" }, ["changes.currency"]],
      [{ timeZone: "Mars/Base", currency: "XXZ" }, ["changes.currency", "changes.timeZone"]],
      [{ displayName: null }, ["changes.displayName"]], [{ currency: null }, ["changes.currency"]],
      [{ displayName: "   " }, ["changes.displayName"]], [{ displayName: "x".repeat(121) }, ["changes.displayName"]],
      [{ displayName: "😀".repeat(121) }, ["changes.displayName"]], [{ legalName: "😀".repeat(201) }, ["changes.legalName"]],
      [{ legalName: "y".repeat(201) }, ["changes.legalName"]], [{ legalName: "a\u0000b" }, ["changes.legalName"]],
      [{ legalName: "a\uD800b" }, ["changes.legalName"]], [{ description: "" }, ["changes.description"]],
      [{ services: ["a", "A"] }, ["changes.services"]],
      ...["4155550123", "+1415555", "+1234567890123456", "+1 415 555 0123", "+1415555012x"]
        .map((phoneE164): [unknown, string[]] => [{ phoneE164 }, ["changes.phoneE164"]]),
      [{ postalAddress: { ...addr, country: "UK" } }, ["changes.postalAddress.country"]],
      [{ postalAddress: { ...addr, country: "gb" } }, ["changes.postalAddress.country"]],
      [{ postalAddress: { line1: "1 High St", country: "GB" } }, ["changes.postalAddress.city"]],
      [{ postalAddress: { ...addr, line1: "" } }, ["changes.postalAddress.line1"]],
      [{ postalAddress: { ...addr, line2: null } }, ["changes.postalAddress.line2"]],
      [{ postalAddress: { ...addr, extra: "x" } }, ["changes.postalAddress"]],
    ] as const) expect([...paths(C.updateBusinessProfileRequestSchema, req(changes))].sort(), JSON.stringify(changes)).toEqual(want);
    chk(C.updateBusinessProfileCommandSchema, [cmd("business.profile.update", "business_profile", req({ currency: "EUR" }))],
      [cmd("business.profile.update", "business_profile", req({ currency: "EUR" }), ID2)]);
    const p = { ...base, description: null, services: [], hours: null, tone: null, policies: [], factMarks: {} };
    expect(C.businessProfileSchema.parse(p)).toEqual(p);
    badAll(C.businessProfileSchema, [{ ...p, description: undefined }, { ...p, services: undefined }, { ...p, tenantId: ID }]);
    expect(C.businessProfileReadSchema.parse(base)).not.toHaveProperty("description");
    expect(C.businessProfileReadSchema.parse({ ...base, description: "Hi.", services: ["Repairs"] }))
      .toMatchObject({ description: "Hi.", services: ["Repairs"] });
    const newer = C.businessProfileReadSchema.parse({
      ...base, postalAddress: { ...addr, deliveryInstructions: "Ring twice" }, logoUrl: "https://example.com/logo.png",
    });
    expect([newer.postalAddress, "logoUrl" in newer]).toEqual([addr, false]);
    expect(C.businessHoursSchema.parse(HOURS)).toEqual(HOURS);
    expect([paths(C.businessHoursSchema, { ...HOURS, mon: { open: "17:00", close: "09:00" } }),
      paths(C.businessHoursSchema, { ...HOURS, mon: { open: "09:00", close: "09:00" } })]).toEqual([["mon.close"], ["mon.close"]]);
    const { sun: _, ...six } = HOURS, closed = { mon: null, tue: null, wed: null, thu: null, fri: null, sat: null, sun: null };
    badAll(C.businessHoursSchema, [six, { ...HOURS, hol: null }, closed,
      ...["9:00", "24:00", "09:60", "0900"].map((open) => ({ ...HOURS, mon: { open, close: "23:00" } }))]);
    expect(C.businessProfileChangesSchema.parse({ tone: "  Warm.  ", policies: [{ title: " Refunds ", text: " Ten days. " }] }))
      .toEqual({ tone: "Warm.", policies: [{ title: "Refunds", text: "Ten days." }] });
    expect([C.businessProfileChangesSchema.parse({ tone: null }), paths(C.businessProfileChangesSchema, { tone: "  " }),
      paths(C.businessProfileChangesSchema, { policies: [{ title: "Refunds", text: "A" }, { title: "REFUNDS", text: "B" }] })])
      .toEqual([{ tone: null }, ["tone"], ["policies"]]);
    chk(C.businessProfileChangesSchema, [{ tone: "x".repeat(500) }], [
      { tone: "x".repeat(501) }, { policies: Array.from({ length: 11 }, (_, i) => ({ title: `P${i}`, text: "T" })) },
      { policies: [{ title: "A\nB", text: "T" }] }, { policies: [{ title: "x".repeat(61), text: "T" }] },
      { policies: [{ title: "A", text: "x".repeat(1001) }] }, { policies: [{ title: "A", text: "T", setBy: ID }] },
    ]);
    const older = C.businessProfileReadSchema.parse(base);
    expect([older.hours, older.policies]).toEqual([undefined, undefined]);
    const mark = { setBy: ID, setAt: "2026-11-22T09:00:00.000Z" }, nk = { status: "not_known" } as const, N = C.NOT_KNOWN;
    const p0 = C.companyFactsForPrompt({
      name: { status: "known", value: "Halden", setBy: null, setAt: null },
      description: nk, services: nk, timeZone: nk, hours: nk, tone: nk, policies: nk,
    });
    expect([p0, C.companyFactsPromptSchema.parse(p0)]).toEqual([
      { name: "Halden", description: N, services: N, timeZone: N, hours: N, tone: N, policies: N }, p0,
    ]);
    const p1 = C.companyFactsForPrompt({
      name: { status: "known", value: "Halden", ...mark }, description: { status: "known", value: "Jewelry.", ...mark },
      services: { status: "known", value: ["Repairs"], ...mark }, timeZone: { status: "known", value: "Europe/London", ...mark },
      hours: { status: "known", value: HOURS, ...mark }, tone: { status: "known", value: "Warm.", ...mark },
      policies: { status: "known", value: [{ title: "Refunds", text: "Ten days.", ...mark, revision: 2 }] },
    });
    expect([p1.hours, p1.policies, JSON.stringify(p1).includes(mark.setBy), C.companyFactsPromptSchema.parse(p1)]).toEqual([
      { mon: "09:00-17:00", tue: "09:00-17:00", wed: "closed", thu: "09:00-24:00", fri: "09:00-17:00", sat: "closed", sun: "closed" },
      [{ title: "Refunds", text: "Ten days." }], false, p1,
    ]);
  });
});
