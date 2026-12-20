// UI audit U2 (customers), H-1, BP-8, IT-10: Tokyo viewer, contact cache, deal rebase/merge.
const viewerZone = process.env.TZ; process.env.TZ = "Asia/Tokyo";
import type { QueryClient } from "@tanstack/react-query";
import { createElement as h } from "react";
import { afterAll, describe, expect, it, vi } from "vitest";
import { ContactDetail } from "../src/components/customers/contact-detail";
import { CustomersView } from "../src/components/customers/customers-view";
import { amountHint, businessCurrency, initialForm, rebaseForm, type DetailsForm } from "../src/components/customers/deal-details-dialog";
import { dealValueFor } from "../src/components/customers/new-deal-dialog";
import { PipelineBoard } from "../src/components/customers/pipeline-board";
import { WebsiteRequests } from "../src/components/customers/website-requests";
import { ApiError, type DealRecord, type IntakeItemRecord } from "../src/lib/api";
import { createDemoAdapter } from "../src/lib/api/demo/adapter";
import { DEMO_TENANT_ID } from "../src/lib/api/demo/seed";
import { completeList } from "../src/lib/api/types";
import { preferNewerDeals } from "../src/lib/deal-merge";
import { useContact } from "../src/lib/queries";
import { contactFixture, has, lacks, lacksRe, matches, renderClean, renderData, uuid } from "./dashboard-kit";
import { failQuery, keys } from "./helpers/render";

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(), useRouter: () => ({ push() {}, replace() {} }), usePathname: () => "/customers",
}));
afterAll(() => { if (viewerZone === undefined) delete process.env.TZ; else process.env.TZ = viewerZone; });

const LONG = "Bartholomew Alexander Fitzgerald-Montgomery-Vanderbilt the Third";
const customer = contactFixture({
  displayName: LONG, phone: "+19175550188",
  consent: { email: { status: "granted", source: "Website form", recordedAt: "2026-10-01T02:00:00.000Z" } as never, sms: null },
});
const req = {
  id: uuid(51), tenantId: DEMO_TENANT_ID, kind: "booking_request", status: "possible_match", channel: "booking_page", pageId: uuid(61),
  submitted: { name: "M. Okafor", email: "marguerite.okafor@example.com", phone: "+12125550199", notes: null },
  matchedContactIds: [], contactId: null,
} as unknown as IntakeItemRecord;
const ny = { id: uuid(71), tenantId: DEMO_TENANT_ID, name: "Front desk", timeZone: "America/New_York" } as never;
const sales = {
  id: uuid(1), name: "Sales", archivedStages: [],
  stages: [{ id: uuid(11), name: "Inquiry", position: 0, outcome: "open" }, { id: uuid(12), name: "Won", position: 1, outcome: "won" }],
};
const detail = (fill: (c: QueryClient) => void) => renderClean(h(ContactDetail, { id: customer.id }), { fill });
const deal = (id: string, stageId: string, revision: number, extra: Record<string, unknown> = {}) => ({
  id, tenantId: DEMO_TENANT_ID, contactId: customer.id, pipelineId: sales.id, stageId, title: "Wedding set",
  revision, createdAt: customer.createdAt, updatedAt: `2026-10-0${revision}T12:00:00.000Z`, ...extra,
}) as DealRecord;

describe("customers UI, cache, and deal dialogs/merge (U2, V-9, V-17, V-18, H-1, BP-8, IT-10)", () => {
  it("renders contact/customers/pipeline/requests, cache invalidation, and deal rebase/currency/merge", async () => {
    const d1 = deal(uuid(41), uuid(11), 1, { updatedAt: new Date().toISOString(), value: null, leadSource: null, wonAt: null });
    const html = renderData(h(ContactDetail, { id: customer.id }), [[keys.contact(customer.id), customer], [keys.pipelines, []],
      [keys.deals({ contactId: customer.id }), { items: [d1], incomplete: false, loaded: 1 }]]);
    has(html, "Customer since Thu, Oct 1", "Website form, Thu, Oct 1", ">Deals<", "Updated just now"); lacksRe(html, /commission/i);
    const hd = /<h1 class="([^"]*)"[^>]*>([^<]*)<\/h1>/.exec(html);
    expect([hd?.[2], hd?.[1]?.includes("truncate"), hd?.[1]?.includes("break-words")]).toEqual([LONG, false, true]);
    for (const err of [new ApiError("forbidden", "You do not have access to this."),
      new ApiError("not_found", "Not found."), new ApiError("validation", "Invalid id.")]) {
      const m = detail((c) => failQuery(c, keys.contact(customer.id), err));
      matches(m, /<h1[^>]*>Customer not found<\/h1>/); lacks(m, "Try again"); has(m, 'href="/customers"');
    }
    const net = detail((c) => failQuery(c, keys.contact(customer.id), new ApiError("network", "You look offline.")));
    has(net, "Try again"); lacks(net, "Customer not found");
    const maren = contactFixture({ email: "maren@example.com" });
    const Name = () => { const c = useContact(maren.id); return h("p", null, c.data ? `shown:${c.data.email}` : "loading"); };
    for (const [inv, exp] of [[false, "shown:maren@example.com"], [true, "loading"]] as const) {
      expect(renderClean(h(Name), { fill: (c) => {
        c.setQueryData(keys.contacts(""), { pages: [{ items: [maren], nextCursor: null }], pageParams: [null] });
        if (inv) void c.invalidateQueries({ queryKey: keys.contactsAll, refetchType: "none" });
      } })).toContain(exp);
    }
    lacksRe(renderClean(h(CustomersView)), /commission/i);
    const intakeData: Array<[readonly unknown[], unknown]> = [
      [keys.intake("possible_match"), { items: [req], incomplete: false, loaded: 1 }], [keys.contactNames([]), []],
    ];
    const list = renderData(h(CustomersView), intakeData);
    expect([list.indexOf('id="contact-search"') > -1,
      list.indexOf("Website bookings to review") > list.indexOf('id="contact-search"')]).toEqual([true, true]);
    matches(renderData(h(WebsiteRequests), intakeData), /<span class="[^"]*whitespace-nowrap[^"]*">\+1 212 555 0199<\/span>/);
    const offline = new ApiError("network", "You look offline. Check your connection and try again.");
    const errHtml = renderClean(h(WebsiteRequests), { fill: (c) => failQuery(c, keys.intake("possible_match"), offline) });
    lacks(errHtml, offline.message); has(errHtml, "Website bookings to review could not load.", "Try again");
    const won = deal(uuid(42), uuid(12), 2, { value: null, leadSource: null, wonAt: "2026-10-01T02:00:00.000Z" });
    has(renderData(h(PipelineBoard), [[keys.resources, [ny]], [keys.pipelines, [sales]], [keys.contactNames([customer.id]), [customer]],
      [keys.deals({ pipelineId: sales.id }), { items: [won], incomplete: false, loaded: 1 }]]), "Won Thu, Oct 1");
    const booked = { ...req, booking: { resourceId: uuid(71), startsAt: "2026-10-01T02:00:00.000Z", endsAt: "2026-10-01T03:00:00.000Z" } };
    has(renderData(h(WebsiteRequests), [[keys.resources, [ny]],
      [keys.intake("possible_match"), { items: [booked as IntakeItemRecord], incomplete: false, loaded: 1 }], [keys.contactNames([]), []]]),
      "Wed, Sep 30, 10:00 PM");

    const base: DetailsForm = { amount: "5200", currency: "USD", leadSource: "referral" };
    const saved: DetailsForm = { amount: "5200", currency: "USD", leadSource: "phone" };
    const theirs: DetailsForm = { amount: "900", currency: "EUR", leadSource: "phone" };
    const deals = (await createDemoAdapter().listDeals()).items;
    const empty = deals.find((d) => d.value === null)!, priced = deals.find((d) => d.value !== null)!;
    const known = (d: { currency: string } | undefined) => businessCurrency(d) !== null;
    const fresh = { items: [deal("a", "lost", 4), deal("c", "new", 1)], incomplete: true, loaded: 2 };
    expect([amountHint("JPY"), amountHint("USD"), amountHint("BHD"),
      rebaseForm(base, { ...base, amount: "6100" }, saved), rebaseForm(base, { ...base, leadSource: "ads" }, theirs),
      rebaseForm(base, { ...base, currency: "GBP" }, { ...theirs, leadSource: "referral" }), rebaseForm(base, base, saved),
      initialForm(empty, "EUR").currency, initialForm(empty).currency, initialForm(priced, "EUR").currency, priced.value!.currency,
      businessCurrency({ currency: "EUR" }), businessCurrency(undefined),
      dealValueFor("1250", known({ currency: "HRK" }), "USD"), dealValueFor("1250", known(undefined), "USD"),
      dealValueFor("1250", known({ currency: "EUR" }), "EUR"),
      preferNewerDeals(completeList([deal("a", "won", 3), deal("b", "new", 1)]),
        completeList([deal("a", "quoted", 2), deal("b", "new", 1)])).items.map((i) => [i.id, i.revision, i.stageId]),
      preferNewerDeals(completeList([deal("a", "quoted", 2), deal("gone", "new", 1)]), fresh),
      preferNewerDeals(undefined, fresh)]).toEqual([
      "Enter a whole amount like 1250.", "Enter an amount like 1250 or 1250.50.", "Enter an amount like 1250 or 1250.500.",
      { amount: "6100", currency: "USD", leadSource: "phone" }, { amount: "900", currency: "EUR", leadSource: "ads" },
      { amount: "5200", currency: "GBP", leadSource: "referral" }, saved,
      "EUR", "USD", priced.value!.currency, "USD", "EUR", null,
      { problem: "currency" }, { problem: "currency" }, { value: { amountMinor: 125_000, currency: "EUR" } },
      [["a", 3, "won"], ["b", 1, "new"]], fresh, fresh]);
    for (const c of ["HRK", "ZWL", "XYZ", "usd", ""]) expect(businessCurrency({ currency: c }), c).toBeNull();
  });
});
