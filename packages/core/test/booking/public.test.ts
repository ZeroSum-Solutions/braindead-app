import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import {
  createBookingCommandSchema, createBookingOutputSchema, getAvailableSlotsInputSchema, getAvailableSlotsOutputSchema, type ActionCommand,
} from "@zs/contracts";
import { createBooking, getAvailableSlots } from "../../src/index.js";

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`../../fixtures/public/booking/${name}.json`, import.meta.url), "utf8"));

it.each([
  ["alignment-notice", "B-8/B-11/B-12: local grid and exact notice/horizon bounds"],
  ["buffers-override", "B-6/B-14/B-15: override weekly hours and cross-midnight buffers"],
  ["dst-gap", "B-7/B-9: skip nonexistent starts while keeping elapsed duration"],
  ["dst-overlap", "B-7/B-16: keep both repeated local starts in UTC order"],
])("%s: %s", (name) => {
  const ex = fixture(name!), input = getAvailableSlotsInputSchema.parse(ex.input), before = structuredClone(input);
  expect(getAvailableSlots(input, { clock: { now: () => new Date(ex.clock) } })).toEqual(getAvailableSlotsOutputSchema.parse(ex.expected));
  expect(input).toEqual(before);
});

it("B-17/B-18: forwards one booking command and returns committed dispatcher envelope", async () => {
  const ex = fixture("create-booking"), cmd = createBookingCommandSchema.parse(ex.command);
  const expected = createBookingOutputSchema.parse(ex.expected);
  const dispatch = vi.fn(async (_cmd: ActionCommand) => expected);
  expect(await createBooking(cmd, { dispatch })).toEqual(expected);
  expect(dispatch).toHaveBeenCalledExactlyOnceWith(cmd);
});
