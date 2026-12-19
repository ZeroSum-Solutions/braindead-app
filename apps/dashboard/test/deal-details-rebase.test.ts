// inbox-home.md H-1, business-profile.md BP-8, industry-templates.md IT-10.
import { describe, expect, it } from "vitest";
import { businessCurrency, initialForm, rebaseForm, type DetailsForm } from "../src/components/customers/deal-details-dialog";
import { dealValueFor } from "../src/components/customers/new-deal-dialog";
import { createDemoAdapter } from "../src/lib/api/demo/adapter";

const base: DetailsForm = { amount: "5200", currency: "USD", leadSource: "referral" };
const saved: DetailsForm = { amount: "5200", currency: "USD", leadSource: "phone" };
const theirs: DetailsForm = { amount: "900", currency: "EUR", leadSource: "phone" };

describe("deal details dialogs", () => {
  it.each([
    [{ ...base, amount: "6100" }, saved, { amount: "6100", currency: "USD", leadSource: "phone" }],
    [{ ...base, leadSource: "ads" }, theirs, { amount: "900", currency: "EUR", leadSource: "ads" }],
    [{ ...base, currency: "GBP" }, { ...theirs, leadSource: "referral" }, { amount: "5200", currency: "GBP", leadSource: "referral" }],
    [base, saved, saved],
  ])("rebaseForm preserves local edits (%#)", (draft, remote, expected) => {
    expect(rebaseForm(base, draft, remote)).toEqual(expected);
  });

  it("picks initialForm currency from profile when unpriced and keeps stored currency when priced (BP-8)", async () => {
    const deals = (await createDemoAdapter().listDeals()).items;
    const empty = deals.find((d) => d.value === null)!;
    const priced = deals.find((d) => d.value !== null)!;
    expect([initialForm(empty, "EUR").currency, initialForm(empty).currency]).toEqual(["EUR", "USD"]);
    expect([initialForm(priced, "EUR").currency, priced.value!.currency]).toEqual([priced.value!.currency, "USD"]);
  });

  it("accepts only active profile currencies and blocks unpriced USD fallback (IT-10)", () => {
    expect([businessCurrency({ currency: "EUR" }), businessCurrency(undefined)]).toEqual(["EUR", null]);
    for (const c of ["HRK", "ZWL", "XYZ", "usd", ""]) expect(businessCurrency({ currency: c }), c).toBeNull();
    const known = (d: { currency: string } | undefined) => businessCurrency(d) !== null;
    expect([
      dealValueFor("1250", known({ currency: "HRK" }), "USD"),
      dealValueFor("1250", known(undefined), "USD"),
      dealValueFor("1250", known({ currency: "EUR" }), "EUR"),
    ]).toEqual([{ problem: "currency" }, { problem: "currency" }, { value: { amountMinor: 125_000, currency: "EUR" } }]);
  });
});
