// F1 booking.create (B-17..B-23). Shared transaction helpers for booking actions.
import {
  bookingInstantSchema, bookingResourceSchema, Conflict, createBookingCommandSchema,
  createBookingOutputSchema, NotFound, TenantDenied, ValidationFailed,
  type BookingRecord, type CreateBooking, type Target,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import type { ActionHandler } from "../actions/dispatch.js";
import { actionHandler, all, dispatchWith, hasRow, lockScoped, one, rowOwned } from "../crm/rows.js";
import { compileRules, evaluateSlots, type Span } from "./slots.js";
import { MINUTE_MS } from "./time-zone.js";

const ACTION_TYPE = "booking.create";
export const currentTenant = async (tx: Transaction): Promise<string | undefined> =>
  (await one<{ tenant_id: string }>(tx,
    "SELECT tenant_id FROM tenants WHERE tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid"))?.tenant_id;
/** B-21: shared per-resource lock, taken after the dispatcher's idempotency lock. */
export const lockResource = (tx: Transaction, tenantId: string, resourceId: string) =>
  lockScoped(tx, "booking-resource", tenantId, resourceId);

/** Shared target check for booking actions; foreign IDs read as missing where required. */
export const bookingTarget = (action: string, mode: "unused" | "exists" | "website"): ActionHandler["resolveTarget"] =>
  async (tx, target): Promise<Target | null> => {
    if (target.type !== "booking") throw new ValidationFailed(`${action} requires a booking target`);
    const tenantId = await currentTenant(tx);
    if (!tenantId || tenantId !== target.tenantId) {
      if (mode === "website") throw new NotFound();
      return null;
    }
    if (mode === "unused") await assertBookingIdUnused(tx, tenantId, target.id);
    else {
      const extra = mode === "website" ? " AND source='website'" : "";
      if (!(await rowOwned(tx, `SELECT 1 FROM bookings WHERE tenant_id=$1 AND id=$2${extra}`, [tenantId, target.id])))
        throw new NotFound();
    }
    return { tenantId, type: "booking", id: target.id };
  };

/** Lock resource before row FOR UPDATE (same lock order across cancel, outcome, reschedule). */
export async function lockedBooking<Row extends object>(
  tx: Transaction, tenantId: string, bookingId: string, columns: string,
): Promise<Row> {
  const found = await one<{ resource_id: string }>(tx,
    "SELECT resource_id FROM bookings WHERE tenant_id=$1 AND id=$2", [tenantId, bookingId]);
  if (!found) throw new NotFound();
  await lockResource(tx, tenantId, found.resource_id);
  const row = await one<Row>(tx, `SELECT ${columns} FROM bookings WHERE tenant_id=$1 AND id=$2 FOR UPDATE`, [tenantId, bookingId]);
  if (!row) throw new NotFound();
  return row;
}

/** A derived instant the booking schema accepts (B-3: UTC years 0001..9999). */
export const isSupportedInstant = (instant: number): boolean => {
  const d = new Date(instant);
  return Number.isFinite(d.getTime()) && bookingInstantSchema.safeParse(d.toISOString()).success;
};
export async function assertBookingIdUnused(tx: Transaction, tenantId: string, bookingId: string): Promise<void> {
  if (await hasRow(tx, "SELECT 1 FROM bookings WHERE tenant_id=$1 AND id=$2", [tenantId, bookingId]))
    throw new Conflict("Booking ID is already in use", { reason: "id_in_use" });
}

export async function loadResource(tx: Transaction, tenantId: string, resourceId: string) {
  const r = await one<Record<string, unknown>>(tx,
    `SELECT tenant_id, id, time_zone, weekly, overrides, slot_length_minutes, slot_step_minutes,
       buffer_before_minutes, buffer_after_minutes, minimum_notice_minutes, booking_horizon_minutes
     FROM booking_resources WHERE tenant_id=$1 AND id=$2`, [tenantId, resourceId]);
  if (!r) throw new TenantDenied("Booking resource is not owned by this tenant");
  const parsed = bookingResourceSchema.safeParse({
    tenantId: r.tenant_id, id: r.id, timeZone: r.time_zone, weekly: r.weekly, overrides: r.overrides,
    slotLengthMinutes: r.slot_length_minutes, slotStepMinutes: r.slot_step_minutes,
    bufferBeforeMinutes: r.buffer_before_minutes, bufferAfterMinutes: r.buffer_after_minutes,
    minimumNoticeMinutes: r.minimum_notice_minutes, bookingHorizonMinutes: r.booking_horizon_minutes,
  });
  if (!parsed.success) throw new ValidationFailed(`Stored booking resource ${resourceId} is invalid: ${parsed.error.message}`);
  return parsed.data;
}

const clipSql = (tbl: string, s: string, e: string, extra = "") =>
  `SELECT floor(extract(epoch FROM greatest(${s}, $3::timestamptz)) * 1000)::bigint AS start_ms,
          ceil(extract(epoch FROM least(${e}, $4::timestamptz)) * 1000)::bigint AS end_ms
     FROM ${tbl} WHERE tenant_id=$1 AND resource_id=$2${extra}
      AND tstzrange(${s}, ${e}, '[)') && tstzrange($3::timestamptz, $4::timestamptz, '[)')`;

/** Busy spans intersecting [from,to) at full timestamptz precision, clipped to whole ms (B-13/B-15/B-32). */
export const loadBusy = async (tx: Transaction, tenantId: string, resourceId: string, from: number, to: number): Promise<Span[]> =>
  (await all<{ start_ms: string; end_ms: string }>(tx,
    `${clipSql("bookings", "occupied_starts_at", "occupied_ends_at", " AND status = 'confirmed'")}
     UNION ALL ${clipSql("booking_external_blocks", "starts_at", "ends_at")}`,
    [tenantId, resourceId, new Date(from).toISOString(), new Date(to).toISOString()]))
    .map((r) => ({ start: Number(r.start_ms), end: Number(r.end_ms) }));

export type BookingOrigin = { source: "owner" } | { source: "website"; intakeItemId: string; rescheduledFrom?: string };

/** B-19/B-21/B-22: lock resource and recheck slot before identity-dependent work. */
export async function checkBookingSlot(
  tx: Transaction, tenantId: string, request: { bookingId: string; resourceId: string; startsAt: string }, now: Date,
): Promise<BookingRecord> {
  const { bookingId, resourceId, startsAt } = request;
  await lockResource(tx, tenantId, resourceId);
  const resource = await loadResource(tx, tenantId, resourceId);
  await assertBookingIdUnused(tx, tenantId, bookingId);
  const rules = compileRules(resource), start = Date.parse(startsAt);
  const end = start + rules.slotLengthMinutes * MINUTE_MS;
  const occStart = start - rules.bufferBeforeMinutes * MINUTE_MS, occEnd = end + rules.bufferAfterMinutes * MINUTE_MS;
  for (const bound of [start, end, occStart, occEnd])
    if (!isSupportedInstant(bound)) throw new ValidationFailed("Booking interval leaves the supported instant range");
  if (!evaluateSlots(rules, start, end, await loadBusy(tx, tenantId, resourceId, occStart, occEnd), now.getTime()).includes(start))
    throw new Conflict("Requested slot is unavailable", { reason: "slot_unavailable" });
  return {
    id: bookingId, tenantId, resourceId: resource.id,
    startsAt: new Date(start).toISOString(), endsAt: new Date(end).toISOString(),
    occupiedStartsAt: new Date(occStart).toISOString(), occupiedEndsAt: new Date(occEnd).toISOString(),
    bufferBeforeMinutes: rules.bufferBeforeMinutes, bufferAfterMinutes: rules.bufferAfterMinutes,
    status: "confirmed", createdAt: now.toISOString(),
  };
}

/** Insert a booking approved by checkBookingSlot (B-20 exclusion constraint guards races). */
export async function insertBooking(
  tx: Transaction, r: BookingRecord, origin: BookingOrigin = { source: "owner" },
): Promise<BookingRecord> {
  await tx.query(
    `INSERT INTO bookings (tenant_id, id, resource_id, starts_at, ends_at, occupied_starts_at, occupied_ends_at,
       buffer_before_minutes, buffer_after_minutes, status, created_at, source, intake_item_id, rescheduled_from)
     VALUES ($1,$2,$3,$4::timestamptz,$5::timestamptz,$6::timestamptz,$7::timestamptz,$8,$9,'confirmed',
       $10::timestamptz,$11,$12,$13)`,
    [r.tenantId, r.id, r.resourceId, r.startsAt, r.endsAt, r.occupiedStartsAt, r.occupiedEndsAt,
      r.bufferBeforeMinutes, r.bufferAfterMinutes, r.createdAt, origin.source,
      origin.source === "website" ? origin.intakeItemId : null,
      origin.source === "website" ? origin.rescheduledFrom ?? null : null]);
  return r;
}

export const insertCheckedBooking = async (
  tx: Transaction, tenantId: string, request: { bookingId: string; resourceId: string; startsAt: string },
  now: Date, origin: BookingOrigin = { source: "owner" },
): Promise<BookingRecord> => insertBooking(tx, await checkBookingSlot(tx, tenantId, request, now), origin);

export const createBookingHandler = actionHandler(bookingTarget(ACTION_TYPE, "unused"), createBookingCommandSchema,
  async ({ tx, binding, now, payload: { bookingId, resourceId, startsAt } }) =>
    ({ result: { ...(await insertCheckedBooking(tx, binding.tenantId, { bookingId, resourceId, startsAt }, now)) } }));
export const bookingHandlers: Readonly<Record<string, ActionHandler>> = Object.freeze({ [ACTION_TYPE]: createBookingHandler });
export const createBooking: CreateBooking = dispatchWith(createBookingCommandSchema, createBookingOutputSchema);
