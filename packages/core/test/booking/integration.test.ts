import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { bookingResourceSchema } from "@zs/contracts";
import { createTwoTenantFixture, withTestDatabase } from "@zs/db/testing";
import { createBooking, type DispatchContext } from "../../src/index.js";
import { bookingCmd, bookingDispatch, insertResource } from "./harness.js";

it("B-27/B-28: creates a booking through the registered handler and runtime database", async () => {
  await withTestDatabase(async (database) => {
    const fixture = await createTwoTenantFixture(database);
    const tenantId = fixture.a.tenantId;
    const resource = bookingResourceSchema.parse({
      tenantId, id: randomUUID(), timeZone: "UTC", weekly: [{ weekday: 1, windows: [{ startMinute: 540, endMinute: 1020 }] }],
      overrides: [], slotLengthMinutes: 30, slotStepMinutes: 30, bufferBeforeMinutes: 0, bufferAfterMinutes: 0,
      minimumNoticeMinutes: 0, bookingHorizonMinutes: 1440,
    });
    const command = bookingCmd(tenantId, resource.id, "2026-10-19T09:00:00.000Z");
    const ctx: DispatchContext = {
      tenantId, actor: { tenantId, id: randomUUID() }, db: database.db,
      clock: { now: () => new Date("2026-10-19T08:00:00.000Z") }, config: {}, generateId: randomUUID,
      resolveApproval: async () => ({
        tenantId, actorId: ctx.actor.id, actionType: command.actionType,
        target: command.target, payload: command.payload, approvalReference: command.approvalReference,
      }),
    };
    // Defer seeding until dispatch (scaffold stub behavior).
    const actual = await createBooking(command, {
      dispatch: async (parsed) => {
        await fixture.service((tx) => insertResource(tx, resource));
        return bookingDispatch(ctx, parsed);
      },
    });
    expect(actual.result).toMatchObject({ id: command.payload.bookingId, tenantId, resourceId: resource.id, status: "confirmed" });
    const got = await fixture.service((tx) =>
      tx.query("SELECT id FROM bookings WHERE tenant_id=$1 AND id=$2", [tenantId, command.payload.bookingId]));
    expect(got.rows).toEqual([{ id: command.payload.bookingId }]);
  });
});
