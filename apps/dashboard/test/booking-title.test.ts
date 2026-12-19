import { describe, expect, it } from "vitest";
import { bookingTitle } from "../src/lib/resources";

describe("bookingTitle", () => {
  it.each([
    [{ title: "Ring sizing", source: "owner" }, { name: "Consultation" }, { text: "Ring sizing", fromService: false }],
    [{ title: null, source: "website" }, { name: "Free intro session" }, { text: "Free intro session", fromService: true }],
    [{ source: "owner" }, { name: "Showroom appointments" }, { text: "Showroom appointment", fromService: true }],
    [{ title: "  ", source: "website" }, { name: null }, { text: "Website booking", fromService: false }],
    [{ source: "owner" }, undefined, { text: "Appointment", fromService: false }],
  ] as const)("maps %j / %j", (booking, resource, expected) => expect(bookingTitle(booking, resource)).toEqual(expected));
});
