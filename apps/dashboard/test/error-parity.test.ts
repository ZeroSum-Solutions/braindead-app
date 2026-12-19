// Parity between demo adapter errors and live HTTP client errors built from core's mapError.
import { describe, expect, it } from "vitest";
import {
  ActionError, Conflict, IdempotencyConflict, NotFound, TenantDenied, slotsQuerySchema,
  upsertContactRequestSchema, type ApiErrorCode,
} from "@zs/contracts";
import { DatabaseUnavailable, mapError, validationError } from "@zs/core";
import { DEMO_PIPELINE, SHOWROOM_ID } from "../src/lib/api/demo/seed";
import { API_ERRORS, ApiError, demoErrorBody } from "../src/lib/api/errors";
import { toUpsertContactRequest, type NewContact } from "../src/lib/api/types";
import { errOf, httpClient, json, makeDemo, mkKeys, NY } from "./fixture-kit";

const [NOW, UNKNOWN, key] = [new Date("2026-10-18T13:00:00.000Z"), "0b7e5c1a-9d2f-4a3b-8c6d-1e2f3a4b5c99", mkKeys("parity")];
const week = { from: "2026-10-19T04:00:00.000Z", to: "2026-10-26T04:00:00.000Z", zone: NY };
const demo = () => makeDemo(NOW);
async function liveError(thrown: unknown): Promise<ApiError> {
  const { status, body } = mapError(thrown);
  return errOf(httpClient([json(status, body)], { baseUrl: "https://api.example.test", token: "token" }).api.listResources());
}
const view = (e: unknown) => {
  if (!(e instanceof ApiError)) throw e;
  return { kind: e.kind, status: e.status, code: e.code, details: e.details, message: e.message };
};
const expectSame = async (call: Promise<unknown>, thrown: unknown) =>
  expect(view(await errOf(call))).toEqual(view(await liveError(thrown)));

describe("error bodies match the API", () => {
  it.each<[ApiErrorCode, unknown]>([
    ["ValidationFailed", new ActionError("ValidationFailed", "handler text", { issues: [{ path: "email", message: "x" }] })],
    ["Forbidden", new TenantDenied()], ["NotFound", new NotFound("Booking resource not found")],
    ["Conflict", new Conflict("Requested slot is unavailable", { reason: "slot_unavailable" })],
    ["Internal", new Error("boom")], ["Unavailable", new DatabaseUnavailable("busy")],
  ])("%s carries core's fixed message and status", (code, thrown) => {
    const mapped = mapError(thrown);
    expect([mapped.status, mapped.body]).toEqual([API_ERRORS[code].status, demoErrorBody(code, mapped.body.error.details)]);
  });

  it.each<[string, NewContact]>([
    ["no identity", { displayName: "No details", email: null, phone: null }],
    ["a bad email", { displayName: null, email: "not-an-email", phone: null }],
    ["a bad phone", { displayName: null, email: null, phone: "555" }],
  ])("refuses a contact with %s with contract issues", async (_l, input) => {
    const issues = upsertContactRequestSchema.safeParse(toUpsertContactRequest(input)).error!.issues;
    await expectSame(demo().createOrFindContact(input, key()), validationError("Invalid body", issues));
  });

  it("matches TenantDenied, invalid query, plain contact error, conflicts, and allowlist fallback", async () => {
    for (const call of [demo().getSlots({ resourceId: UNKNOWN, ...week }),
      demo().createBooking({ resourceId: UNKNOWN, startsAt: "2026-10-20T14:00:00.000Z" }, key()),
      demo().rejectIntakeItem(UNKNOWN, key()),
      demo().moveDealStage({ dealId: UNKNOWN, pipelineId: DEMO_PIPELINE.id, stageId: DEMO_PIPELINE.stages[1]!.id, expectedRevision: 1 },
        key())]) await expectSame(call, new TenantDenied());
    const badRange = { resourceId: SHOWROOM_ID, from: week.to, to: week.from, zone: week.zone };
    await expectSame(demo().getSlots(badRange), validationError("Invalid query", slotsQuerySchema.safeParse(badRange).error!.issues));
    expect((await errOf(demo().createOrFindContact({ displayName: "No details", email: null, phone: null }, key()))).message)
      .toBe("Add an email or a phone number.");
    const api = demo(), [item] = (await api.listIntakeItems({ status: "possible_match" })).items;
    await api.rejectIntakeItem(item!.id, key());
    await expectSame(api.linkIntakeItem({ itemId: item!.id, contactId: item!.matchedContactIds[0]! }, key()),
      new Conflict("The intake item was already reviewed", { reason: "already_reviewed" }));
    const { slots } = await api.getSlots({ resourceId: SHOWROOM_ID, ...week });
    api.bookAsSomeoneElse(SHOWROOM_ID, slots[0]!.startsAt);
    await expectSame(api.createBooking({ resourceId: SHOWROOM_ID, startsAt: slots[0]!.startsAt }, key()),
      new Conflict("conflicting key value violates exclusion constraint", { postgresCode: "23P01", constraint: "bookings_no_overlap" }));
    await api.createBooking({ resourceId: SHOWROOM_ID, startsAt: slots[1]!.startsAt }, { idempotencyKey: "k" });
    await expectSame(api.createBooking({ resourceId: SHOWROOM_ID, startsAt: slots[2]!.startsAt }, { idempotencyKey: "k" }),
      new IdempotencyConflict());
    const [deal] = (await api.listDeals()).items, current = api.editDealElsewhere(deal!.id);
    await expectSame(api.moveDealStage({ dealId: deal!.id, pipelineId: DEMO_PIPELINE.id,
      stageId: DEMO_PIPELINE.stages[1]!.id, expectedRevision: deal!.revision }, key()),
    new Conflict("The deal revision changed", { reason: "stale_revision", currentRevision: current.revision }));
    expect(await liveError(new Conflict("x", { reason: "some_internal_reason" })))
      .toMatchObject({ kind: "conflict", reason: "conflict", message: "Something changed while you were working." });
  });
});
