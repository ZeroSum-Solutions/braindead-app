// M3a tenant-scoped intake reads (public-intake.md P-11, P-12).
import type {
  IntakeConsentRecord, IntakeItemPage, IntakeItemRecord, ListIntakeItemsQuery, PublicPage,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { all, loadChannelMap, one, rowOwned } from "../crm/rows.js";
import { joinedBooking, resourceSummary, type JoinedBookingCols } from "./booking.js";
import { cursorAfter, decodeCursor, microsToTimestamp, pageWithCursor, timestampToMicros } from "./cursor.js";

interface IntakeRow extends JoinedBookingCols {
  id: string; tenant_id: string; status: IntakeItemRecord["status"]; channel: IntakeItemRecord["channel"];
  page_id: string; submitted_name: string; submitted_email: string; submitted_phone: string | null;
  notes: string | null; matched_contact_ids: string[]; contact_id: string | null;
  reviewed_at: Date | null; created_at: Date;
}
interface IntakeConsentRow {
  intake_item_id: string; channel: "email" | "sms"; status: "granted" | "denied";
  purpose: string; disclosure_version: string; disclosure_text: string; source: string; recorded_at: Date;
}
const ITEM_SELECT = `SELECT i.id, i.tenant_id, i.status, i.channel, i.page_id, i.submitted_name, i.submitted_email,
    i.submitted_phone, i.notes, i.matched_contact_ids::text[] AS matched_contact_ids, i.contact_id,
    i.reviewed_at, i.created_at, b.id AS booking_id, b.resource_id AS booking_resource_id,
    b.starts_at AS booking_starts_at, b.ends_at AS booking_ends_at
  FROM intake_items i
  LEFT JOIN bookings b ON b.tenant_id = i.tenant_id AND b.intake_item_id = i.id AND b.status = 'confirmed'`;

const consentFor = (tx: Transaction, tenantId: string, ids: readonly string[]) =>
  loadChannelMap<IntakeConsentRow, IntakeConsentRecord>(tx, ids,
    `SELECT intake_item_id, channel::text AS channel, status::text AS status, purpose, disclosure_version,
            disclosure_text, source, recorded_at
       FROM intake_item_consent WHERE tenant_id=$1 AND intake_item_id = ANY($2::uuid[])`,
    [tenantId, ids], (r) => r.intake_item_id,
    (r) => ({ status: r.status, purpose: r.purpose, disclosureVersion: r.disclosure_version,
      disclosureText: r.disclosure_text, source: r.source, recordedAt: r.recorded_at.toISOString() }));

const itemRecord = (r: IntakeRow, consent: Map<string, IntakeConsentRecord> | undefined): IntakeItemRecord => ({
  id: r.id, tenantId: r.tenant_id, kind: "booking_request", status: r.status, channel: r.channel, pageId: r.page_id,
  submitted: { name: r.submitted_name, email: r.submitted_email, phone: r.submitted_phone, notes: r.notes },
  matchedContactIds: [...r.matched_contact_ids], contactId: r.contact_id,
  consent: { email: consent?.get("email") ?? null, sms: consent?.get("sms") ?? null },
  booking: joinedBooking(r), reviewedAt: r.reviewed_at?.toISOString() ?? null, createdAt: r.created_at.toISOString(),
});

export async function loadIntakeItem(tx: Transaction, tenantId: string, id: string): Promise<IntakeItemRecord | null> {
  const row = await one<IntakeRow>(tx, `${ITEM_SELECT} WHERE i.tenant_id=$1 AND i.id=$2`, [tenantId, id]);
  return row ? itemRecord(row, (await consentFor(tx, tenantId, [row.id])).get(row.id)) : null;
}
export async function listIntakeItems(tx: Transaction, tenantId: string, query: ListIntakeItemsQuery): Promise<IntakeItemPage> {
  const cursor = decodeCursor("intake.recent", query);
  const pos = cursor ? `AND ${cursorAfter("created_at", "desc", microsToTimestamp("$5"), "$6", "i.")}` : "";
  const select = ITEM_SELECT.replace("i.reviewed_at, i.created_at,",
    `i.reviewed_at, i.created_at, ${timestampToMicros("i.created_at")} AS sort_value,`);
  const rows = await all<IntakeRow & { sort_value: string }>(tx,
    `${select} WHERE i.tenant_id=$1 AND ($2::text IS NULL OR i.status=$2) ${pos}
      ORDER BY i.created_at DESC, i.id LIMIT $3 OFFSET $4`,
    [tenantId, query.status ?? null, query.limit + 1, query.offset, ...(cursor ?? [])]);
  const consent = await consentFor(tx, tenantId, rows.map((r) => r.id));
  return pageWithCursor(rows, query, "intake.recent", (r) => itemRecord(r, consent.get(r.id)));
}

export interface PublishedPageRow {
  id: string; title: string; description: string | null;
  disclosure_version: string; disclosure_text: string; business_name: string;
}
export const loadPublishedPage = async (tx: Transaction, tenantId: string, pageId: string) =>
  (await one<PublishedPageRow>(tx,
    `SELECT p.id, p.title, p.description, p.disclosure_version, p.disclosure_text, t.name AS business_name
       FROM booking_pages p JOIN tenants t ON t.tenant_id = p.tenant_id
      WHERE p.tenant_id=$1 AND p.id=$2 AND p.published`, [tenantId, pageId])) ?? null;
export const pageHasResource = (tx: Transaction, tenantId: string, pageId: string, resourceId: string) =>
  rowOwned(tx, "SELECT 1 FROM booking_page_resources WHERE tenant_id=$1 AND page_id=$2 AND resource_id=$3",
    [tenantId, pageId, resourceId]);

export async function publicPage(tx: Transaction, tenantId: string, row: PublishedPageRow): Promise<PublicPage> {
  const resources = await all<{ id: string; name: string | null; time_zone: string; slot_length_minutes: number }>(tx,
    `SELECT r.id, r.name, r.time_zone, r.slot_length_minutes
       FROM booking_page_resources pr JOIN booking_resources r ON r.tenant_id = pr.tenant_id AND r.id = pr.resource_id
      WHERE pr.tenant_id=$1 AND pr.page_id=$2 ORDER BY pr.position, r.name NULLS LAST, r.id`, [tenantId, row.id]);
  return {
    businessName: row.business_name, title: row.title, description: row.description,
    resources: resources.map(resourceSummary),
    disclosure: { version: row.disclosure_version, text: row.disclosure_text },
  };
}

export interface BookingPageRow {
  id: string; title: string; description: string | null; published: boolean; disclosureVersion: string; resourceIds: string[];
}
export const listBookingPages = async (tx: Transaction, tenantId: string): Promise<BookingPageRow[]> =>
  (await all<{
    id: string; title: string; description: string | null; published: boolean;
    disclosure_version: string; resource_ids: string[];
  }>(tx,
    `SELECT p.id, p.title, p.description, p.published, p.disclosure_version,
            coalesce(array_agg(pr.resource_id::text ORDER BY pr.position, pr.resource_id)
              FILTER (WHERE pr.resource_id IS NOT NULL), '{}') AS resource_ids
       FROM booking_pages p LEFT JOIN booking_page_resources pr ON pr.tenant_id = p.tenant_id AND pr.page_id = p.id
      WHERE p.tenant_id=$1 GROUP BY p.id, p.title, p.description, p.published, p.disclosure_version, p.created_at
      ORDER BY p.created_at, p.id`, [tenantId]))
    .map((r) => ({ id: r.id, title: r.title, description: r.description, published: r.published,
      disclosureVersion: r.disclosure_version, resourceIds: r.resource_ids }));
