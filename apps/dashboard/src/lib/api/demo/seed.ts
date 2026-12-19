/** Made-up demo data for "Halden & Rowe Fine Jewelry" (reserved example domains, 555-01xx phones). */
import type * as C from "@zs/contracts";
import { DEFAULT_FOLLOW_UP_SETTINGS } from "@zs/contracts";
import { addDays, weekdayOf, weekRanges, zonedDateKey, zonedTimeToUtc } from "../../time";
import * as S from "./shared";

export const { DEMO_BOOKING_HOST, DEMO_BUSINESS, DEMO_TENANT_ID, DEMO_ZONE } = S;
export interface DemoResource extends C.ResourceSummary {
  name: string; kind: "showroom" | "repair" | "template"; hours: Partial<Record<number, [number, number]>>;
  slotStepMinutes: number; bufferBeforeMinutes: number; bufferAfterMinutes: number;
  minimumNoticeMinutes: number; bookingHorizonMinutes?: number;
}
export type DemoBooking = C.BookingRecord & {
  title: string | null; contactName: string | null; source: "owner" | "website"; intakeItemId: string | null;
};
export interface DemoFollowUp {
  settings: C.FollowUpSettings; revision: number; updatedAt: string | null; runs: C.FollowUpRun[]; decisions: C.FollowUpDecision[];
}
export interface DemoSeed {
  contacts: C.ContactRecord[]; deals: C.DealSummary[]; bookings: DemoBooking[];
  intakeItems: C.IntakeItemRecord[]; replies: C.ReplyRecord[]; followUp: DemoFollowUp;
}
export const SHOWROOM_ID = "0b7e5c1a-9d2f-4a3b-8c6d-1e2f3a4b5c61", REPAIR_ID = "0b7e5c1a-9d2f-4a3b-8c6d-1e2f3a4b5c62";
export const DEMO_RESOURCES: DemoResource[] = [
  { id: SHOWROOM_ID, name: "Showroom appointments", kind: "showroom", timeZone: DEMO_ZONE,
    hours: { 2: [600, 1080], 3: [600, 1080], 4: [600, 1140], 5: [600, 1080], 6: [600, 1020] },
    slotLengthMinutes: 45, slotStepMinutes: 60, bufferBeforeMinutes: 0, bufferAfterMinutes: 15, minimumNoticeMinutes: 60 },
  { id: REPAIR_ID, name: "Repair intake", kind: "repair", timeZone: DEMO_ZONE,
    hours: { 1: [600, 1020], 2: [600, 1020], 3: [600, 1020], 4: [600, 1020], 5: [600, 1020], 6: [600, 960] },
    slotLengthMinutes: 20, slotStepMinutes: 30, bufferBeforeMinutes: 0, bufferAfterMinutes: 10, minimumNoticeMinutes: 60 },
];
export const STAGE_IDS = {
  inquiry: "2a4c6e80-1b3d-4f5a-9c7e-0d2f4a6c8e02", consultation: "2a4c6e80-1b3d-4f5a-9c7e-0d2f4a6c8e03",
  design: "2a4c6e80-1b3d-4f5a-9c7e-0d2f4a6c8e04", deposit: "2a4c6e80-1b3d-4f5a-9c7e-0d2f4a6c8e05",
  delivered: "2a4c6e80-1b3d-4f5a-9c7e-0d2f4a6c8e06",
} as const;
export const DEMO_PIPELINE: C.PipelineSummary = {
  id: "2a4c6e80-1b3d-4f5a-9c7e-0d2f4a6c8e01", name: "Commissions", archivedStages: [],
  stages: (["inquiry", "consultation", "design", "deposit", "delivered"] as const).map((k, i) => ({
    id: STAGE_IDS[k], name: k[0]!.toUpperCase() + k.slice(1), position: i + 1, outcome: k === "delivered" ? "won" : "open",
  })),
};
export const contactId = (n: number) => S.seqUuid("5e0c1a2b-7d3f-4c8a-9b1e-", n);
const dealId = (n: number) => S.seqUuid("d3a17b5c-2e4f-4a6b-8c9d-", n);
const bookingId = (n: number) => S.seqUuid("b8c2d4e6-1a3f-4b5c-9d7e-", n);
const intakeId = (n: number) => S.seqUuid("1f4e6a8c-3b5d-4e7f-8a9b-", n);
const replyId = (n: number) => S.seqUuid("e7f9a1b3-5c7d-4e9f-8a1b-", n);
const runId = (n: number) => S.seqUuid("a6e1c3b5-7d9f-4b1c-8e2a-", n);
const decisionId = (n: number) => S.seqUuid("c4d6e8f0-2a4c-4e6a-9b8d-", n);
const approvalId = (n: number) => S.seqUuid("f2b4d6e8-0a2c-4e4a-8c6e-", n);

type WeekPoint = ["this" | "last", number];
const CONTACTS: [string, string | null, string | null, WeekPoint?][] = [
  ["Marguerite Okafor", "marguerite.okafor@example.com", "+12125550142"],
  ["Teodor Lindqvist", "teo.lindqvist@example.net", "+12125550117"],
  ["Priya Raman-Hale", "priya.ramanhale@example.org", "+19175550183"],
  ["Colm Brennan", "colm@brennan-studio.example", null],
  ["Ines Achterberg", "ines.achterberg@example.com", "+16465550129"],
  ["Dashiell Moreau", null, "+12125550166"],
  ["Yuki Tanabe-Ross", "yuki.tr@example.net", "+19175550104"],
  ["Rosalind Abiodun", "rosalind.abiodun@example.com", "+13475550158"],
  ["August Kerrigan", "august.kerrigan@example.org", null],
  ["Celeste Vandermeer", "celeste@vandermeer.example", "+12015550191"],
  ["Rafael Quintero", "rquintero@example.com", "+16465550136", ["last", 0.75]],
  ["Noor Haddad", "noor.haddad@example.net", "+19175550172", ["last", 0.5]],
  ["Wendell Ashby", "wendell.ashby@example.com", "+12125550108", ["last", 0.25]],
  ["Saoirse Ng", "saoirse.ng@example.org", "+13475550125", ["this", 0.3]],
  ["Linnea Castellanos", "linnea.castellanos@example.com", null, ["this", 0.6]],
];
const WEBSITE_CONTACT_INDEX = 14;
export const DEMO_OWNER: C.ReplyActor = { userId: "9a1b3c5d-7e9f-4a1b-8c2d-000000000001", email: "mara@haldenrowe.example" };
export const DEMO_STAFF: C.ReplyActor = { userId: "9a1b3c5d-7e9f-4a1b-8c2d-000000000002", email: "jonah@haldenrowe.example" };
/** `agentActorId(DEMO_TENANT_ID)` from core (verified by test/agent-actor.test.ts). */
export const DEMO_AGENT_ACTOR_ID = "703cddeb-3f35-8dec-8397-426f06fb05ee";
export const DEMO_AGENT: C.ReplyActor = { userId: DEMO_AGENT_ACTOR_ID, email: null };
export const DEMO_FOLLOW_UP_SUBJECT = "Following up on your visit request";
export const DEMO_BUSINESS_SUBJECT = `Message from ${DEMO_BUSINESS}`;
export const DEMO_PAGE_ID = "7c9e1b3d-5f7a-4b9c-8d1e-2f3a4b5c6d01";
const DEMO_PAGE_KEY = `zsb1_${"DemoHaldenRoweBookingPage".padEnd(64, "0")}`;
const DEMO_DISCLOSURE_TEXT = "We may send you occasional updates. You can opt out at any time.";
export const DEMO_BOOKING_PAGE: C.BookingPageSummary = S.buildBookingPage(
  DEMO_PAGE_ID, DEMO_PAGE_KEY, "Book a Halden & Rowe appointment",
  "Showroom visits and repair estimates at Halden & Rowe. Pick a time and we will see you then.",
  true, "2026-10", [SHOWROOM_ID, REPAIR_ID],
);
const DEALS: [number, keyof typeof STAGE_IDS, string, number | null, C.LeadSource | null, ("this" | "last")?][] = [
  [0, "design", "Custom engagement ring, 2 ct oval", 14500, "referral"],
  [2, "consultation", "Anniversary eternity band, platinum", 4200, "website"],
  [4, "deposit", "Sapphire pendant redesign", 2800, "walk_in"],
  [6, "inquiry", "Matching wedding bands", null, "social"],
  [7, "design", "Heirloom ring reset, grandmother's diamond", 1900, "referral"],
  [9, "inquiry", "Emerald cocktail ring commission", 9800, null],
  [10, "delivered", "Diamond stud upgrade, 1 ct each", 6400, "walk_in", "this"],
  [11, "consultation", "Custom signet ring, family crest", 3100, "website"],
  [13, "deposit", "Pearl strand restring and new clasp", 450, "phone"],
  [3, "delivered", "Bridal set, yellow gold", 7350, "website", "this"],
  [8, "delivered", "Tennis bracelet clasp upgrade", 1250, "referral", "last"],
];
const BOOKINGS: [number, "showroom" | "repair", number, number | null, string][] = [
  [0, "showroom", 660, 0, "Ring design review"], [0, "repair", 900, 5, "Watch band resize"],
  [1, "showroom", 780, 2, "Eternity band sizing"], [1, "repair", 630, 12, "Prong re-tip"],
  [2, "showroom", 960, 7, "Heirloom stone viewing"], [3, "showroom", 720, 11, "Signet ring consultation"],
  [4, "repair", 690, 13, "Pearl restring drop-off"], [5, "showroom", 840, 3, "Bridal consultation"],
  [-2, "showroom", 720, 10, "Stud pickup"], [-3, "repair", 600, 8, "Chain repair estimate"],
];
type ReqTuple = [
  number, "showroom" | "repair", number, "new_contact" | "possible_match" | "linked",
  C.IntakeChannel, WeekPoint, string, string, string | null, string | null, number[], [boolean, boolean], number?,
];
const WEBSITE_REQUESTS: ReqTuple[] = [
  [1, "showroom", 900, "new_contact", "widget", ["this", 0.6], "Linnea Castellanos",
    "linnea.castellanos@example.com", null, "Looking at sapphire halos.", [], [true, false]],
  [2, "repair", 720, "possible_match", "widget", ["this", 0.8], "M. Okafor",
    "marguerite.okafor@example.com", "+12125550199", "Clasp keeps opening.", [0], [true, true]],
  [3, "repair", 840, "possible_match", "widget", ["this", 0.9], "Teo Lindqvist",
    "teo.lindqvist@example.net", "+19175550183", null, [1, 2], [false, false]],
  [4, "showroom", 780, "linked", "booking_page", ["this", 0.4], "Noor Haddad", "noor.haddad@example.net", null,
    "Could we see a few engraving styles before the signet consultation?", [11], [false, false], 11],
  [-2, "showroom", 840, "linked", "widget", ["last", 0.5], "Marguerite Okafor",
    "marguerite.okafor@example.com", null, "Can we try a thinner halo on the oval?", [0], [false, false], 0],
];
const REPLIES: [number, string, "owner" | "staff", WeekPoint, "draft" | "approved" | "sent", string?][] = [
  [0, "Of course. We'll have a thinner halo ready to compare at your design review.", "staff", ["last", 0.6], "sent", "Your design review"],
  [9, "Hi Celeste, I've set aside two emeralds that would suit a 3.5 mm band. Happy to show you whenever suits.",
    "owner", ["this", 0.3], "approved", "Emeralds for your cocktail ring"],
  [5, "Your watch band is resized and ready to collect any afternoon this week.", "staff", ["this", 0.2], "draft"],
  [11, "Hi Noor, we'd be glad to. We'll lay out hand and machine engraving samples for your consultation.", "staff", ["this", 0.5], "draft"],
];

export function buildSeed(now: Date): DemoSeed {
  const iso = (m: number) => S.isoAt(now, m * S.MIN_MS);
  const weeks = weekRanges(now.getTime(), DEMO_ZONE, "monday");
  const at = ([week, frac]: WeekPoint, minutes = 0) => {
    const r = week === "this" ? { from: weeks.thisWeek.from, to: now.getTime() } : weeks.lastWeek;
    return S.isoAt(Math.floor(r.from + (r.to - r.from) * frac), minutes * S.MIN_MS);
  };
  const contacts: C.ContactRecord[] = CONTACTS.map(([displayName, email, phone, created], i) => ({
    id: contactId(i + 1), tenantId: DEMO_TENANT_ID, displayName, email, phone,
    consent: {
      email: email ? { status: "granted", source: "Showroom sign-up card", recordedAt: iso(-1440 * (40 + i)) } : null,
      sms: phone ? { status: i % 3 === 0 ? "denied" : "granted", source: "Booking form", recordedAt: iso(-1440 * (30 + i)) } : null,
    },
    createdAt: created ? at(created) : iso(-1440 * (60 - i * 3)), updatedAt: created ? at(created) : iso(-60 * (i * 7 + 5)),
  }));
  const deals: C.DealSummary[] = DEALS.map(([ci, stage, title, dollars, leadSource, won], i) => {
    const wonAt = won ? at([won, 0.35 + i / 100]) : null;
    return {
      id: dealId(i + 1), tenantId: DEMO_TENANT_ID, contactId: contactId(ci + 1), pipelineId: DEMO_PIPELINE.id,
      stageId: STAGE_IDS[stage], title, revision: 1 + (i % 3), createdAt: iso(-1440 * (20 + i)),
      updatedAt: wonAt ?? iso(-60 * (i * 11 + 3)),
      value: dollars === null ? null : { amountMinor: dollars * 100, currency: "USD" }, leadSource, wonAt,
    };
  });
  const today = zonedDateKey(now, DEMO_ZONE), bookings: DemoBooking[] = [];
  const place = (
    dayOffset: number, kind: "showroom" | "repair", minute: number, id: string,
    extra: Pick<DemoBooking, "title" | "contactName" | "source" | "intakeItemId" | "createdAt">,
  ) => {
    const r = DEMO_RESOURCES.find((item) => item.kind === kind)!;
    let day = addDays(today, dayOffset);
    for (let t = 0; t < 7 && !r.hours[weekdayOf(day)]; t += 1) day = addDays(day, dayOffset < 0 ? -1 : 1);
    const [y, m, d] = day.split("-").map(Number) as [number, number, number];
    const slot = S.occupiedSlot(r, zonedTimeToUtc(y, m, d, minute, DEMO_ZONE).getTime());
    const rec: DemoBooking = {
      id, tenantId: DEMO_TENANT_ID, resourceId: r.id, startsAt: S.isoAt(slot.startsMs), endsAt: S.isoAt(slot.endsMs),
      occupiedStartsAt: S.isoAt(slot.occStart), occupiedEndsAt: S.isoAt(slot.occEnd),
      bufferBeforeMinutes: r.bufferBeforeMinutes, bufferAfterMinutes: r.bufferAfterMinutes, status: "confirmed", ...extra,
    };
    if (bookings.some((o) => o.resourceId === rec.resourceId
      && o.occupiedStartsAt < rec.occupiedEndsAt && rec.occupiedStartsAt < o.occupiedEndsAt)) return null;
    bookings.push(rec);
    return rec;
  };
  BOOKINGS.forEach(([dayOffset, kind, minute, ci, title], i) => place(dayOffset, kind, minute, bookingId(i + 1), {
    title, contactName: ci === null ? null : CONTACTS[ci]?.[0] ?? null, source: "owner", intakeItemId: null,
    createdAt: at([i % 2 === 0 ? "this" : "last", (i + 1) / (BOOKINGS.length + 2)]),
  }));
  const intakeItems: C.IntakeItemRecord[] = [];
  WEBSITE_REQUESTS.forEach(([dayOffset, kind, minute, status, channel, pt, name, email, phone, notes, matched, [ec, sc], linkedTo], i) => {
    const id = intakeId(i + 1), createdAt = at(pt);
    const booking = place(dayOffset, kind, minute, bookingId(100 + i),
      { title: null, contactName: null, source: "website", intakeItemId: id, createdAt });
    if (!booking) return;
    const consent = (ok: boolean) => ok ? {
      status: "granted" as const, purpose: "marketing_updates", disclosureVersion: DEMO_BOOKING_PAGE.disclosureVersion,
      disclosureText: DEMO_DISCLOSURE_TEXT, source: `widget:${DEMO_PAGE_ID}`, recordedAt: createdAt,
    } : null;
    const cid = status === "new_contact" ? contactId(WEBSITE_CONTACT_INDEX + 1)
      : status === "linked" && linkedTo !== undefined ? contactId(linkedTo + 1) : null;
    intakeItems.push({
      id, tenantId: DEMO_TENANT_ID, kind: "booking_request", status, channel, pageId: DEMO_PAGE_ID,
      submitted: { name, email, phone, notes }, matchedContactIds: matched.map((ci) => contactId(ci + 1)), contactId: cid,
      consent: { email: consent(ec), sms: consent(sc) },
      booking: { id: booking.id, resourceId: booking.resourceId, startsAt: booking.startsAt, endsAt: booking.endsAt },
      reviewedAt: status === "linked" ? at(pt, 30) : null, createdAt,
    });
  });
  const replies: C.ReplyRecord[] = REPLIES.map(([ci, body, author, drafted, status, subject], i) => {
    const approvedAt = status === "draft" ? null : at(drafted, 20);
    return S.makeReply({
      id: replyId(i + 1), contactId: contactId(ci + 1), subject: subject ?? DEMO_BUSINESS_SUBJECT, body, status,
      draftedBy: author === "owner" ? DEMO_OWNER : DEMO_STAFF, createdAt: at(drafted),
      approvedBy: approvedAt ? DEMO_OWNER : null, approvedAt, settledAt: status === "sent" ? at(drafted, 25) : null,
    });
  });
  return { contacts, deals, bookings, intakeItems, replies, followUp: buildFollowUp(intakeItems, replies, at) };
}

function buildFollowUp(intakeItems: C.IntakeItemRecord[], replies: C.ReplyRecord[], at: (p: WeekPoint, m?: number) => string): DemoFollowUp {
  const linked = (ci: number) => intakeItems.find((i) => i.status === "linked" && i.contactId === contactId(ci + 1));
  const [marguerite, noor] = [linked(0), linked(11)];
  const runs: C.FollowUpRun[] = [], decisions: C.FollowUpDecision[] = [];
  const addRun = (
    n: number, startedAt: string, requestedBy: string | null, stopReason: C.FollowUpRun["stopReason"],
    made: Omit<C.FollowUpDecision, "id" | "runId">[],
  ) => {
    const id = runId(n), drafted = made.filter((d) => d.outcome === "drafted").length;
    made.forEach((d, i) => decisions.push({ id: decisionId(n * 10 + i), runId: id, ...d }));
    runs.push({
      id, agent: "inquiry_followup", requestedBy, startedAt, finishedAt: stopReason ? startedAt : S.isoAt(Date.parse(startedAt), S.MIN_MS),
      status: stopReason ? "stopped" : "completed", stopReason, considered: made.length, drafted, skipped: made.length - drafted,
    });
  };
  if (marguerite) {
    const startedAt = at(["last", 0.55]);
    const reply = S.makeReply({
      id: replyId(REPLIES.length + 1), contactId: marguerite.contactId!, subject: DEMO_FOLLOW_UP_SUBJECT, status: "discarded",
      body: "Hi Marguerite, thank you for asking about a thinner halo. We would be glad to show you a few options at your visit.",
      draftedBy: DEMO_AGENT, createdAt: startedAt, discardedAt: at(["last", 0.58]),
    });
    replies.push(reply);
    addRun(1, startedAt, null, null, [{
      intakeItemId: marguerite.id, contactId: marguerite.contactId!, outcome: "drafted",
      reason: null, replyId: reply.id, approvalId: approvalId(1), createdAt: startedAt,
    }]);
  }
  addRun(2, at(["this", 0.7]), null, "tenant_killed", []);
  const lastRun = at(["this", 0.95]);
  addRun(3, lastRun, DEMO_OWNER.userId, null, [noor, marguerite].flatMap((i) => i ? [{
    intakeItemId: i.id, contactId: i.contactId!, outcome: "skipped" as const, reason: "answered" as const,
    replyId: null, approvalId: null, createdAt: lastRun,
  }] : []));
  return {
    settings: { ...DEFAULT_FOLLOW_UP_SETTINGS, enabled: true, timeZone: DEMO_ZONE }, revision: 2, updatedAt: at(["last", 0.2]),
    runs: runs.sort((a, b) => b.startedAt.localeCompare(a.startedAt) || b.id.localeCompare(a.id)), decisions,
  };
}
