// public-intake.md P-24: booking page form diffing, trimming, and validation.
import { describe, expect, it } from "vitest";
import { pageFieldFromIssuePath, readBookingPageForm, toBookingPageForm } from "../src/lib/booking-page-form";

const page = (change: { title?: string; description?: string | null } = {}) => ({ title: "Book a visit", description: null, ...change });

describe("booking page form", () => {
  it("converts, diffs against opened copy, trims, clears with null, and ignores unchanged padded text", () => {
    expect([toBookingPageForm(page()), toBookingPageForm(page({ description: "Pick a time." }))])
      .toEqual([{ title: "Book a visit", description: "" }, { title: "Book a visit", description: "Pick a time." }]);
    const saved = page({ description: "Pick a time." });
    expect(readBookingPageForm(saved, toBookingPageForm(saved))).toEqual({ ok: true, changes: {} });
    expect(readBookingPageForm(page(), { title: " Book a visit ", description: "  Pick a time.  " }))
      .toEqual({ ok: true, changes: { description: "Pick a time." } });
    expect(readBookingPageForm(page(), { title: "Visit us", description: "" })).toEqual({ ok: true, changes: { title: "Visit us" } });
    const form = { ...toBookingPageForm(saved), title: "Visit us" };
    expect(readBookingPageForm(saved, form)).toEqual({ ok: true, changes: { title: "Visit us" } });
    expect(readBookingPageForm(page({ description: "Walk-ins welcome." }), form))
      .toEqual({ ok: true, changes: { title: "Visit us", description: "Pick a time." } });
    const padded = page({ description: "  Old text  " });
    expect(readBookingPageForm(padded, { ...toBookingPageForm(padded), title: "Visit us" }))
      .toEqual({ ok: true, changes: { title: "Visit us" } });
    expect(readBookingPageForm(saved, { title: saved.title, description: "   " })).toEqual({ ok: true, changes: { description: null } });
  });

  it("validates title/description lengths and maps issue paths", () => {
    expect(readBookingPageForm(page(), { title: "  ", description: "" }))
      .toMatchObject({ ok: false, errors: { title: expect.any(String) } });
    expect(readBookingPageForm(page(), { title: "x".repeat(201), description: "" }))
      .toMatchObject({ ok: false, errors: { title: expect.any(String) } });
    expect(readBookingPageForm(page(), { title: "Visit", description: "x".repeat(2001) }))
      .toMatchObject({ ok: false, errors: { description: expect.any(String) } });
    expect(readBookingPageForm(page(), { title: "Visit", description: "x".repeat(2000) })).toMatchObject({ ok: true });
    expect([pageFieldFromIssuePath("changes.title"), pageFieldFromIssuePath("changes.description"), pageFieldFromIssuePath("pageId")])
      .toEqual(["title", "description", null]);
  });
});
