// The one-screen form of the general template (industry-templates.md IT-7, IT-12).
import { applyTemplateRequestSchema, WEEKDAYS, type BusinessProfile } from "@zs/contracts";
import { describe, expect, it } from "vitest";
import type { DayHours } from "../src/lib/business-profile";
import { readable, readSetupForm, savedInstead, toSetupForm, type SetupForm } from "../src/lib/setup-facts";

const profile: BusinessProfile = { displayName: "Rowe Studio", legalName: null, phoneE164: null, timeZone: null, currency: "USD",
  postalAddress: null, description: null, services: [], hours: null, tone: "Warm.", policies: [], factMarks: {}, revision: 1,
  updatedAt: "2026-11-07T10:00:00.000Z" };
const day = (open: string, close: string): DayHours => ({ isOpen: true, open, close });
const fresh = toSetupForm(profile, "Europe/London");
const filled: SetupForm = { ...fresh, displayName: " Rowe Pianos ", description: "We tune pianos.\nAt home.", services: "Tuning\n\n  Repairs ",
  hours: { ...fresh.hours, mon: day("09:00", "17:00"), tue: day("10:30", "00:00"), wed: day("00:00", "00:00") } };
const errorsOf = (form: SetupForm) => {
  const read = readSetupForm(form, 1);
  return read.ok ? null : [Object.keys(read.errors), read.days];
};

describe("general setup form", () => {
  it("starts from the profile and makes no value up", () => {
    expect(fresh).toEqual({ displayName: "Rowe Studio", description: "", services: "", timeZone: "Europe/London",
      hours: Object.fromEntries(WEEKDAYS.map((d) => [d, { isOpen: false, open: "", close: "" }])) });
    expect(toSetupForm({ ...profile, timeZone: "Asia/Tokyo" }, "Europe/London").timeZone).toBe("Asia/Tokyo");
    expect(errorsOf(fresh)).toEqual([["description", "services", "hours"], []]);
    // The server refuses a zone without a place, so the owner picks one here.
    expect(["EST5EDT", "+00:00", "UTC"].map((zone) => toSetupForm(profile, zone).timeZone)).toEqual(["", "", "UTC"]);
  });

  it("builds the request the server takes, with midnight as 24:00", () => {
    const read = readSetupForm(filled, 4);
    expect(read).toEqual({ ok: true, request: { templateId: "general", timeZone: "Europe/London", facts: {
      expectedRevision: 4, displayName: "Rowe Pianos", description: "We tune pianos.\nAt home.", services: ["Tuning", "Repairs"],
      hours: { mon: { open: "09:00", close: "17:00" }, tue: { open: "10:30", close: "24:00" }, wed: { open: "00:00", close: "24:00" },
        thu: null, fri: null, sat: null, sun: null } } } });
    expect(applyTemplateRequestSchema.safeParse(read.ok && read.request).success).toBe(true);
  });

  it("does not start from details that could not all be read (BP-10)", () => {
    expect([readable(profile), readable({ ...profile, factsUnavailable: true }), readable(undefined)]).toEqual([profile, undefined, undefined]);
  });

  it("takes services from a spreadsheet, with a tab in the line", () => {
    const read = readSetupForm({ ...filled, services: "Tuning\t50 USD\nRepairs" }, 1);
    expect(read.ok && read.request.facts.services).toEqual(["Tuning 50 USD", "Repairs"]);
  });

  it("names the field and the days at fault", () => {
    for (const [patch, fields, days] of [
      [{ displayName: " " }, ["displayName"], []], [{ description: "x".repeat(2001) }, ["description"], []],
      [{ services: "Tuning\ntuning" }, ["services"], []], [{ timeZone: "" }, ["timeZone"], []],
      [{ timeZone: "EST5EDT" }, ["timeZone"], []], [{ timeZone: "EST5EDT", displayName: "" }, ["displayName", "timeZone"], []],
      [{ hours: { ...filled.hours, wed: day("", ""), sun: day("09:00", "09:20") } }, ["hours"], ["wed", "sun"]],
      [{ hours: { ...filled.hours, fri: day("17:00", "09:00") } }, ["hours"], ["fri"]],
    ] as [Partial<SetupForm>, string[], string[]][]) expect(errorsOf({ ...filled, ...patch }), JSON.stringify(patch)).toEqual([fields, days]);
    const read = readSetupForm({ ...filled, hours: { ...filled.hours, wed: day("", ""), sun: day("09:00", "09:20") } }, 1);
    expect(read.ok ? "" : read.errors.hours).toBe("Check Wednesday and Sunday. An open day needs an opening time and a later closing time, "
      + "with room for one 30-minute appointment. Appointments start on the quarter hour.");
  });

  it("shows what someone else saved, only where it differs", () => {
    expect(savedInstead(filled, { ...profile, displayName: "Rowe Pianos", services: ["Tuning", "Repairs"], timeZone: "Europe/London",
      description: "We sell pianos.", hours: { mon: { open: "09:00", close: "24:00" }, tue: null, wed: null, thu: null, fri: null,
        sat: null, sun: null } })).toEqual({ description: "We sell pianos.", hours: "Mon 9:00 AM–12:00 AM" });
    expect(savedInstead(filled, profile)).toMatchObject({ displayName: "Rowe Studio", description: "Not set", services: "Not set",
      hours: "Not set", timeZone: "Not set" });
  });
});
