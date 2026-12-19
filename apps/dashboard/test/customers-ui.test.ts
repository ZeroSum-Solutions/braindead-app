// UI audit U2 (customers): Tokyo viewer so New York dates would appear a day early.
const viewerZone = process.env.TZ; process.env.TZ = "Asia/Tokyo";
import type { QueryClient } from "@tanstack/react-query";
import { createElement as h } from "react";
import { afterAll, describe, expect, it, vi } from "vitest";
import { ContactDetail } from "../src/components/customers/contact-detail";
import { CustomersView } from "../src/components/customers/customers-view";
import { amountHint } from "../src/components/customers/deal-details-dialog";
import { PipelineBoard } from "../src/components/customers/pipeline-board";
import { WebsiteRequests } from "../src/components/customers/website-requests";
import { ApiError, type ContactRecord, type IntakeItemRecord } from "../src/lib/api";
import { DEMO_TENANT_ID } from "../src/lib/api/demo/seed";
import { has, lacks, renderClean, uuid } from "./dashboard-kit";
import { failQuery, keys } from "./helpers/render";

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(), useRouter: () => ({ push() {}, replace() {} }), usePathname: () => "/customers",
}));
afterAll(() => { if (viewerZone === undefined) delete process.env.TZ; else process.env.TZ = viewerZone; });

const LONG = "Bartholomew Alexander Fitzgerald-Montgomery-Vanderbilt the Third";
const customer: ContactRecord = {
  id: uuid(31), tenantId: DEMO_TENANT_ID, displayName: LONG, email: null, phone: "+19175550188",
  consent: { email: { status: "granted", source: "Website form", recordedAt: "2026-10-01T02:00:00.000Z" } as never, sms: null },
  createdAt: "2026-10-01T02:00:00.000Z", updatedAt: "2026-10-01T02:00:00.000Z",
};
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
const seedCustomer = (c: QueryClient) => {
  c.setQueryData(keys.contact(customer.id), customer); c.setQueryData(keys.pipelines, []);
  c.setQueryData(keys.deals({ contactId: customer.id }), {
    items: [{ id: uuid(41), tenantId: DEMO_TENANT_ID, contactId: customer.id, pipelineId: uuid(1), stageId: uuid(11), title: "Wedding set",
      revision: 1, createdAt: customer.createdAt, updatedAt: new Date().toISOString(), value: null, leadSource: null, wonAt: null }],
    incomplete: false, loaded: 1,
  });
};

describe("customers UI (U2, V-9, V-17, V-18)", () => {
  it("renders contact dates in viewer zone, deals copy, wrapped name, and errors", () => {
    const html = detail(seedCustomer);
    has(html, "Customer since Thu, Oct 1", "Website form, Thu, Oct 1", ">Deals<", "Updated just now");
    expect(html).not.toMatch(/commission/i);
    const hd = /<h1 class="([^"]*)"[^>]*>([^<]*)<\/h1>/.exec(html);
    expect([hd?.[2], hd?.[1]?.includes("truncate"), hd?.[1]?.includes("break-words")]).toEqual([LONG, false, true]);
    for (const err of [new ApiError("forbidden", "You do not have access to this."),
      new ApiError("not_found", "Not found."), new ApiError("validation", "Invalid id.")]) {
      const m = detail((c) => failQuery(c, keys.contact(customer.id), err));
      expect(m).toMatch(/<h1[^>]*>Customer not found<\/h1>/); lacks(m, "Try again"); has(m, 'href="/customers"');
    }
    const net = detail((c) => failQuery(c, keys.contact(customer.id), new ApiError("network", "You look offline.")));
    has(net, "Try again"); lacks(net, "Customer not found");
  });

  it("orders search above review queue, wraps phones, handles offline/zones, and formats amountHint", () => {
    expect(renderClean(h(CustomersView))).not.toMatch(/commission/i);
    const seedIntake = (c: QueryClient) => {
      c.setQueryData(keys.intake("possible_match"), { items: [req], incomplete: false, loaded: 1 });
      c.setQueryData(keys.contactNames([]), []);
    };
    const list = renderClean(h(CustomersView), { fill: seedIntake });
    expect(list.indexOf('id="contact-search"')).toBeGreaterThan(-1);
    expect(list.indexOf("Website bookings to review")).toBeGreaterThan(list.indexOf('id="contact-search"'));
    expect(renderClean(h(WebsiteRequests), { fill: seedIntake }))
      .toMatch(/<span class="[^"]*whitespace-nowrap[^"]*">\+1 212 555 0199<\/span>/);
    const offline = new ApiError("network", "You look offline. Check your connection and try again.");
    const errHtml = renderClean(h(WebsiteRequests), { fill: (c) => failQuery(c, keys.intake("possible_match"), offline) });
    lacks(errHtml, offline.message); has(errHtml, "Website bookings to review could not load.", "Try again");
    const won = {
      id: uuid(42), tenantId: DEMO_TENANT_ID, contactId: customer.id, pipelineId: sales.id, stageId: uuid(12), title: "Wedding set",
      revision: 2, createdAt: customer.createdAt, updatedAt: customer.updatedAt, value: null, leadSource: null,
      wonAt: "2026-10-01T02:00:00.000Z",
    };
    has(renderClean(h(PipelineBoard), { fill: (c) => {
      c.setQueryData(keys.resources, [ny]); c.setQueryData(keys.pipelines, [sales]);
      c.setQueryData(keys.deals({ pipelineId: sales.id }), { items: [won], incomplete: false, loaded: 1 });
      c.setQueryData(keys.contactNames([customer.id]), [customer]);
    } }), "Won Thu, Oct 1");
    const booked = { ...req, booking: { resourceId: uuid(71), startsAt: "2026-10-01T02:00:00.000Z", endsAt: "2026-10-01T03:00:00.000Z" } };
    has(renderClean(h(WebsiteRequests), { fill: (c) => {
      c.setQueryData(keys.resources, [ny]);
      c.setQueryData(keys.intake("possible_match"), { items: [booked as IntakeItemRecord], incomplete: false, loaded: 1 });
      c.setQueryData(keys.contactNames([]), []);
    } }), "Wed, Sep 30, 10:00 PM");
    expect([amountHint("JPY"), amountHint("USD"), amountHint("BHD")]).toEqual([
      "Enter a whole amount like 1250.", "Enter an amount like 1250 or 1250.50.", "Enter an amount like 1250 or 1250.500.",
    ]);
  });
});
