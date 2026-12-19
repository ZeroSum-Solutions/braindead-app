// Fictional demo business fixtures (example.com emails and 555-01xx phones only).
import type { LeadSource } from "@zs/contracts";

export const DEMO_OWNER_EMAIL = "owner@example.com";
export const DEMO_TENANT_NAME = "Halden & Rowe Fine Jewelry";
export const DEMO_ZONE = "America/New_York";
export const DEMO_STAGES = ["Inquiry", "Consultation", "Design", "Deposit", "Delivered"] as const;
export type DemoStage = (typeof DEMO_STAGES)[number];
export const DEMO_WON_STAGE: DemoStage = "Delivered";
export const DEMO_CURRENCY = "USD";

const res = (key: string, name: string, days: number[], startMinute: number, endMinute: number,
  slotLengthMinutes: number, slotStepMinutes: number, bufferAfterMinutes: number,
  minimumNoticeMinutes: number, horizonDays: number) => ({
  key, name, weekly: days.map((weekday) => ({ weekday, windows: [{ startMinute, endMinute }] })),
  slotLengthMinutes, slotStepMinutes, bufferBeforeMinutes: 0, bufferAfterMinutes,
  minimumNoticeMinutes, bookingHorizonMinutes: horizonDays * 24 * 60,
});
export const DEMO_RESOURCES = [
  res("showroom", "Showroom appointments", [2, 3, 4, 5, 6], 600, 1080, 60, 30, 15, 120, 60),
  res("repair", "Repair intake", [1, 2, 3, 4, 5], 570, 1020, 20, 20, 0, 60, 30),
] as const;

const ct = (name: string, email: string | null, phone: string | null) => ({ name, email, phone });
export const DEMO_CONTACTS = [
  ct("Maren Ashby", "maren.ashby@example.com", "+12025550101"), ct("Tobias Wren", "tobias.wren@example.com", "+12025550102"),
  ct("Priya Calloway", "priya.calloway@example.com", null), ct("Desmond Lyle", null, "+12025550104"),
  ct("Ines Marchetti", "ines.marchetti@example.com", "+12025550105"), ct("Gareth Okonjo", "gareth.okonjo@example.com", null),
  ct("Lucia Fenwick", "lucia.fenwick@example.com", "+12025550107"), ct("Rafael Strand", null, "+12025550108"),
  ct("Noor Halvorsen", "noor.halvorsen@example.com", "+12025550109"), ct("Callum Avery", "callum.avery@example.com", null),
  ct("Elsie Moravec", "elsie.moravec@example.com", "+12025550111"), ct("Jonah Petrakis", "jonah.petrakis@example.com", "+12025550112"),
] as const;

type DemoDeal = { contact: number; title: string; stage: DemoStage; details?: { valueMinor: number; leadSource: LeadSource } };
const dl = (contact: number, title: string, stage: DemoStage, valueMinor?: number, leadSource?: LeadSource): DemoDeal =>
  valueMinor !== undefined && leadSource ? { contact, title, stage, details: { valueMinor, leadSource } } : { contact, title, stage };
export const DEMO_DEALS: readonly DemoDeal[] = [
  dl(0, "Engagement ring, oval sapphire halo", "Design", 840000, "website"),
  dl(1, "Matching wedding bands", "Consultation", 290000, "referral"),
  dl(2, "Heirloom brooch restoration", "Deposit"),
  dl(4, "Custom pendant, mother's birthstones", "Inquiry", 120000, "social"),
  dl(5, "Anniversary eternity band", "Delivered", 465000, "walk_in"),
  dl(6, "Pearl strand restring and clasp", "Consultation"),
  dl(8, "Signet ring with family crest", "Design"),
  dl(10, "Diamond stud upgrade", "Inquiry"),
];

export const DEMO_BOOKING_PAGE = {
  title: "Book a Halden & Rowe appointment", description: "Showroom visits and repair drop-offs at our Bath workshop.",
  disclosureVersion: "2026-10",
  disclosureText: "Halden & Rowe may email or text you about your order and occasional collection news. "
    + "Untick to opt out; you can stop at any time.",
} as const;
