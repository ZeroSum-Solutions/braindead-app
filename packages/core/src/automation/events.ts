// M5 Activepieces business events (W-3, W-4): maps committed outbox rows into tenant-scoped events.
import { z } from "zod";
import {
  bookingRecordSchema, dealRecordSchema, publicBookingRequestResultSchema,
  SELF_RESCHEDULE_ACTION, selfRescheduleResultSchema, type AutomationEventType, type JsonValue,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { qFirst } from "../common.js";
import { PUBLIC_REQUEST_ACTION } from "../intake/public-request.js";

export const SOURCE_EVENT_TYPES: readonly string[] = Object.freeze([
  PUBLIC_REQUEST_ACTION, "booking.create", SELF_RESCHEDULE_ACTION, "crm.deal.create", "crm.deal.move-stage",
]);
export interface OutboxRow {
  readonly tenant_id: string; readonly id: string; readonly event_type: string;
  readonly payload: unknown; readonly created_at: Date;
}
export interface BusinessEvent { readonly type: AutomationEventType; readonly data: { readonly [key: string]: JsonValue } }

const parseEvent = <T extends z.ZodType>(row: OutboxRow, result: T): z.infer<T> | null => {
  const parsed = z.object({ actionId: z.uuid(), result }).safeParse(row.payload);
  return parsed.success ? (parsed.data as { result: z.infer<T> }).result : null;
};
const bookingEvent = (
  b: { bookingId: string; resourceId: string; startsAt: string; endsAt: string },
  source: "website" | "owner", intakeItemId: string | null, contactId: string | null,
): BusinessEvent => ({ type: "booking.created", data: { ...b, source, intakeItemId, contactId } });

async function websiteRequest(tx: Transaction, row: OutboxRow): Promise<BusinessEvent[]> {
  const r = parseEvent(row, publicBookingRequestResultSchema);
  if (!r) return [];
  const item = await qFirst<{
    channel: string; page_id: string; submitted_name: string; submitted_email: string;
    submitted_phone: string | null; notes: string | null; created_at: Date;
  }>(tx, `SELECT channel, page_id, submitted_name, submitted_email, submitted_phone, notes, created_at
    FROM intake_items WHERE tenant_id=$1 AND id=$2`, [row.tenant_id, r.intakeItemId]);
  if (!item) return [];
  const createdAt = item.created_at.toISOString();
  const events: BusinessEvent[] = [
    { type: "lead.created", data: {
      intakeItemId: r.intakeItemId, contactId: r.contactId, match: r.outcome, name: item.submitted_name,
      email: item.submitted_email, phone: item.submitted_phone, channel: item.channel,
      pageId: item.page_id, bookingId: r.bookingId, createdAt,
    } },
    bookingEvent({ bookingId: r.bookingId, resourceId: r.resourceId, startsAt: r.startsAt, endsAt: r.endsAt },
      "website", r.intakeItemId, r.contactId),
  ];
  if (item.notes !== null) events.push({ type: "message.received",
    data: { intakeItemId: r.intakeItemId, contactId: r.contactId, channel: item.channel, body: item.notes, receivedAt: createdAt } });
  return events;
}

function ownerBooking(row: OutboxRow): BusinessEvent[] {
  const b = parseEvent(row, bookingRecordSchema);
  return b ? [bookingEvent({ bookingId: b.id, resourceId: b.resourceId, startsAt: b.startsAt, endsAt: b.endsAt }, "owner", null, null)] : [];
}

/** BS-8: a customer reschedule creates a new booking emitted like any website booking. */
async function customerReschedule(tx: Transaction, row: OutboxRow): Promise<BusinessEvent[]> {
  const r = parseEvent(row, selfRescheduleResultSchema);
  if (!r) return [];
  const b = r.booking;
  const item = await qFirst<{ intake_item_id: string | null; contact_id: string | null }>(tx,
    `SELECT b.intake_item_id, i.contact_id FROM bookings b
       LEFT JOIN intake_items i ON i.tenant_id=b.tenant_id AND i.id=b.intake_item_id AND i.status IN ('new_contact','linked')
      WHERE b.tenant_id=$1 AND b.id=$2`, [row.tenant_id, b.id]);
  return item ? [bookingEvent({ bookingId: b.id, resourceId: b.resourceId, startsAt: b.startsAt, endsAt: b.endsAt },
    "website", item.intake_item_id, item.contact_id)] : [];
}

const DEAL_WRITE_TYPES = ["crm.deal.create", "crm.deal.move-stage", "crm.deal.set-details"];
/** W-4: emit deal.won when entering a won stage from a non-won stage, using append-only outbox history. */
async function dealWon(tx: Transaction, row: OutboxRow): Promise<BusinessEvent[]> {
  const deal = parseEvent(row, dealRecordSchema);
  if (!deal) return [];
  const outcome = async (stageId: string) => (await qFirst<{ outcome: string }>(tx,
    "SELECT outcome FROM crm_stages WHERE tenant_id=$1 AND id=$2", [row.tenant_id, stageId]))?.outcome ?? null;
  if (await outcome(deal.stageId) !== "won") return [];
  const history = (revision: string, extra: string) => qFirst<{
    stage_id: string | null; value: { amountMinor: number; currency: string } | null;
  }>(tx, `SELECT payload->'result'->>'stageId' AS stage_id, payload->'result'->'value' AS value FROM outbox
      WHERE tenant_id=$1 AND event_type = ANY($2::text[]) AND payload->'result'->>'id'=$3 ${extra}`,
    [row.tenant_id, DEAL_WRITE_TYPES, deal.id, revision]);
  if (deal.revision > 1) {
    const before = await history(String(deal.revision - 1), "AND payload->'result'->>'revision'=$4 LIMIT 1");
    if (before?.stage_id) { if (await outcome(before.stage_id) === "won") return []; }
    else {
      const live = await qFirst<{ won_at: Date | null }>(tx,
        "SELECT won_at FROM crm_deals WHERE tenant_id=$1 AND id=$2", [row.tenant_id, deal.id]);
      if (live?.won_at && live.won_at.getTime() < Date.parse(deal.updatedAt)) return [];
    }
  }
  const value = (await history(String(deal.revision),
    `AND event_type='crm.deal.set-details' AND (payload->'result'->>'revision')::bigint < $4::bigint
     ORDER BY (payload->'result'->>'revision')::bigint DESC LIMIT 1`))?.value ?? null;
  return [{ type: "deal.won", data: {
    dealId: deal.id, contactId: deal.contactId, pipelineId: deal.pipelineId, stageId: deal.stageId,
    title: deal.title, valueMinor: value?.amountMinor ?? null, currency: value?.currency ?? null, wonAt: deal.updatedAt,
  } }];
}

const MAPPERS: Readonly<Record<string, (tx: Transaction, row: OutboxRow) => Promise<BusinessEvent[]> | BusinessEvent[]>> = {
  [PUBLIC_REQUEST_ACTION]: websiteRequest, "booking.create": (_tx, row) => ownerBooking(row),
  [SELF_RESCHEDULE_ACTION]: customerReschedule, "crm.deal.create": dealWon, "crm.deal.move-stage": dealWon,
};
export const businessEvents = async (tx: Transaction, row: OutboxRow): Promise<BusinessEvent[]> =>
  MAPPERS[row.event_type]?.(tx, row) ?? [];
