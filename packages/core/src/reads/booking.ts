// M1 tenant-scoped booking reads (runs inside ScopedDatabase.tenant RLS).
import {
  NotFound, ValidationFailed,
  type BookingDetail, type BookingPage, type BookingRecord, type BookingSummary, type IntakeStatus,
  type ListBookingsQuery, type ResourceSummary, type SlotsQuery, type SlotsResponse,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { isSupportedInstant, loadBusy, loadResource } from "../booking/create.js";
import { compileRules, evaluateSlots } from "../booking/slots.js";
import { MINUTE_MS, offsetAt } from "../booking/time-zone.js";
import { all, one } from "../crm/rows.js";
import { cursorAfter, decodeCursor, microsToTimestamp, pageWithCursor, timestampToMicros } from "./cursor.js";

export interface BookingRow {
  id: string; tenant_id: string; resource_id: string; starts_at: Date; ends_at: Date;
  occupied_starts_at: Date; occupied_ends_at: Date; buffer_before_minutes: number; buffer_after_minutes: number;
  status: "confirmed" | "cancelled"; created_at: Date;
}
interface SummaryRow extends BookingRow {
  source: "owner" | "website"; intake_item_id: string | null; intake_status: IntakeStatus;
  outcome: "completed" | "no_show" | null; cancelled_at?: Date | null; cancel_reason?: string | null;
  outcome_set_at?: Date | null; customer_contact_id: string | null; customer_name: string | null;
  link_contact_id: string | null; link_name: string | null; link_revision: number | null;
}
export interface JoinedBookingCols {
  booking_id: string | null; booking_resource_id: string | null;
  booking_starts_at: Date | null; booking_ends_at: Date | null;
}
export const joinedBooking = (r: JoinedBookingCols) =>
  r.booking_id && r.booking_resource_id && r.booking_starts_at && r.booking_ends_at
    ? { id: r.booking_id, resourceId: r.booking_resource_id,
      startsAt: r.booking_starts_at.toISOString(), endsAt: r.booking_ends_at.toISOString() } : null;

export const baseBookingCols = `id, tenant_id, resource_id, starts_at, ends_at, occupied_starts_at,
  occupied_ends_at, buffer_before_minutes, buffer_after_minutes, status, created_at`;
export const bookingColumns = `${baseBookingCols}, source, intake_item_id, outcome`;

export const bookingRecord = (r: BookingRow): BookingRecord => ({
  id: r.id, tenantId: r.tenant_id, resourceId: r.resource_id,
  startsAt: r.starts_at.toISOString(), endsAt: r.ends_at.toISOString(),
  occupiedStartsAt: r.occupied_starts_at.toISOString(), occupiedEndsAt: r.occupied_ends_at.toISOString(),
  bufferBeforeMinutes: r.buffer_before_minutes, bufferAfterMinutes: r.buffer_after_minutes,
  status: r.status, createdAt: r.created_at.toISOString(),
});
/** P-12 / BC-6 / B-47: attach customer summary; omit outcome key when unmarked. */
const bookingSummary = (r: SummaryRow): BookingSummary => ({
  ...bookingRecord(r), source: r.source, intakeItemId: r.intake_item_id,
  ...(r.outcome ? { outcome: r.outcome } : {}),
  customer: r.intake_item_id !== null ? { contactId: r.customer_contact_id, name: r.customer_name, status: r.intake_status }
    : r.link_contact_id !== null ? { contactId: r.link_contact_id, name: r.link_name, status: "linked" } : null,
});

const withCustomers = (hits: string) => `SELECT b.*, i.status AS intake_status, i.contact_id AS customer_contact_id,
    coalesce(c.display_name, i.submitted_name) AS customer_name,
    l.contact_id AS link_contact_id, lc.display_name AS link_name, l.revision AS link_revision
  FROM (${hits}) b
  LEFT JOIN intake_items i ON i.tenant_id = b.tenant_id AND i.id = b.intake_item_id
  LEFT JOIN crm_contacts c ON c.tenant_id = i.tenant_id AND c.id = i.contact_id
  LEFT JOIN booking_contacts l ON l.tenant_id = b.tenant_id AND l.booking_id = b.id
  LEFT JOIN crm_contacts lc ON lc.tenant_id = l.tenant_id AND lc.id = l.contact_id
  ORDER BY b.starts_at, b.id`;

export async function getBooking(tx: Transaction, tenantId: string, id: string): Promise<BookingDetail> {
  const row = await one<SummaryRow>(tx, withCustomers(
    `SELECT ${bookingColumns}, cancelled_at, cancel_reason, outcome_set_at FROM bookings WHERE tenant_id=$1 AND id=$2`),
    [tenantId, id]);
  if (!row) throw new NotFound();
  return {
    ...bookingSummary(row), customerRevision: row.link_revision ?? 0,
    ...(row.status === "cancelled" && row.cancelled_at
      ? { cancelledAt: row.cancelled_at.toISOString(), cancellationReason: row.cancel_reason ?? null } : {}),
    ...(row.outcome && row.outcome_set_at ? { outcomeAt: row.outcome_set_at.toISOString() } : {}),
  };
}

/**
 * Overlap list in start order. Range overlap (`&&`) is not leakproof under RLS, so confirmed+from
 * splits into btree ranges (latest pre-`from` confirmed booking per resource + starts in [from,to)).
 */
export async function listBookings(tx: Transaction, tenantId: string, query: ListBookingsQuery): Promise<BookingPage> {
  const cursor = decodeCursor("bookings.start", query);
  const pos = (v: string, id: string, a = "") => cursor ? `AND ${cursorAfter("starts_at", "asc", microsToTimestamp(v), id, a)}` : "";
  const cols = `${bookingColumns}, ${timestampToMicros("starts_at")} AS sort_value`;
  const status = ({ confirmed: "AND status = 'confirmed'", cancelled: "AND status = 'cancelled'", all: "" } as const)[query.status];
  const scope = [tenantId, query.resourceId ?? null, query.limit + 1, query.offset], tail = cursor ? [...cursor] : [];
  const plain = query.contactId !== undefined || query.status !== "confirmed";
  const sql = plain || query.from === undefined
    ? `SELECT ${cols} FROM bookings WHERE tenant_id=$1 AND ($2::uuid IS NULL OR resource_id=$2)
        ${plain
          ? `AND ($5::timestamptz IS NULL OR ends_at > $5) AND ($6::timestamptz IS NULL OR starts_at < $6)
             AND ($7::uuid IS NULL
               OR EXISTS (SELECT 1 FROM booking_contacts l
                   WHERE l.tenant_id = bookings.tenant_id AND l.booking_id = bookings.id AND l.contact_id = $7)
               OR EXISTS (SELECT 1 FROM intake_items m
                   WHERE m.tenant_id = bookings.tenant_id AND m.id = bookings.intake_item_id AND m.contact_id = $7))`
          : "AND ($5::timestamptz IS NULL OR starts_at < $5)"}
        ${status} ${plain ? pos("$8", "$9") : pos("$6", "$7")} ORDER BY starts_at, id LIMIT $3 OFFSET $4`
    : `SELECT ${cols} FROM (
        SELECT running.* FROM booking_resources r CROSS JOIN LATERAL (
          SELECT ${bookingColumns} FROM bookings b
           WHERE b.tenant_id=r.tenant_id AND b.resource_id=r.id AND b.starts_at < $5::timestamptz AND b.status = 'confirmed'
           ORDER BY b.starts_at DESC LIMIT 1) running
         WHERE r.tenant_id=$1 AND ($2::uuid IS NULL OR r.id=$2) AND running.ends_at > $5::timestamptz
           ${pos("$7", "$8", "running.")}
        UNION ALL
        SELECT ${bookingColumns} FROM bookings
         WHERE tenant_id=$1 AND ($2::uuid IS NULL OR resource_id=$2) AND status = 'confirmed'
           AND starts_at >= $5::timestamptz AND ($6::timestamptz IS NULL OR starts_at < $6) ${pos("$7", "$8")}
         ORDER BY starts_at, id LIMIT $3::int + $4::int
      ) hits ORDER BY starts_at, id LIMIT $3 OFFSET $4`;
  const params = plain ? [...scope, query.from ?? null, query.to ?? null, query.contactId ?? null, ...tail]
    : query.from === undefined ? [...scope, query.to ?? null, ...tail]
    : [...scope, query.from, query.to ?? null, ...tail];
  const rows = await all<SummaryRow & { sort_value: string }>(tx, withCustomers(sql), params);
  return pageWithCursor(rows, query, "bookings.start", bookingSummary);
}

/** hub-access.md H-5: unbounded list capped in SQL. */
export const RESOURCE_LIMIT = 500;
export const resourceSummary = (r: { id: string; name: string | null; time_zone: string; slot_length_minutes: number }): ResourceSummary =>
  ({ id: r.id, name: r.name, timeZone: r.time_zone, slotLengthMinutes: r.slot_length_minutes });
export const listResources = async (tx: Transaction, tenantId: string): Promise<ResourceSummary[]> =>
  (await all<{ id: string; name: string | null; time_zone: string; slot_length_minutes: number }>(tx,
    `SELECT id, name, time_zone, slot_length_minutes FROM booking_resources
      WHERE tenant_id=$1 ORDER BY name NULLS LAST, id LIMIT $2`, [tenantId, RESOURCE_LIMIT])).map(resourceSummary);

export const localLabel = (zone: string, instant: number): string =>
  new Date(instant + offsetAt(zone, instant)).toISOString().slice(0, 19);

/** Available slots for one owned resource (foreign/unknown resource is TenantDenied). */
export async function findSlots(tx: Transaction, tenantId: string, query: SlotsQuery, now: Date): Promise<SlotsResponse> {
  const rules = compileRules(await loadResource(tx, tenantId, query.resourceId));
  const from = Date.parse(query.from), to = Date.parse(query.to);
  const busyFrom = from - rules.bufferBeforeMinutes * MINUTE_MS, busyTo = to + rules.bufferAfterMinutes * MINUTE_MS;
  if (!isSupportedInstant(busyFrom) || !isSupportedInstant(busyTo))
    throw new ValidationFailed("Slot range widened by the resource buffers leaves the supported instant range");
  const busy = await loadBusy(tx, tenantId, query.resourceId, busyFrom, busyTo);
  const len = rules.slotLengthMinutes * MINUTE_MS, zone = query.zone ?? rules.timeZone;
  return {
    resourceId: query.resourceId, timeZone: rules.timeZone, zone,
    slots: evaluateSlots(rules, from, to, busy, now.getTime()).map((s) => ({
      startsAt: new Date(s).toISOString(), endsAt: new Date(s + len).toISOString(), localStart: localLabel(zone, s),
    })),
  };
}
