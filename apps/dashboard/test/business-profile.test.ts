// business-profile.md BP-2..BP-20: Settings form conversion, validation, diffing, and provenance.
import { describe, expect, it } from "vitest";
import type { BusinessProfile } from "@zs/contracts";
import {
  countryChoices, draftForm, factProvenance, fieldFromIssuePath, newerProfile, normalizedForm, readBusinessForm, toBusinessForm,
} from "../src/lib/business-profile";

const CLOSED = { mon: null, tue: null, wed: null, thu: null, fri: null, sat: null, sun: null };
const ADDR = { line1: "12 Mill Lane", city: "Leeds", country: "GB" } as const;
const MARK = { setBy: "a1b2c3d4-1a3f-4b5c-9d7e-000000000001", setAt: "2026-11-22T10:00:00.000Z", revision: 2 };
const prof = (change: Partial<BusinessProfile> = {}): BusinessProfile => ({
  displayName: "Halden & Rowe", legalName: null, phoneE164: null, timeZone: null, currency: "USD", postalAddress: null,
  description: null, services: [], hours: null, tone: null, policies: [], factMarks: {}, revision: 1,
  updatedAt: "2026-10-23T10:00:00.000Z", ...change,
});
const rp = (patch: Partial<ReturnType<typeof toBusinessForm>>, saved = prof()) =>
  readBusinessForm(saved, { ...toBusinessForm(saved), ...patch });
const em = (n: number) => "😀".repeat(n);

describe("business form conversion and validation", () => {
  it("maps defaults/address, diffs, trims, clears, formats E.164, and validates names/phones", () => {
    expect(toBusinessForm(prof())).toEqual({
      displayName: "Halden & Rowe", legalName: "", phone: "", timeZone: "", currency: "USD", line1: "", line2: "", city: "", region: "",
      postalCode: "", country: "", description: "", services: "", tone: "", policies: [],
      hours: Object.fromEntries(Object.keys(CLOSED).map((d) => [d, { isOpen: false, open: "", close: "" }])),
    });
    expect(toBusinessForm(prof({ postalAddress: { ...ADDR, line2: "Unit 4", postalCode: "LS1 4AB" } })))
      .toMatchObject({ line1: "12 Mill Lane", line2: "Unit 4", city: "Leeds", region: "", postalCode: "LS1 4AB", country: "GB" });
    const full = prof({ legalName: "Halden & Rowe Ltd", phoneE164: "+442079460000", timeZone: "Europe/London", postalAddress: ADDR });
    expect([readBusinessForm(full, toBusinessForm(full)),
      rp({ legalName: " Halden & Rowe Ltd ", timeZone: "Europe/London", currency: "EUR" }),
      rp({ legalName: " ", phone: "", timeZone: "", line1: "", city: "", country: "" }, full),
      rp({ phone: "+44 (20) 7946-0000" }), rp({ phone: "  " }, prof({ phoneE164: "+442079460000" })),
      rp({ line1: "12 Mill Lane ", city: "Leeds", country: "GB", postalCode: "LS1 4AB" }),
      rp({ region: " West Yorkshire " }, prof({ postalAddress: { ...ADDR, region: "West Yorkshire" } }))]).toEqual([
      { ok: true, changes: {} }, { ok: true, changes: { legalName: "Halden & Rowe Ltd", timeZone: "Europe/London", currency: "EUR" } },
      { ok: true, changes: { legalName: null, phoneE164: null, timeZone: null, postalAddress: null } },
      { ok: true, changes: { phoneE164: "+442079460000" } }, { ok: true, changes: { phoneE164: null } },
      { ok: true, changes: { postalAddress: { line1: "12 Mill Lane", city: "Leeds", postalCode: "LS1 4AB", country: "GB" } } },
      { ok: true, changes: {} },
    ]);
    const partial = rp({ postalCode: "LS1 4AB" });
    expect(!partial.ok && Object.keys(partial.errors).sort()).toEqual(["city", "country", "line1"]);
    const withPhone = prof({ phoneE164: "+442079460000" });
    for (const phone of ["---", "( )", " . "]) expect(rp({ phone }, withPhone).ok, phone).toBe(false);
    expect(rp({ phone: "020 7946 0000" })).toMatchObject({ ok: false, errors: { phone: expect.stringContaining("country code") } });
    expect([rp({ displayName: em(120) }).ok, rp({ legalName: em(200) }).ok, rp({ legalName: em(201) }).ok]).toEqual([true, true, false]);
    for (const displayName of [em(121), "  ", "x".repeat(121)]) {
      expect(rp({ displayName })).toMatchObject({ ok: false, errors: { displayName: expect.any(String) } });
    }
  });

  it("handles description and services (BP-13, BP-14)", () => {
    const saved = prof({ description: "Jewellers since 1952.", services: ["Repairs", "Bridal consultation"] });
    expect(toBusinessForm(saved)).toMatchObject({ description: "Jewellers since 1952.", services: "Repairs\nBridal consultation" });
    expect([readBusinessForm(saved, toBusinessForm(saved)), rp({ description: "  Jewellers.  " }), rp({ description: "  " }, saved),
      rp({ services: " Repairs \n\r\n Bridal consultation\n" }), rp({ services: "" }, saved)]).toEqual([
      { ok: true, changes: {} }, { ok: true, changes: { description: "Jewellers." } }, { ok: true, changes: { description: null } },
      { ok: true, changes: { services: ["Repairs", "Bridal consultation"] } }, { ok: true, changes: { services: [] } },
    ]);
    expect(rp({ description: "x".repeat(2001) })).toMatchObject({ ok: false, errors: { description: expect.any(String) } });
    expect(rp({ services: Array.from({ length: 20 }, (_, i) => `Service ${i}`).join("\n") }).ok).toBe(true);
    for (const services of ["Repairs\nrepairs", Array.from({ length: 21 }, (_, i) => `Service ${i}`).join("\n"), "x".repeat(81)]) {
      expect(rp({ services })).toMatchObject({ ok: false, errors: { services: expect.any(String) } });
    }
  });
});

describe("paths, choices, cache merge, and company facts (BP-16..BP-20)", () => {
  it.each([
    ["changes.description", "description"], ["changes.services.0", "services"], ["changes.timeZone", "timeZone"],
    ["changes.currency", "currency"], ["changes.phoneE164", "phone"], ["changes.postalAddress.city", "city"],
    ["changes.postalAddress", "line1"], ["expectedRevision", null], ["changes.hours.mon.close", "hours"],
    ["changes.tone", "tone"], ["changes.policies.0.title", "policies"],
  ] as const)("fieldFromIssuePath(%s) -> %s", (p, f) => expect(fieldFromIssuePath(p)).toBe(f));

  it("sorts countries, merges newerProfile, rebases draftForm, and validates facts/provenance", () => {
    const ch = countryChoices();
    expect(ch.find((c) => c.code === "GB")?.name).toMatch(/United Kingdom/);
    expect(ch.every((c, i) => i === 0 || ch[i - 1]!.name.localeCompare(c.name) <= 0)).toBe(true);
    const cached = prof({ revision: 2, displayName: "Saved" }), next = prof({ revision: 3 });
    const withFacts = prof({ revision: 3, tone: "Warm." }), older = { ...prof({ revision: 3 }), factsUnavailable: true as const };
    expect([newerProfile(cached, prof({ revision: 1 })), newerProfile(cached, next), newerProfile(prof({ revision: 3 }), next),
      newerProfile(undefined, next), newerProfile(withFacts, older), newerProfile(older, withFacts)])
      .toEqual([cached, next, next, next, withFacts, withFacts]);

    const locked = toBusinessForm({ ...prof({ revision: 3 }), factsUnavailable: true } as BusinessProfile);
    const draft = { form: { ...locked, legalName: "New Ltd" }, factsLocked: true };
    const pol = [{ title: "Refunds", text: "Ten days.", setBy: "m", setAt: "2026-11-22T10:00:00.000Z", revision: 3 }];
    const lp = prof({ revision: 3, tone: "Warm.", policies: pol }), loaded = toBusinessForm(lp);
    const rebased = draftForm(draft, loaded, false);
    expect(rebased).toMatchObject({ legalName: "New Ltd", tone: "Warm.", hours: loaded.hours, policies: loaded.policies });
    expect([readBusinessForm(lp, rebased), draftForm(draft, loaded, true),
      draftForm({ form: draft.form, factsLocked: false }, loaded, false), draftForm(null, loaded, false)])
      .toEqual([{ ok: true, changes: { legalName: "New Ltd" } }, draft.form, draft.form, loaded]);

    const f = toBusinessForm(prof());
    f.hours.mon = { isOpen: true, open: "09:00", close: "17:30" }; f.hours.sat = { isOpen: true, open: "18:00", close: "00:00" };
    expect(readBusinessForm(prof(), f)).toEqual({
      ok: true, changes: { hours: { ...CLOSED, mon: { open: "09:00", close: "17:30" }, sat: { open: "18:00", close: "24:00" } } },
    });
    const sh = prof({ hours: { ...CLOSED, sat: { open: "18:00", close: "24:00" } } }), shown = toBusinessForm(sh);
    expect([shown.hours.sat, readBusinessForm(sh, shown)]).toEqual([{ isOpen: true, open: "18:00", close: "00:00" },
      { ok: true, changes: {} }]);
    shown.hours.sat = { ...shown.hours.sat, isOpen: false };
    expect(readBusinessForm(sh, shown)).toEqual({ ok: true, changes: { hours: null } });
    for (const [open, close] of [["10:00", ""], ["17:00", "09:00"]] as const) {
      const hf = toBusinessForm(prof()); hf.hours.tue = { isOpen: true, open, close };
      expect(readBusinessForm(prof(), hf)).toMatchObject({ ok: false, errors: { hours: expect.any(String) } });
    }
    const ro = prof({ hours: { ...CLOSED, mon: { open: "09:00", close: "17:00" } } });
    expect(readBusinessForm({ ...ro, hours: { ...ro.hours!, mon: { close: "17:00", open: "09:00" } } }, toBusinessForm(ro)))
      .toEqual({ ok: true, changes: {} });

    const sp = prof({ policies: [{ title: "Refunds", text: "Within 14 days.", ...MARK }] });
    expect([rp({ tone: "  Warm.  " }), rp({ tone: "" }, prof({ tone: "Warm." })),
      rp({ policies: [{ title: " Refunds ", text: " Within 14 days. " }, { title: "", text: " " }] }),
      readBusinessForm(sp, toBusinessForm(sp)), rp({ policies: [] }, sp)]).toEqual([
      { ok: true, changes: { tone: "Warm." } }, { ok: true, changes: { tone: null } },
      { ok: true, changes: { policies: [{ title: "Refunds", text: "Within 14 days." }] } },
      { ok: true, changes: {} }, { ok: true, changes: { policies: [] } },
    ]);
    expect(rp({ tone: "x".repeat(501) })).toMatchObject({ ok: false, errors: { tone: expect.any(String) } });
    for (const policies of [[{ title: "Refunds", text: "" }], [{ title: "Refunds", text: "a" }, { title: "refunds", text: "b" }],
      [{ title: "Re\nfunds", text: "a" }], Array.from({ length: 11 }, (_, i) => ({ title: `P${i}`, text: "a" }))]) {
      expect(rp({ policies })).toMatchObject({ ok: false, errors: { policies: expect.any(String) } });
    }
    const later = { ...MARK, setAt: "2026-11-23T10:00:00.000Z", revision: 3 };
    const listed = prof({ policies: [{ title: "Refunds", text: "Within 14 days.", ...MARK }], factMarks: { policies: later } });
    expect([factProvenance(prof(), "hours"), factProvenance(prof(), "policies"), factProvenance(prof({ tone: "Warm." }), "tone"),
      factProvenance(prof({ tone: "Warm.", factMarks: { tone: MARK } }), "tone"),
      factProvenance(prof({ tone: null, factMarks: { tone: MARK } }), "tone"),
      factProvenance(listed, "policies"), factProvenance({ ...listed, factMarks: {} }, "policies")]).toEqual([
      { known: false }, { known: false }, { known: true, mark: null }, { known: true, mark: { setBy: MARK.setBy, setAt: MARK.setAt } },
      { known: false }, { known: true, mark: { setBy: later.setBy, setAt: later.setAt } },
      { known: true, mark: { setBy: MARK.setBy, setAt: MARK.setAt } },
    ]);
    const base = toBusinessForm(prof());
    expect(normalizedForm({ ...base, hours: { ...base.hours, mon: { isOpen: false, open: "09:00", close: "17:00" } },
      policies: [{ title: " ", text: "" }] })).toEqual(normalizedForm(base));
    expect(normalizedForm({ ...base, policies: [{ title: "Refunds", text: "" }] })).not.toEqual(normalizedForm(base));
    const unavail = { ...prof(), factsUnavailable: true as const };
    const uf = { ...toBusinessForm(unavail), legalName: "Halden Ltd", tone: "", policies: [], hours: toBusinessForm(prof()).hours };
    uf.hours.mon = { isOpen: true, open: "", close: "" };
    expect(readBusinessForm(unavail, uf)).toEqual({ ok: true, changes: { legalName: "Halden Ltd" } });
  });
});
