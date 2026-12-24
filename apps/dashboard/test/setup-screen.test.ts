// Setup screens (industry-templates.md IT-7, IT-8, IT-10, IT-11).
const viewerZone = process.env.TZ;
process.env.TZ = "Asia/Tokyo";

import { INDUSTRY_TEMPLATE_IDS, INDUSTRY_TEMPLATES, industryTemplatePreview, type SetupRead } from "@zs/contracts";
import type { QueryClient } from "@tanstack/react-query";
import { createElement as h } from "react";
import { afterAll, describe, expect, it, vi } from "vitest";
import { ConnectionsView } from "../src/components/account/connections-view";
import {
  createDealWithValue, dealValueFor, NewDealButton, NO_OPEN_STAGE_REASON, NO_PIPELINE_REASON, PIPELINES_NOT_LOADED, SETUP_NOT_LOADED,
} from "../src/components/customers/new-deal-dialog";
import { DETAILS_NOT_READ, GeneralSetup } from "../src/components/setup/general-setup";
import { SetupLine } from "../src/components/home/setup-line";
import {
  ApplyTemplate, CALENDAR_CLASH_ADVICE, CHOOSE_DESCRIPTION, HOURS_YOU_GIVE, OWNER_ONLY_TOGGLE, SENDING_OFF, SetupView, STAFF_SETUP_DESCRIPTION,
} from "../src/components/setup/setup-view";
import { applyAndAsk } from "../src/components/setup/use-apply-template";
import { ApiError } from "../src/lib/api";
import { createDemoAdapter } from "../src/lib/api/demo/adapter";
import { DEMO_PIPELINE } from "../src/lib/api/demo/seed";
import { dealTarget } from "../src/lib/setup";
import { failQuery, keys, renderScreen } from "./helpers/render";

vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: () => undefined, replace: () => undefined }), usePathname: () => "/setup", }));
afterAll(() => { if (viewerZone === undefined) delete process.env.TZ; else process.env.TZ = viewerZone; });

const [PAGE, RESOURCE, PIPELINE] = [
  "7c9e1b3d-5f7a-4b9c-8d1e-0000000000aa", "0b7e5c1a-9d2f-4a3b-8c6d-0000000000aa", "2a4c6e80-1b3d-4f5a-9c7e-0000000000aa", ];
const err = () => new ApiError("server", "Something went wrong on our side. Try again.");
const templates = INDUSTRY_TEMPLATE_IDS.map((id) => industryTemplatePreview(INDUSTRY_TEMPLATES[id]));
const fresh: SetupRead = { applied: null, timeZone: null, templates };
const applied = (templateId: (typeof INDUSTRY_TEMPLATE_IDS)[number], published = false, pipelineId = PIPELINE): SetupRead => ({
  applied: { templateId, templateVersion: 1, appliedAt: "2026-11-07T10:00:00.000Z", pipelineId, resourceId: RESOURCE,
    bookingPageId: PAGE, bookingPageTitle: "Book a consultation", bookingUrl: "https://book.example.com/book/k", published, },
  timeZone: "Europe/London", templates, });
const conn = (status: string) => ({ id: PAGE, provider: "google", resourceId: RESOURCE, calendarId: "primary",
  accountEmail: null, status, lastSyncedAt: null, lastError: null, createdAt: "2026-11-07T10:00:00.000Z", });
const render = (node: Parameters<typeof renderScreen>[0], fill: (c: QueryClient) => void, staff = false) =>
  renderScreen(node, { fill, staff }).replaceAll("<!-- -->", "").replaceAll("&#x27;", "'").replaceAll("&amp;", "&");
const has = (html: string, ...xs: string[]) => xs.forEach((x) => expect(html).toContain(x));
const sv = (fill: (c: QueryClient) => void, staff = false) => render(h(SetupView), fill, staff);
const cv = (fill: (c: QueryClient) => void) => render(h(ConnectionsView), fill);
const sl = (fill: (c: QueryClient) => void, staff = false) => render(h(SetupLine), fill, staff);
const fillSetup = (read: SetupRead, conns: unknown[] = []) => (c: QueryClient) => {
  c.setQueryData(keys.setup, read); c.setQueryData(keys.calendarConnections, conns);
};
const setBoth = (pipelines: unknown, setup: unknown) => (c: QueryClient) => {
  if (pipelines !== undefined) c.setQueryData(keys.pipelines, pipelines);
  if (setup !== undefined) c.setQueryData(keys.setup, setup);
};

describe("setup screens (IT-7, IT-8, IT-10, IT-11)", () => {
  it("renders template cards, preview, zone fallback, and message timing/channel", () => {
    const owner = sv((c) => c.setQueryData(keys.setup, fresh));
    for (const t of templates) {
      has(owner, `data-testid="template-${t.id}"`, t.label, t.bookingPage.title, t.pipeline.stages.map((s) => s.name).join(", "));
    }
    has(owner, "Consultation, 45 minutes", "Mon–Fri 9:00 AM–5:00 PM", "Sat 10:00 AM–4:00 PM", "Shopify, Google Calendar");
    expect(owner.match(/See the full preview/g)).toHaveLength(4);
    const own = owner.slice(owner.indexOf('data-testid="template-general"'));
    has(own, "General business", HOURS_YOU_GIVE, "Enter your details");
    has(owner, CHOOSE_DESCRIPTION);
    expect([owner.match(/Enter your details/g)?.length, own.includes("9:00 AM")]).toEqual([1, false]);
    const staff = sv((c) => c.setQueryData(keys.setup, fresh), true);
    expect([
      staff.includes(STAFF_SETUP_DESCRIPTION), staff.match(/data-testid="template-/g)?.length, staff.includes("See the full preview"),
      staff.includes("Enter your details"),
    ]).toEqual([true, 5, false, false]);
    expect(sv((c) => failQuery(c, keys.setup, err()))).toContain("Something went wrong on our side");
    const prev = (zone: string | null, tpl = templates[3]!) =>
      render(h(ApplyTemplate, { template: tpl, profileZone: zone, onBack: () => undefined }), () => undefined);
    const html = prev(null);
    has(html, "Gym or personal trainer", "Pipeline: New clients", "Signed up", "Mon–Fri 6:00 AM–8:00 PM",
      "Sat 8:00 AM–2:00 PM", "30 minutes, starting every 15 minutes", "At least 2 hours ahead, up to 60 days ahead",
      "Booking page: Book a free intro", "24 hours before the appointment, by email",
      "24 hours after the appointment, by email", SENDING_OFF, "Set up with this template");
    expect(prev("Europe/London")).toMatch(/<option value="Europe\/London" selected="">/);
    expect(html).toMatch(/<option value="Asia\/Tokyo" selected="">/);
    const sms = prev(null, {
      ...templates[3]!, messages: templates[3]!.messages.map((m) => ({ ...m, channel: "sms" as const, timingHours: 1 })), });
    has(sms, "1 hour before the appointment, by text message", "1 hour after the appointment, by text message");
  });

  it("asks for the details on one screen, prefilled from the profile and never guessed", async () => {
    const business = await createDemoAdapter().getBusiness(), general = templates.find((t) => t.id === "general")!;
    const form = (fill: (c: QueryClient) => void) => render(h(GeneralSetup, { template: general, draft: null, onDraft: () => undefined, onBack: () => undefined }), fill);
    const html = form((c) => c.setQueryData(keys.business, { ...business, services: ["Tuning", "Repairs"], hours: {
      mon: { open: "09:00", close: "24:00" }, tue: null, wed: null, thu: null, fri: null, sat: null, sun: null } }));
    has(html, "About your business", `value="${business.displayName}"`, "Tuning\nRepairs", 'value="09:00"', 'value="00:00"',
      "Check the result");
    expect([html.match(/data-testid="hours-/g)?.length, html.match(/type="time"/g)?.length, html.includes("details-changed")])
      .toEqual([7, 2, false]);
    expect(html).toMatch(/<option value="Asia\/Tokyo" selected="">/);
    expect(form((c) => c.setQueryData(keys.business, business))).not.toContain('type="time"');
    has(form((c) => c.setQueryData(keys.business, { ...business, timeZone: "EST5EDT" })), '<option value="" selected="">Choose a time zone</option>');
    has(form((c) => failQuery(c, keys.business, err())), "Something went wrong on our side", "All templates");
    const unread = form((c) => c.setQueryData(keys.business, { ...business, factsUnavailable: true }));
    has(unread, DETAILS_NOT_READ, "Reload the page</button>", "All templates");
    expect(unread).not.toContain("Check the result");
  });

  it("asks once more after a lost answer, and stays unsure unless the second answer tells what became of it", async () => {
    vi.useFakeTimers();
    try {
      const [lost, status] = [new ApiError("network", "Gone."), (kind: "forbidden" | "conflict" | "unauthorized", code: number) => new ApiError(kind, kind, code)];
      const [no, taken, out] = [status("forbidden", 403), status("conflict", 409), status("unauthorized", 401)];
      const done = { actionId: PAGE, replayed: true, result: {} } as never;
      const other = new ApiError("forbidden", "Another company.", 403, "other_company"), same = async () => undefined;
      const run = async (...answers: unknown[]) => runAs(same, ...answers);
      const runAs = async (check: () => Promise<void>, ...answers: unknown[]) => {
        const applyTemplate = vi.fn(async () => { const next = answers.shift(); if (next instanceof Error) throw next; return next as never; });
        const end = applyAndAsk({ applyTemplate }, { templateId: "jewelry", timeZone: "UTC" }, check).catch((e: unknown) => e);
        await vi.runAllTimersAsync();
        return [await end, applyTemplate.mock.calls.length];
      };
      expect(await run(done)).toEqual([done, 1]);
      expect(await run(no)).toEqual([no, 1]);
      expect(await run(lost, done)).toEqual([{ actionId: PAGE, replayed: false, result: {} }, 2]);
      for (const [second, end] of [[lost, lost], [no, lost], [taken, taken], [out, out]]) {
        const [got, calls] = await run(lost, second);
        expect([(got as ApiError).kind, calls]).toEqual([end!.kind, 2]);
      }
      // Signed in to another company by then: the second ask is not sent, and the first may have gone through.
      expect(await runAs(async () => { throw other; }, lost, done)).toEqual([other, 1]);
      expect(await runAs(async () => { throw no; }, lost, done)).toEqual([lost, 1]);
    } finally { vi.useRealTimers(); }
  });

  it("keeps the templates on screen when a refresh fails", () => {
    const html = sv((c) => {
      c.setQueryData(keys.setup, fresh);
      c.getQueryCache().find({ queryKey: keys.setup })!.setState({ status: "error", fetchStatus: "idle", error: err() });
    });
    expect([html.includes('data-testid="template-general"'), html.includes("Something went wrong")]).toEqual([true, false]);
  });

  it("renders applied view, switch, Google status, staff view, Home line, and recommended order", () => {
    const off = sv(fillSetup(applied("jewelry")));
    has(off, "Jewelry: custom and bridal", "Book a consultation", ">Off line<", "Google Calendar is not connected yet",
      CALENDAR_CLASH_ADVICE, 'href="/agents#reminder-title"', 'href="/agents#review-title"',
      'href="/calendar"', 'href="/customers"', 'href="/account/connections"');
    expect(off).toMatch(/id="setup-page-live"[^>]*aria-checked="false"|aria-checked="false"[^>]*id="setup-page-live"/);
    expect(off).not.toMatch(/<button[^>]*id="setup-page-live"[^>]*disabled/);
    expect(off).not.toContain("https://book.example.com/book/k");
    expect(off.match(new RegExp(SENDING_OFF, "g"))?.length).toBe(2);
    const live = sv(fillSetup(applied("agency", true), [conn("active")]));
    has(live, ">Live<", 'href="https://book.example.com/book/k"', 'href="/agents#reminder-title"');
    expect([live.includes("Google Calendar is not connected yet"), live.includes('href="/agents#review-title"')]).toEqual([false, false]);
    const rec = sv(fillSetup(applied("agency"), [conn("reauthorize")]));
    has(rec, 'data-testid="google-not-connected"', "Google Calendar needs to be reconnected", CALENDAR_CLASH_ADVICE);
    const bad = sv((c) => { c.setQueryData(keys.setup, applied("agency")); failQuery(c, keys.calendarConnections, err()); });
    has(bad, 'data-testid="google-unknown"', "couldn't check your Google Calendar connection");
    const stOff = sv(fillSetup(applied("crafts")), true);
    expect(stOff).toMatch(/<button[^>]*id="setup-page-live"[^>]*disabled=""|<button[^>]*disabled=""[^>]*id="setup-page-live"/);
    has(stOff, OWNER_ONLY_TOGGLE, "Book a consultation");
    has(sv(fillSetup(applied("crafts", true)), true), 'href="https://book.example.com/book/k"');
    has(sl((c) => c.setQueryData(keys.setup, fresh)), 'data-testid="setup-line"', 'href="/setup"');
    const lSt = sl((c) => c.setQueryData(keys.setup, fresh), true);
    expect([lSt.includes("Your owner hasn't finished setup yet."), lSt.includes('href="/setup"')]).toEqual([true, false]);
    expect(sl((c) => c.setQueryData(keys.setup, applied("fitness")))).not.toContain('data-testid="setup-line"');
    expect(sl(() => undefined)).not.toContain('data-testid="setup-line"');
    for (const s of [false, true]) has(sl((c) => failQuery(c, keys.setup, err()), s), 'data-testid="setup-line-error"', "Try again");
    const aft = cv((c) => c.setQueryData(keys.setup, applied("jewelry")));
    const [shop, cal, sc, gc] = [ "recommended-shopify", "recommended-google_calendar", "shopify-card", "gcal-card",
    ].map((id) => aft.indexOf(`data-testid="${id}"`));
    expect(shop!).toBeGreaterThan(aft.indexOf("Connect Google Calendar and Shopify here"));
    expect(cal!).toBeGreaterThan(shop!); expect(sc!).toBeGreaterThan(shop!);
    expect(sc!).toBeLessThan(cal!); expect(gc!).toBeGreaterThan(cal!);
    expect(aft.match(/Recommended for Jewelry: custom and bridal/g)).toHaveLength(2);
    const fit = cv((c) => c.setQueryData(keys.setup, applied("fitness")));
    expect(fit).not.toContain('data-testid="recommended-shopify"');
    expect(fit.indexOf('data-testid="gcal-card"')).toBeLessThan(fit.indexOf('data-testid="shopify-card"'));
    expect(cv((c) => c.setQueryData(keys.setup, fresh))).not.toContain("Recommended for");
    const pend = cv(() => undefined);
    expect([pend.includes('data-testid="shopify-card"'), pend.includes('data-testid="gcal-card"')]).toEqual([false, false]);
    for (const cached of [false, true]) { const fl = cv((c) => {
        if (!cached) { failQuery(c, keys.setup, err()); return; }
        c.setQueryData(keys.setup, applied("jewelry"));
        c.getQueryCache().find({ queryKey: keys.setup })!.setState({
          status: "error", fetchStatus: "idle", error: err(), errorUpdateCount: 1,
          errorUpdatedAt: Date.now(), fetchFailureCount: 1, fetchFailureReason: err(), });
        expect(c.getQueryData(keys.setup)).toBeDefined();
      });
      expect([fl.includes('data-testid="gcal-card"'), fl.includes("Recommended for")]).toEqual([true, false]);
      expect(fl.indexOf('data-testid="gcal-card"')).toBeLessThan(fl.indexOf('data-testid="shopify-card"'));
    } });

  const two = [ { id: "aaa-template-comes-second", name: "Zed", stages: [{ id: "t1", name: "Lead", position: 0, outcome: "open" }] },
    DEMO_PIPELINE, ];
  const closed = [{ id: "closed", name: "Closed", stages: [{ id: "w", name: "Won", position: 0, outcome: "won" }] }];
  const failPipe = (c: QueryClient) => { failQuery(c, keys.pipelines, err()); c.setQueryData(keys.setup, fresh); };
  const failSetup = (c: QueryClient) => { c.setQueryData(keys.pipelines, [DEMO_PIPELINE]); failQuery(c, keys.setup, err()); };
  it.each([ [setBoth([], fresh), true, false, NO_PIPELINE_REASON],
    [failPipe, true, false, PIPELINES_NOT_LOADED], [setBoth(undefined, undefined), true, true, null],
    [setBoth([DEMO_PIPELINE], fresh), false, false, null], [setBoth([DEMO_PIPELINE], undefined), true, true, null],
    [failSetup, true, false, SETUP_NOT_LOADED], [setBoth(two, applied("jewelry", false, DEMO_PIPELINE.id)), false, false, null],
    [setBoth(two, applied("jewelry", false, "deleted-pipeline")), true, false, NO_PIPELINE_REASON],
    [setBoth(closed, fresh), true, false, NO_OPEN_STAGE_REASON], ])("NewDealButton state %#", (fill, disabled, busy, reason) => {
    const html = render(h(NewDealButton, { contactId: "c" }), fill);
    expect(/<button[^>]*disabled=""[^>]*>.*New deal/.test(html)).toBe(disabled);
    if (busy) expect(html).toMatch(/<button[^>]*aria-busy="true"/);
    if (reason) expect(html).toContain(reason); else expect(html).not.toContain(NO_PIPELINE_REASON);
  });

  it("validates currency, creates in template pipeline, and retries value step safely", async () => { expect([
      dealValueFor("1250", false, "USD"), dealValueFor("  ", false, "USD"),
      dealValueFor("1250", true, "EUR"), dealValueFor("12x", true, "EUR"), ]).toEqual([
      { problem: "currency" }, { value: null }, { value: { amountMinor: 125_000, currency: "EUR" } }, { problem: "amount" }, ]);
    const api = createDemoAdapter();
    const { pipelineId } = api.applyTemplateElsewhere("jewelry");
    const target = dealTarget(await api.listPipelines(), pipelineId);
    if ("problem" in target) throw new Error(target.problem);
    const contact = (await api.listContacts()).items[0]!;
    let n = 0; const key = () => `key-${++n}`;
    const ok = await createDealWithValue(api, { contactId: contact.id, ...target, title: "Engagement ring" },
      { amountMinor: 250_000, currency: "USD" }, key);
    expect(ok).toMatchObject({ deal: { title: "Engagement ring" }, valueError: null });
    const created = (await api.listDeals({ contactId: contact.id })).items.find((d) => d.title === "Engagement ring");
    expect(created).toMatchObject({ pipelineId, stageId: target.stageId, value: { amountMinor: 250_000, currency: "USD" }, revision: 2 });
    let fail = true;
    const flaky = { createDeal: api.createDeal,
      setDealDetails: (ch: Parameters<typeof api.setDealDetails>[0], o: Parameters<typeof api.setDealDetails>[1]) =>
        fail ? Promise.reject(new ApiError("network", "offline")) : api.setDealDetails(ch, o), };
    const input = { contactId: contact.id, pipelineId: DEMO_PIPELINE.id, stageId: DEMO_PIPELINE.stages[0]!.id, title: "Repair" };
    const count = async () => (await api.listDeals({ contactId: contact.id })).items.filter((d) => d.title === "Repair").length;
    const first = await createDealWithValue(flaky, input, { amountMinor: 100, currency: "USD" }, key);
    expect([first.valueError instanceof ApiError, await count()]).toEqual([true, 1]);
    fail = false;
    const retry = await createDealWithValue(flaky, input, { amountMinor: 100, currency: "USD" }, key, first.deal);
    expect([retry.valueError, await count()]).toEqual([null, 1]);
    expect((await api.listDeals({ contactId: contact.id })).items.find((d) => d.title === "Repair")?.value)
      .toMatchObject({ amountMinor: 100 });
  });
});
