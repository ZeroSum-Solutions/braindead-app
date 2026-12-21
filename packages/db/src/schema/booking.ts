import { sql } from "drizzle-orm";
import { check, index, integer, jsonb, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import type { AvailabilityOverride, WeeklyAvailabilityRule } from "@zs/contracts";
import { tenants } from "./index.js";
import { fk, tenantPolicy } from "./tenant-policy.js";

// Mirrors *_booking.sql; EXCLUDE & unmirrored FKs are pinned in drizzle-drift.test.ts.
const instant = (name: string) => timestamp(name, { withTimezone: true, mode: "string" });

export const bookingResources = pgTable("booking_resources", {
  tenantId: uuid("tenant_id").notNull(), id: uuid("id").notNull(), timeZone: text("time_zone").notNull().default("UTC"),
  weekly: jsonb("weekly").$type<WeeklyAvailabilityRule[]>().notNull().default(sql`'[]'::jsonb`),
  overrides: jsonb("overrides").$type<AvailabilityOverride[]>().notNull().default(sql`'[]'::jsonb`),
  slotLengthMinutes: integer("slot_length_minutes").notNull(), slotStepMinutes: integer("slot_step_minutes").notNull(),
  bufferBeforeMinutes: integer("buffer_before_minutes").notNull(), bufferAfterMinutes: integer("buffer_after_minutes").notNull(),
  minimumNoticeMinutes: integer("minimum_notice_minutes").notNull(), bookingHorizonMinutes: integer("booking_horizon_minutes").notNull(),
  name: text("name"),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  fk("booking_resources_tenant_id_fkey", [t.tenantId], [tenants.tenantId]),
  check("booking_resources_name_length", sql`${t.name} IS NULL OR char_length(${t.name}) BETWEEN 1 AND 200`),
  check("booking_resources_time_zone_shape",
    sql`${t.timeZone} = 'UTC' OR (length(${t.timeZone}) BETWEEN 3 AND 100 AND position('/' IN ${t.timeZone}) > 0)`),
  check("booking_resources_weekly_valid", sql`public.booking_weekly_valid(${t.weekly})`),
  check("booking_resources_overrides_valid", sql`public.booking_overrides_valid(${t.overrides})`),
  check("booking_resources_slot_length", sql`${t.slotLengthMinutes} BETWEEN 1 AND 1440`),
  check("booking_resources_slot_step", sql`${t.slotStepMinutes} BETWEEN 1 AND 1440`),
  check("booking_resources_buffers", sql`${t.bufferBeforeMinutes} BETWEEN 0 AND 1440 AND ${t.bufferAfterMinutes} BETWEEN 0 AND 1440`),
  check("booking_resources_notice", sql`${t.minimumNoticeMinutes} BETWEEN 0 AND 525600`),
  check("booking_resources_horizon", sql`${t.bookingHorizonMinutes} BETWEEN 0 AND 525600`), tenantPolicy(t.tenantId),
]).enableRLS();

export const bookings = pgTable("bookings", {
  tenantId: uuid("tenant_id").notNull(), id: uuid("id").notNull(), resourceId: uuid("resource_id").notNull(),
  startsAt: instant("starts_at").notNull(), endsAt: instant("ends_at").notNull(),
  occupiedStartsAt: instant("occupied_starts_at").notNull(), occupiedEndsAt: instant("occupied_ends_at").notNull(),
  bufferBeforeMinutes: integer("buffer_before_minutes").notNull().default(0), bufferAfterMinutes: integer("buffer_after_minutes").notNull().default(0),
  status: text("status").$type<"confirmed" | "cancelled">().notNull().default("confirmed"), createdAt: instant("created_at").notNull(),
  source: text("source").$type<"owner" | "website">().notNull().default("owner"), intakeItemId: uuid("intake_item_id"),
  cancelledAt: instant("cancelled_at"), cancelledBy: uuid("cancelled_by"), cancelReason: text("cancel_reason"), rescheduledFrom: uuid("rescheduled_from"),
  // Added after rescheduled_from (B-37, B-40); kept last to match DB column order.
  outcome: text("outcome").$type<"completed" | "no_show">(), outcomeSetAt: instant("outcome_set_at"), outcomeSetBy: uuid("outcome_set_by"),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  fk("bookings_tenant_id_fkey", [t.tenantId], [tenants.tenantId]),
  fk("bookings_tenant_id_resource_id_fkey", [t.tenantId, t.resourceId], [bookingResources.tenantId, bookingResources.id]),
  fk("bookings_rescheduled_from_fk", [t.tenantId, t.rescheduledFrom], [t.tenantId, t.id]),
  check("bookings_rescheduled_from_other", sql`${t.rescheduledFrom} IS NULL OR ${t.rescheduledFrom} <> ${t.id}`),
  check("bookings_source", sql`${t.source} IN ('owner', 'website')`),
  check("bookings_source_intake", sql`(${t.source} = 'website') = (${t.intakeItemId} IS NOT NULL)`),
  check("bookings_positive_range", sql`${t.startsAt} < ${t.endsAt}`),
  check("bookings_buffers", sql`${t.bufferBeforeMinutes} BETWEEN 0 AND 1440 AND ${t.bufferAfterMinutes} BETWEEN 0 AND 1440`),
  check("bookings_occupied_bounds", sql`${t.occupiedStartsAt} = ${t.startsAt} - make_interval(mins => ${t.bufferBeforeMinutes}) AND ${t.occupiedEndsAt} = ${t.endsAt} + make_interval(mins => ${t.bufferAfterMinutes})`),
  check("bookings_status", sql`${t.status} IN ('confirmed', 'cancelled')`),
  check("bookings_cancelled_fields", sql`(${t.status} = 'cancelled') = (${t.cancelledAt} IS NOT NULL) AND (${t.cancelledBy} IS NULL OR ${t.status} = 'cancelled') AND (${t.cancelReason} IS NULL OR (${t.status} = 'cancelled' AND char_length(${t.cancelReason}) BETWEEN 1 AND 500))`),
  check("bookings_outcome", sql`${t.outcome} IS NULL OR ${t.outcome} IN ('completed', 'no_show')`),
  check("bookings_outcome_fields", sql`(${t.outcome} IS NULL) = (${t.outcomeSetAt} IS NULL) AND (${t.outcome} IS NULL) = (${t.outcomeSetBy} IS NULL) AND (${t.outcome} IS NULL OR ${t.status} = 'confirmed')`),
  index("bookings_tenant_start").on(t.tenantId, t.startsAt, t.id),
  index("bookings_tenant_resource_start").on(t.tenantId, t.resourceId, t.startsAt, t.id),
  index("bookings_tenant_created").on(t.tenantId, t.createdAt),
  index("bookings_tenant_rescheduled_from").on(t.tenantId, t.rescheduledFrom).where(sql`${t.rescheduledFrom} IS NOT NULL`),
  index("bookings_tenant_intake_item").on(t.tenantId, t.intakeItemId).where(sql`${t.intakeItemId} IS NOT NULL`),
  tenantPolicy(t.tenantId),
]).enableRLS();

export const bookingExternalBlocks = pgTable("booking_external_blocks", {
  tenantId: uuid("tenant_id").notNull(), id: uuid("id").notNull(), resourceId: uuid("resource_id").notNull(),
  startsAt: instant("starts_at").notNull(), endsAt: instant("ends_at").notNull(), source: text("source").notNull(),
  createdAt: instant("created_at").notNull(), connectionId: uuid("connection_id"), externalId: text("external_id"),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  fk("booking_external_blocks_tenant_id_fkey", [t.tenantId], [tenants.tenantId]),
  fk("booking_external_blocks_tenant_id_resource_id_fkey", [t.tenantId, t.resourceId], [bookingResources.tenantId, bookingResources.id]),
  check("booking_external_blocks_connection_pair", sql`(${t.connectionId} IS NULL) = (${t.externalId} IS NULL)`),
  check("booking_external_blocks_external_length", sql`char_length(${t.externalId}) BETWEEN 1 AND 1024`),
  check("booking_external_blocks_positive_range", sql`${t.startsAt} < ${t.endsAt}`),
  check("booking_external_blocks_source_nonempty", sql`length(${t.source}) > 0`),
  uniqueIndex("booking_external_blocks_connection_event").on(t.tenantId, t.connectionId, t.externalId).where(sql`${t.connectionId} IS NOT NULL`),
  index("booking_external_blocks_resource_range").using("gist", t.tenantId, t.resourceId, sql`tstzrange(${t.startsAt}, ${t.endsAt}, '[)')`),
  tenantPolicy(t.tenantId),
]).enableRLS();
