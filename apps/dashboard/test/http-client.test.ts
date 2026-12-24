// HTTP client core, proxy, intake, booking actions (B-29, B-37..39, BC-3..6), stage editor (C-32), plan read (PL-26/27).
import { describe, expect, it } from "vitest";
import { briefingLine, type HomeBriefing } from "@zs/contracts";
import { ApiError, isDealChanged, isReplyConflict, isSlotTaken, isStaleRevision } from "../src/lib/api/errors";
import { weekStripQuery } from "../src/components/home/home-model";
import { createHttpClient, MAX_PAGES } from "../src/lib/api/http-client";
import { PLAN_IDLE_REFRESH_MS, PLAN_POLL_MS, planReadBehavior } from "../src/lib/queries";
import {
  act, apiErr, BOOKING_ID, bookingRow, conflict, CONTACT_ID, contactRow, DEAL_ID, dealRow, errOf, expectCall, expectCalls,
  FB, forbidden, hdr, httpClient, ikey, INVALID, ITEM_ID, json, mkKeys, NF, notFound, NY, pageOf, PIPELINE_ID, rej,
  reqBody, RESOURCE_ID, STAGE_A, STAGE_B, TENANT_ID, uid, USER_ID,
} from "./fixture-kit";

const [BASE, BOOKING, K1, key] = [
  "https://api.example.test/", "b8c2d4e6-1a3f-4b5c-9d7e-000000000099", ikey(1), mkKeys("00000000-0000-4000-8000"),
];
const BK = `/api/v1/booking/bookings/${BOOKING_ID}`, SA = `/api/v1/crm/stages/${STAGE_A}`;
const booking = bookingRow({ id: BOOKING, startsAt: "2026-10-20T15:00:00.000Z", endsAt: "2026-10-20T15:45:00.000Z",
  occupiedStartsAt: "2026-10-20T15:00:00.000Z", occupiedEndsAt: "2026-10-20T16:00:00.000Z", bufferAfterMinutes: 15 });
const apiClient = (res: (Response | Error)[], token: string | null = "dev-token") => httpClient(res, { baseUrl: BASE, token });
const emptySlots = () => json(200, { resourceId: RESOURCE_ID, timeZone: NY, zone: NY, slots: [] });

describe("http client", () => {
  it("sends bearer auth, no-store, caller Idempotency-Key (reused on retry), and omits on reads", async () => {
    const input = { resourceId: RESOURCE_ID, startsAt: booking.startsAt };
    const { api, calls } = apiClient([json(200, { items: [] }), json(201, act(booking)), json(201, act(booking))]);
    await api.listResources();
    expect((await api.createBooking(input, { idempotencyKey: "retry-key-1" })).id).toBe(BOOKING);
    await api.createBooking(input, { idempotencyKey: "retry-key-1" });
    expect(calls.map((c) => c.init.cache)).toEqual(["no-store", "no-store", "no-store"]);
    expectCall(calls[1], "POST", "/v1/booking/bookings", { key: "retry-key-1", body: input });
    expect([hdr(calls[1]).Authorization, hdr(calls[2])["Idempotency-Key"]]).toEqual(["Bearer dev-token", "retry-key-1"]);
    // @ts-expect-error: caller omits required key
    await expect(api.createBooking(input)).rejects.toBeInstanceOf(TypeError);
    await expect(api.createBooking(input, { idempotencyKey: "" })).rejects.toBeInstanceOf(TypeError);
    expect(calls).toHaveLength(3);

    const slot = apiClient([emptySlots()], null);
    await slot.api.getSlots({ resourceId: RESOURCE_ID, from: "2026-10-20T04:00:00.000Z", to: "2026-10-21T04:00:00.000Z", zone: NY });
    expect([slot.calls[0]!.url.pathname, Object.fromEntries(slot.calls[0]!.url.searchParams),
      hdr(slot.calls[0])["Idempotency-Key"], hdr(slot.calls[0]).Authorization, slot.calls[0]!.init.body]).toEqual([
      "/v1/booking/slots", { resourceId: RESOURCE_ID, from: "2026-10-20T04:00:00.000Z", to: "2026-10-21T04:00:00.000Z", zone: NY },
      undefined, undefined, undefined]);
  });

  it.each([
    [400, "validation"], [401, "unauthorized"], [403, "forbidden"], [404, "not_found"],
    [409, "conflict"], [429, "rate_limited"], [500, "server"],
  ] as const)("maps HTTP %i to ApiError kind %s", async (status, kind) => {
    const err = await errOf(apiClient([apiErr(status, "Conflict", { a: 1 }, "Server says no")]).api.listContacts());
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ kind, status, code: "Conflict", details: { a: 1 } });
    expect(err.message).not.toBe("Server says no");
  });

  it.each([
    ["flat body", json(409, { code: "Conflict", message: "flat body" }), { kind: "conflict", code: null, reason: null }],
    ["non-JSON 502", new Response("<html>bad gateway</html>", { status: 502 }),
      { kind: "server", code: null, message: "Something went wrong on our side. Try again." }],
    ["429 rate limit", apiErr(429, "Internal", {}, "slow down"),
      { kind: "rate_limited", message: "Too many requests. Wait a minute, then try again." }],
    ["thrown fetch", new TypeError("Failed to fetch"), { kind: "network", status: null }],
  ])("handles %s", async (_l, res, exp) => rej(apiClient([res]).api.listDeals(), exp));

  it.each(["overlap", "slot_unavailable"])("treats booking 409 %s as slot taken", async (reason) => {
    const err = await errOf(apiClient([conflict({ reason })]).api
      .createBooking({ resourceId: RESOURCE_ID, startsAt: booking.startsAt }, key()));
    expect([isSlotTaken(err), isStaleRevision(err), err.message]).toEqual([true, false, "That time was just taken."]);
  });

  it.each(["stale_revision", "concurrent_update"])("treats stage move 409 %s as deal changed", async (reason) => {
    const { api, calls } = apiClient([conflict({ reason, currentRevision: 3 })]);
    const err = await errOf(api.moveDealStage({ dealId: DEAL_ID, pipelineId: PIPELINE_ID, stageId: STAGE_B, expectedRevision: 2 }, key()));
    expectCall(calls[0], "POST", `/v1/crm/deals/${DEAL_ID}/stage`,
      { body: { pipelineId: PIPELINE_ID, stageId: STAGE_B, expectedRevision: 2 } });
    expect([err.kind, err.code, isStaleRevision(err), isDealChanged(err), isSlotTaken(err), err.details.currentRevision])
      .toEqual(["conflict", "Conflict", reason === "stale_revision", true, false, 3]);
  });

  it("handles reused key, issues, invalid body, contacts, paging cap, abort, and pipelines", async () => {
    const reused = await errOf(apiClient([conflict({ reason: "idempotency_key_reused" })]).api
      .createBooking({ resourceId: RESOURCE_ID, startsAt: booking.startsAt }, key()));
    expect([isSlotTaken(reused), reused.reason]).toEqual([false, "idempotency_key_reused"]);
    const badRes = apiErr(400, "ValidationFailed", { issues: [{ path: "phone", message: "Expected E.164 phone" }] });
    const badPhone = await errOf(apiClient([badRes]).api.createOrFindContact({ displayName: null, email: null, phone: "12" }, key()));
    expect(badPhone).toMatchObject({ kind: "validation", field: "phone", code: "ValidationFailed",
      message: "Enter a phone number with country code, like +1 212 555 0142." });
    await rej(apiClient([json(201, act({ ...booking, status: "pending" }))]).api
      .createBooking({ resourceId: RESOURCE_ID, startsAt: booking.startsAt }, key()), INVALID);

    const c1 = contactRow(1, "Marguerite Okafor", { email: "marguerite.okafor@example.com" });
    const c2 = contactRow(2, null, { phone: "+16465550177" });
    const { api, calls } = apiClient([
      json(200, act({ contact: c1, created: false })), json(201, act({ contact: c2, created: true })),
      json(200, pageOf([contactRow(2, "Ash", { email: "ash@example.com" }),
        contactRow(3, "Ashby", { email: "ashby@example.com" })], "next-page", 50)), notFound(),
      json(200, { items: [{ id: RESOURCE_ID, name: "Showroom appointments", timeZone: NY, slotLengthMinutes: 60 }] }),
      json(200, { items: [{ id: PIPELINE_ID, name: "Commissions", stages: [
        { id: STAGE_B, name: "Consultation", position: 2, outcome: "open" },
        { id: STAGE_A, name: "Inquiry", position: 1, outcome: "open" }] }] }),
    ]);
    const dup = await api.createOrFindContact({ displayName: "M. Okafor", email: "Marguerite.Okafor@example.com", phone: null }, key());
    expect([dup.created, dup.contact.id, reqBody(calls[0])]).toEqual([false, c1.id, {
      displayName: "M. Okafor", email: "Marguerite.Okafor@example.com", phone: null,
      mode: "interactive", consent: { email: null, sms: null } }]);
    await api.createOrFindContact({ displayName: null, email: null, phone: "+1 (646) 555-0177" }, key());
    expect([reqBody(calls[1]).phone, (await api.listContacts({ search: "  ash " })).nextCursor]).toEqual(["+16465550177", "next-page"]);
    await rej(api.getContact("5e0c1a2b-7d3f-4c8a-9b1e-999999999999"),
      { ...NF, code: "NotFound", message: "We could not find that customer." });
    await rej(api.getContact("not-a-customer"), NF);
    expect([(await api.listResources()).length, (await api.listPipelines())[0]!.stages.map((s) => s.name)])
      .toEqual([1, ["Inquiry", "Consultation"]]);
    expectCalls([calls[2]!, calls[4]!, calls[5]!], [["GET", "/v1/crm/contacts?sort=name&search=ash&limit=50"],
      ["GET", "/v1/booking/resources"], ["GET", "/v1/crm/pipelines"]]);

    const paged = apiClient(Array.from({ length: MAX_PAGES + 5 }, (_, i) =>
      json(200, pageOf([dealRow(i + 1, { title: `Deal ${i * 100}` })], `after-${(i + 1) * 100}`, 100))));
    expect([await paged.api.listDeals({ pipelineId: PIPELINE_ID }), paged.calls.length])
      .toMatchObject([{ incomplete: true, loaded: MAX_PAGES }, MAX_PAGES]);
    expectCalls(paged.calls.slice(0, 2), [["GET", `/v1/crm/deals?pipelineId=${PIPELINE_ID}&limit=100`],
      ["GET", `/v1/crm/deals?pipelineId=${PIPELINE_ID}&limit=100&cursor=after-100`]]);
    const ctrl = new AbortController();
    let seen: AbortSignal | undefined;
    const abortApi = createHttpClient({ baseUrl: BASE, fetch: (_in, init) => {
      seen = init?.signal ?? undefined;
      return new Promise((_r, rj) => init?.signal?.addEventListener("abort", () => rj(new DOMException("Aborted", "AbortError"))));
    } });
    const read = abortApi.listContacts({ search: "ash" }, { signal: ctrl.signal });
    ctrl.abort();
    await rej(read, { name: "AbortError" });
    expect(seen).toBe(ctrl.signal);
  });
});

describe("http client: proxy, intake, booking mutations, stages, and plan", () => {
  it("uses /api without Authorization header and handles intake review", async () => {
    const item = { id: ITEM_ID, tenantId: TENANT_ID, kind: "booking_request", status: "possible_match", channel: "widget",
      pageId: "7c9e1b3d-5f7a-4b9c-8d1e-2f3a4b5c6d01", submitted: { name: "M. Okafor", email: "m@example.com", phone: null, notes: null },
      matchedContactIds: [CONTACT_ID], contactId: null, consent: { email: null, sms: null },
      booking: null, reviewedAt: null, createdAt: "2026-10-18T12:00:00.000Z" };
    const linked = { ...item, status: "linked", contactId: CONTACT_ID, reviewedAt: "2026-10-18T13:00:00.000Z" };
    const { api, calls } = httpClient([
      emptySlots(), json(200, pageOf([item])), json(200, act(linked)), json(200, act({ ...linked, status: "rejected", contactId: null })),
    ]);
    await api.getSlots({ resourceId: RESOURCE_ID, from: "2026-10-20T04:00:00.000Z", to: "2026-10-21T04:00:00.000Z" });
    expect(calls[0]!.rawUrl)
      .toBe(`/api/v1/booking/slots?resourceId=${RESOURCE_ID}&from=2026-10-20T04%3A00%3A00.000Z&to=2026-10-21T04%3A00%3A00.000Z`);
    expect(Object.keys(hdr(calls[0])).map((n) => n.toLowerCase())).not.toContain("authorization");
    expect((await api.listIntakeItems({ status: "possible_match" })).items).toHaveLength(1);
    await api.linkIntakeItem({ itemId: item.id, contactId: CONTACT_ID }, key());
    await api.rejectIntakeItem(item.id, key());
    expectCalls(calls.slice(1), [["GET", "/api/v1/intake/items?status=possible_match&limit=100"],
      ["POST", `/api/v1/intake/items/${item.id}/link`, { body: { contactId: CONTACT_ID } }],
      ["POST", `/api/v1/intake/items/${item.id}/reject`, { body: {} }]]);
  });

  it("handles booking cancel (B-29), customer link/unlink (BC-3..6), outcome (B-37..39), stages (C-32), and plan (PL-26/27)", async () => {
    const summary = bookingRow({ source: "owner", intakeItemId: null, outcome: null });
    const customer = { contactId: CONTACT_ID, name: "Ana Ruiz", status: "linked" };
    const linkRes = (revision: number, linked: boolean) => ({ bookingId: BOOKING_ID, customer: linked ? customer : null, revision });
    const cancelAns = act({ booking: bookingRow({ status: "cancelled" }), cancelledAt: "2026-10-18T13:00:00.000Z",
      reason: "Owner away", customerNotice: "queued" });
    const outAns = act({ booking: bookingRow({ startsAt: "2026-10-15T14:00:00.000Z", endsAt: "2026-10-15T14:30:00.000Z",
      occupiedStartsAt: "2026-10-15T14:00:00.000Z", occupiedEndsAt: "2026-10-15T14:30:00.000Z",
      createdAt: "2026-10-01T12:00:00.000Z" }), outcome: "completed", outcomeAt: "2026-10-18T13:00:00.000Z", changed: true });
    const stageAns = act({ id: PIPELINE_ID, name: "Sales", archivedStages: [], stages: [
      { id: STAGE_B, name: "Won", position: 1, outcome: "won" }, { id: STAGE_A, name: "Inquiry", position: 0, outcome: "open" }] });
    const { api, calls } = httpClient([
      json(200, cancelAns), conflict({ reason: "booking_over" }), json(200, pageOf([])),
      json(200, { ...summary, customer, customerRevision: 1 }), json(200, { ...summary, customer: null }),
      json(200, act(linkRes(1, true))), json(200, act(linkRes(2, false))), json(200, pageOf([])),
      conflict({ reason: "stale_revision", currentRevision: 4 }), json(200, outAns), conflict({ reason: "booking_not_started" }),
      conflict({ reason: "booking_cancelled" }), notFound(), json(201, stageAns), json(200, stageAns), json(200, stageAns),
      json(200, stageAns), json(200, stageAns), conflict({ reason: "stage_has_deals", dealCount: 2 }), notFound(),
    ]);
    expect(await api.cancelBooking({ bookingId: BOOKING_ID, reason: "Owner away", notifyCustomer: false }, K1))
      .toMatchObject({ customerNotice: "queued", booking: { status: "cancelled" } });
    await rej(api.cancelBooking({ bookingId: BOOKING_ID }, K1), { kind: "conflict", reason: "booking_over" });
    await api.listBookings({ status: "cancelled", limit: 10 });
    expect(await api.getBooking(BOOKING_ID)).toMatchObject({ customer, customerRevision: 1 });
    await rej(api.getBooking(BOOKING_ID), INVALID);
    expect([await api.linkBookingContact({ bookingId: BOOKING_ID, contactId: CONTACT_ID, expectedRevision: 0 }, K1),
      await api.unlinkBookingContact({ bookingId: BOOKING_ID, expectedRevision: 1 }, K1)]).toEqual([linkRes(1, true), linkRes(2, false)]);
    await api.listBookings({ contactId: CONTACT_ID });
    await rej(api.linkBookingContact({ bookingId: BOOKING_ID, contactId: CONTACT_ID, expectedRevision: 0 }, K1),
      { kind: "conflict", details: { reason: "stale_revision", currentRevision: 4 } });
    expect(await api.setBookingOutcome({ bookingId: BOOKING_ID, outcome: "completed" }, K1))
      .toMatchObject({ outcome: "completed", changed: true, booking: { id: BOOKING_ID } });
    for (const exp of [{ kind: "conflict", reason: "booking_not_started" }, { kind: "conflict", reason: "booking_cancelled" }, NF]) {
      await rej(api.setBookingOutcome({ bookingId: BOOKING_ID, outcome: "no_show" }, K1), exp);
    }
    expect((await api.createStage({ pipelineId: PIPELINE_ID, name: "Quote", outcome: "open" }, K1)).stages.map((s) => s.name))
      .toEqual(["Inquiry", "Won"]);
    await api.renameStage({ stageId: STAGE_A, name: "Enquiry" }, K1);
    await api.reorderStages({ pipelineId: PIPELINE_ID, stageIds: [STAGE_B, STAGE_A] }, K1);
    await api.archiveStage({ stageId: STAGE_A, moveDealsTo: STAGE_B }, K1);
    await api.restoreStage({ stageId: STAGE_A }, K1);
    await rej(api.archiveStage({ stageId: STAGE_A, moveDealsTo: null }, K1), { kind: "conflict", reason: "stage_has_deals" });
    await api.getBillingPlan().catch(() => undefined);
    expectCalls([0, 1, 2, 3, 5, 6, 7, 9, 13, 14, 15, 16, 17, 19].map((i) => calls[i]!), [
      ["POST", `${BK}/cancel`, { key: K1.idempotencyKey, body: { reason: "Owner away", notifyCustomer: false } }],
      ["POST", `${BK}/cancel`, { body: {} }], ["GET", "/api/v1/booking/bookings?status=cancelled&limit=10"], ["GET", BK],
      ["POST", `${BK}/contact/link`, { key: K1.idempotencyKey, body: { contactId: CONTACT_ID, expectedRevision: 0 } }],
      ["POST", `${BK}/contact/unlink`, { body: { expectedRevision: 1 } }],
      ["GET", `/api/v1/booking/bookings?contactId=${CONTACT_ID}&limit=100`],
      ["POST", `${BK}/outcome`, { key: K1.idempotencyKey, body: { outcome: "completed" } }],
      ["POST", `/api/v1/crm/pipelines/${PIPELINE_ID}/stages`, { key: K1.idempotencyKey, body: { name: "Quote", outcome: "open" } }],
      ["POST", `${SA}/rename`, { body: { name: "Enquiry" } }],
      ["POST", `/api/v1/crm/pipelines/${PIPELINE_ID}/stages/order`, { body: { stageIds: [STAGE_B, STAGE_A] } }],
      ["POST", `${SA}/archive`, { body: { moveDealsTo: STAGE_B } }], ["POST", `${SA}/restore`, { body: {} }],
      ["GET", "/api/v1/billing/plan?features=1&free=1"],
    ]);
    expect([PLAN_IDLE_REFRESH_MS <= 60_000, planReadBehavior(),
      planReadBehavior().refetchInterval({ state: { data: undefined } }),
      planReadBehavior({ poll: true }).refetchInterval({ state: { data: { status: "none" } as never } })]).toMatchObject([
      true, { staleTime: 0, refetchOnWindowFocus: true }, PLAN_IDLE_REFRESH_MS, PLAN_POLL_MS]);
  });
});

describe("http client: tester codes (PL-29)", () => {
  it("sends the normalized code once under its key and says why one is refused", async () => {
    const result = { plan: "solo", grantedUntil: "2027-01-31T00:00:00.000Z" };
    const { api, calls } = httpClient([json(201, act(result)), ...["tester_code_invalid", "tester_code_used", "plan_not_free", "checkout_open"]
      .map((reason) => conflict({ reason }))]);
    expect(await api.redeemTesterCode({ code: "ABCDEFGHJKLMNPQR" }, K1)).toEqual(result);
    expectCalls(calls, [["POST", "/api/v1/billing/plan/tester-code", { key: K1.idempotencyKey, body: { code: "ABCDEFGHJKLMNPQR" } }]]);
    for (const message of [/does not work for your account/, /already used a tester code/, /for a business with no plan/, /checkout is already open/])
      await rej(api.redeemTesterCode({ code: "ABCDEFGHJKLMNPQR" }, K1), { kind: "conflict", message: expect.stringMatching(message) });
  });
});

describe("http client: inbox (I-8), home (H-1), deal details (H-3), and reads past 2,000 rows", () => {
  it("pages/reads threads, drafts/approves/discards, checks reply conflicts, results, and deal details", async () => {
    const [REPLY, other] = ["e7f9a1b3-5c7d-4e9f-8a1b-000000000001", "0b5a7f2e-3c1d-4e8f-9a6b-1c2d3e4f5a6b"];
    const summary = { id: `c_${CONTACT_ID}`, kind: "customer", contactId: CONTACT_ID, intakeItemId: null, name: "Maren Ashby",
      email: "maren.ashby@example.com", preview: "Can we move it?", lastActivityAt: "2026-10-20T12:00:00.000Z",
      needsReply: true, needsReview: false, drafts: 1 };
    const reply = { id: REPLY, tenantId: TENANT_ID, contactId: CONTACT_ID, channel: "email", subject: "Your visit",
      body: "See you then.", status: "draft", draftedBy: { userId: USER_ID, email: "owner@example.com" },
      createdAt: "2026-10-20T12:05:00.000Z", approvedBy: null, approvedAt: null, discardedAt: null, settledAt: null, deliveryReason: null };
    const detail = { ...summary, phone: "+12125550142", olderEntries: false, entries: [
      { type: "request", id: ITEM_ID, at: "2026-10-20T12:00:00.000Z", channel: "widget", status: "linked", name: "M. Ashby",
        notes: "Can we move it?", booking: { id: "b8c2d4e6-1a3f-4b5c-9d7e-000000000001", resourceId: "0b7e5c1a-9d2f-4a3b-8c6d-1e2f3a4b5c61",
          startsAt: "2026-10-22T14:00:00.000Z", endsAt: "2026-10-22T14:45:00.000Z" } }, { type: "reply", at: reply.createdAt, reply }] };
    const results = { zone: NY, weekStart: "monday", thisWeek: { from: "2026-10-19T04:00:00.000Z", to: "2026-10-26T04:00:00.000Z" },
      lastWeek: { from: "2026-10-12T04:00:00.000Z", to: "2026-10-13T16:00:00.000Z" },
      leads: { thisWeek: 2, lastWeek: 1, bySource: [{ source: "website", thisWeek: 1, lastWeek: 0 },
        { source: "manual", thisWeek: 1, lastWeek: 1 }] },
      bookings: { thisWeek: 3, lastWeek: 2, bySource: [{ source: "website", thisWeek: 2, lastWeek: 1 },
        { source: "owner", thisWeek: 1, lastWeek: 1 }] },
      wonDeals: { thisWeek: 1, lastWeek: 0 },
      revenue: [{ currency: "USD", thisWeek: 640000, lastWeek: 0, bySource: [{ source: "walk_in", thisWeek: 640000, lastWeek: 0 }] }] };
    const value = { amountMinor: 310000, currency: "USD" };
    const deal = dealRow(1, { id: DEAL_ID, title: "Signet ring", revision: 4, value, leadSource: "website" });
    const change = { dealId: DEAL_ID, expectedRevision: 3, value, leadSource: "website" as const };
    const draftBody = { contactId: CONTACT_ID, subject: "Your visit", body: "See you then." };
    const { api, calls } = httpClient([
      json(200, pageOf([summary], "abc_1", 30)), json(200, pageOf([summary], null, 30)), json(200, detail),
      json(200, { ...detail, entries: [{ type: "note", at: "x" }] }), notFound(), json(201, act(reply)),
      json(200, act({ ...reply, status: "approved", approvedBy: { userId: USER_ID, email: null },
        approvedAt: "2026-10-20T12:06:00.000Z" })),
      json(200, act({ ...reply, status: "discarded", discardedAt: "2026-10-20T12:07:00.000Z" })),
      conflict({ reason: "not_draft", status: "approved" }), conflict({ reason: "no_email" }),
      conflict({ reason: "approved_by_other", approvedBy: other }), json(200, results), forbidden(),
      json(200, act(deal)), conflict({ reason: "stale_revision", currentRevision: 5 })]);
    expect([await api.listThreads(), await api.listThreads({ cursor: "abc_1" }),
      (await api.getThread(`c_${CONTACT_ID}`)).entries.map((e) => e.type)])
      .toEqual([{ items: [summary], nextCursor: "abc_1" }, { items: [summary], nextCursor: null }, ["request", "reply"]]);
    await rej(api.getThread(`c_${CONTACT_ID}`), INVALID); await rej(api.getThread("../x"), NF);
    await rej(api.getThread(`v_${ITEM_ID}`), { ...NF, message: /could not find that conversation/ });
    expect([await api.draftReply(draftBody, ikey(1)), (await api.approveReply(REPLY, ikey(2))).status,
      (await api.discardReply(REPLY, ikey(3))).status]).toEqual([reply, "approved", "discarded"]);
    await expect(api.approveReply(REPLY, { idempotencyKey: "" })).rejects.toBeInstanceOf(TypeError);
    await rej(api.approveReply(REPLY, ikey(4)), { kind: "conflict", reason: "not_draft", details: { status: "approved" },
      message: "This reply is no longer a draft. Someone approved or discarded it first." });
    await rej(api.approveReply(REPLY, ikey(5)), { kind: "conflict", reason: "no_email", message: /no email address/ });
    const fin = await errOf(api.approveReply(REPLY, ikey(6)));
    expect(isReplyConflict(fin)).toBe(true);
    expect(fin).toMatchObject({ kind: "conflict", reason: "approved_by_other", details: { approvedBy: other },
      message: "Another owner already approved this reply. They finish sending it, or revoke their approval first." });
    expect(await api.getResults({ zone: NY, weekStart: "monday" })).toEqual(results);
    await rej(api.getResults({ zone: "UTC", weekStart: "sunday" }), { ...FB, status: 403 });
    expect(await api.setDealDetails(change, ikey(6))).toEqual(deal);
    await rej(api.setDealDetails({ ...change, value: null, leadSource: null }, ikey(7)),
      { reason: "stale_revision", details: { currentRevision: 5 } });
    expectCalls([0, 1, 2, 5, 6, 7, 11, 12, 13, 14].map((i) => calls[i]!), [
      ["GET", "/api/v1/inbox/threads?limit=30", { cache: "no-store" }],
      ["GET", "/api/v1/inbox/threads?limit=30&cursor=abc_1", { cache: "no-store" }],
      ["GET", `/api/v1/inbox/threads/c_${CONTACT_ID}`],
      ["POST", "/api/v1/inbox/replies", { key: ikey(1).idempotencyKey, body: draftBody }],
      ["POST", `/api/v1/inbox/replies/${REPLY}/approve`, { body: {} }], ["POST", `/api/v1/inbox/replies/${REPLY}/discard`, { body: {} }],
      ["GET", "/api/v1/home/results?zone=America%2FNew_York&weekStart=monday"], ["GET", "/api/v1/home/results?zone=UTC&weekStart=sunday"],
      ["POST", `/api/v1/crm/deals/${DEAL_ID}/details`, { body: { expectedRevision: 3, value, leadSource: "website" } }],
      ["POST", `/api/v1/crm/deals/${DEAL_ID}/details`, { body: { expectedRevision: 3, value: null, leadSource: null } }]]);
  });

  it("reads the briefing in a zone, refuses a line whose text and count differ, and opens it by its asOf (H-9..H-11)", async () => {
    const briefing: HomeBriefing = { asOf: "2026-10-20T13:00:00.000Z", zone: NY, since: "2026-10-19T13:00:00.000Z", opened: false,
      lines: [briefingLine("approvals", 3)], setup: null };
    const wrong = { ...briefing, lines: [{ ...briefing.lines[0]!, count: 4 }] };
    const openedAs = { openedAt: briefing.asOf, since: briefing.since };
    const { api, calls } = httpClient([json(200, briefing), json(200, wrong), json(201, act(openedAs))]);
    expect(await api.getBriefing(NY)).toEqual(briefing);
    await rej(api.getBriefing(NY), INVALID);
    expect(await api.openBriefing({ asOf: briefing.asOf }, ikey(1))).toEqual(openedAs);
    expectCalls(calls, [["GET", "/api/v1/home/briefing?zone=America%2FNew_York", { cache: "no-store" }],
      ["GET", "/api/v1/home/briefing?zone=America%2FNew_York"],
      ["POST", "/api/v1/home/briefing/open", { key: ikey(1).idempotencyKey, body: { asOf: briefing.asOf } }]]);
  });

  it("explains an order reply that cannot go to the customer's new address, and each reason a store cannot be asked (C-33)", async () => {
    const REPLY = "5c0b9d1e-2f3a-4b4c-8d5e-6f7a8b9c0d1e", reasons = ["order_reply_address", "store_not_connected", "store_needs_reconnect", "order_access_denied"];
    const { api } = httpClient(reasons.map((reason) => conflict({ reason })));
    const got = [];
    for (const [i] of reasons.entries()) got[i] = await errOf(api.approveReply(REPLY, ikey(i + 1)));
    expect(got.map((e) => [e.message, isReplyConflict(e)])).toEqual([
      ["This reply can go only to the address the order was placed from. The customer has a different address now."
        + " For a new reply, the order must be looked up again.", true],
      ["No store is connected, so we cannot look up orders.", false],
      ["Your store needs to be connected again before we can look up orders.", false],
      ["Your store does not let us check who placed an order.", false]]);
  });

  it("filters/pages bookings, contacts, and deals past 2,000 rows (W4/W8)", async () => {
    const [RES, HOUR] = ["0b7e5c1a-9d2f-4a3b-8c6d-1e2f3a4b5c61", 3_600_000];
    type Row = Record<string, unknown>;
    const fakeApi = (data: { bookings?: Row[]; contacts?: Row[]; deals?: Row[] }) => {
      const requests: URL[] = [];
      const page = (rows: Row[], url: URL) => {
        const [limit, start] = [Number(url.searchParams.get("limit") ?? 50), Number(url.searchParams.get("cursor") ?? 0)];
        return json(200, pageOf(rows.slice(start, start + limit), start + limit < rows.length ? String(start + limit) : null, limit));
      };
      return { requests, api: createHttpClient({ baseUrl: "https://api.example.test", fetch: async (input) => {
        const url = new URL(String(input)), q = url.searchParams; requests.push(url);
        if (url.pathname === "/v1/booking/bookings") {
          const [f, t] = [q.get("from"), q.get("to")];
          return page((data.bookings ?? []).filter((r) => (!f || String(r.endsAt) > f) && (!t || String(r.startsAt) < t)), url);
        }
      const one = url.pathname.match(/^\/v1\/crm\/contacts\/(.+)$/), q1 = one ? (data.contacts ?? []).find((r) => r.id === one[1]) : 0;
      if (one) return q1 ? json(200, q1) : notFound();
        if (url.pathname === "/v1/crm/contacts") {
          const [s, ids] = [q.get("search")?.toLowerCase(), q.get("ids")?.split(",")];
          return page((data.contacts ?? []).filter((r) =>
            (!s || String(r.displayName).toLowerCase().includes(s)) && (!ids || ids.includes(String(r.id)))), url);
        }
        return url.pathname === "/v1/crm/deals"
          ? page((data.deals ?? []).filter((r) => !q.get("contactId") || r.contactId === q.get("contactId")), url) : notFound();
      } }) };
    };
    const mkB = (n: number, s: string, e = new Date(Date.parse(s) + HOUR).toISOString()) => bookingRow({
      id: uid(n, "b8c2d4e6-7d3f-4c8a-9b1e"), resourceId: RES, startsAt: s, endsAt: e, occupiedStartsAt: s, occupiedEndsAt: e,
      createdAt: "2026-01-01T00:00:00.000Z", source: "owner", intakeItemId: null, customer: null, outcome: null });
    const mkC = (n: number, name: string) => contactRow(n, name, { phone: "+16465550100" });
    const start = Date.parse("2026-01-01T00:00:00.000Z"), monday = Date.parse("2026-10-19T13:00:00.000Z");
    const dayApi = fakeApi({ bookings: [...Array.from({ length: 2_001 }, (_, n) =>
      mkB(n, new Date(start + n * HOUR).toISOString())), mkB(9_999, "2026-10-20T15:00:00.000Z")] });
    const day = await dayApi.api.listBookings({ resourceId: RES, from: "2026-10-20T04:00:00.000Z", to: "2026-10-21T04:00:00.000Z" });
    const wkApi = fakeApi({ bookings: Array.from({ length: 150 }, (_, n) =>
      mkB(n, new Date(monday + (n % 7) * 24 * HOUR + Math.floor(n / 7) * 1_000).toISOString())) });
    const list = await wkApi.api.listBookings(weekStripQuery("2026-10-19", NY));
    const cApi = fakeApi({ contacts: [...Array.from({ length: 2_500 }, (_, n) => mkC(n, `Customer ${n}`)), mkC(9_999, "Zelda Quist")] });
    const found = await cApi.api.listContacts({ search: "zelda" });
    const first = await cApi.api.listContacts(), second = await cApi.api.listContacts({ cursor: first.nextCursor! });
    const [mine, other] = [uid(1, "5e0c1a2b-7d3f-4c8a-9b1e"), uid(2, "5e0c1a2b-7d3f-4c8a-9b1e")];
    const dApi = fakeApi({ deals: [...Array.from({ length: 2_100 }, (_, n) => dealRow(n, { contactId: other })),
      dealRow(9_999, { contactId: mine })] });
    expect([day.items.map((i) => i.startsAt), day.incomplete, dayApi.requests.length,
      dayApi.requests[0]!.searchParams.get("from"), dayApi.requests[0]!.searchParams.get("to"),
      list.items.length, list.incomplete, wkApi.requests.length, found.items.map((i) => i.displayName), found.nextCursor,
      cApi.requests[0]!.searchParams.get("search"), cApi.requests[0]!.searchParams.get("sort"),
      first.items.length, first.nextCursor, second.items[0]?.displayName, cApi.requests[2]!.searchParams.get("cursor"),
      cApi.requests[2]!.searchParams.has("offset"), (await cApi.api.getContact(uid(9_999, "5e0c1a2b-7d3f-4c8a-9b1e"))).displayName,
      (await dApi.api.listDeals({ contactId: mine })).items.map((d) => d.title), dApi.requests.length,
      dApi.requests[0]!.searchParams.get("contactId")]).toEqual([["2026-10-20T15:00:00.000Z"], false, 1,
      "2026-10-20T04:00:00.000Z", "2026-10-21T04:00:00.000Z", 150, false, 2, ["Zelda Quist"], null, "zelda", "name",
      50, "50", "Customer 50", "50", false, "Zelda Quist", ["Deal 9999"], 1, mine]);
    await rej(cApi.api.getContact(uid(123_456, "5e0c1a2b-7d3f-4c8a-9b1e")), { ...NF, code: "NotFound" });
    expect(cApi.requests).toHaveLength(5);
  });
});
