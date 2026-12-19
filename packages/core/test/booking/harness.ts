import { randomUUID } from "node:crypto";
import {
  ActionError, createBookingCommandSchema, type ActionBinding, type BookingResource, type CreateBookingCommand, type MemberRole,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import type { TwoTenantFixture } from "@zs/db/testing";
import { bookingHandlers, createBooking, createDispatcher, crmHandlers, type DispatchContext } from "../../src/index.js";

export type ServiceRun = TwoTenantFixture["service"];
export const allDayWeekly = (s = 0, e = 1440) =>
  [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, windows: [{ startMinute: s, endMinute: e }] }));
export const makeResource = (tenantId: string, ov: Partial<BookingResource> = {}): BookingResource => ({
  tenantId, id: randomUUID(), timeZone: "UTC", weekly: allDayWeekly(540, 1020), overrides: [], slotLengthMinutes: 60,
  slotStepMinutes: 60, bufferBeforeMinutes: 0, bufferAfterMinutes: 0, minimumNoticeMinutes: 0, bookingHorizonMinutes: 525600, ...ov,
});
export const insertResource = (tx: Transaction, r: BookingResource) => tx.query(
  "INSERT INTO booking_resources (tenant_id,id,time_zone,weekly,overrides,slot_length_minutes,slot_step_minutes," +
  "buffer_before_minutes,buffer_after_minutes,minimum_notice_minutes,booking_horizon_minutes) " +
  "VALUES ($1,$2,$3,$4::jsonb,$5::jsonb,$6,$7,$8,$9,$10,$11)",
  [r.tenantId, r.id, r.timeZone, JSON.stringify(r.weekly), JSON.stringify(r.overrides), r.slotLengthMinutes,
    r.slotStepMinutes, r.bufferBeforeMinutes, r.bufferAfterMinutes, r.minimumNoticeMinutes, r.bookingHorizonMinutes]);
export const seedResource = async (svc: ServiceRun, tid: string, ov: Partial<BookingResource> = {}) => {
  const r = makeResource(tid, ov); await svc((tx) => insertResource(tx, r)); return r;
};
export const seedMember = async (svc: ServiceRun, tid: string, role: MemberRole, at: Date | string) => {
  const userId = randomUUID(), id = randomUUID();
  await svc((tx) => tx.query("INSERT INTO tenant_members (tenant_id,id,email,user_id,role,created_at,updated_at) " +
    "VALUES ($1,$2,$3,$4,$5,$6,$6)", [tid, id, `${role}-${id.slice(0, 8)}@example.com`, userId, role, at]));
  return userId;
};
export const seedPage = async (svc: ServiceRun, tid: string, rids: string[], at: Date | string) => {
  const pageId = randomUUID();
  await svc(async (tx) => {
    await tx.query("INSERT INTO booking_pages (tenant_id,id,title,published,disclosure_version,created_at) " +
      "VALUES ($1,$2,'Book',true,'v1',$3)", [tid, pageId, at]);
    for (const [pos, rid] of rids.entries())
      await tx.query("INSERT INTO booking_page_resources (tenant_id,page_id,resource_id,position) VALUES ($1,$2,$3,$4)",
        [tid, pageId, rid, pos]);
  });
  return pageId;
};
export const seedExternal = (svc: ServiceRun, r: { tenantId: string; id: string }, s: string, e: string,
  at: string | Date, src = "calendar-sync") => svc((tx) => tx.query(
  "INSERT INTO booking_external_blocks (tenant_id,id,resource_id,starts_at,ends_at,source,created_at) " +
  "VALUES ($1,$2,$3,$4,$5,$7,$6)", [r.tenantId, randomUUID(), r.id, s, e, at, src]));
export const rejection = async (p: Promise<unknown>): Promise<ActionError> => {
  try { await p; } catch (e) { if (e instanceof ActionError) return e; throw e; } throw new Error("Expected a rejection");
};
export const errOf = async (p: Promise<unknown>) => {
  try { await p; } catch (e) { return e as { code?: string; constraint?: string; details?: Record<string, unknown> }; }
  throw new Error("Expected a rejection");
};
export const slotSeq = () => {
  let n = 0;
  return () => {
    const i = n++;
    return `2026-11-${String(2 + Math.floor(i / 8)).padStart(2, "0")}T${String(9 + (i % 8)).padStart(2, "0")}:00:00.000Z`;
  };
};
export const bookingCmd = (
  tenantId: string, resourceId: string, startsAt: string, ex: { bookingId?: string; key?: string } = {},
): CreateBookingCommand => {
  const bookingId = ex.bookingId ?? randomUUID();
  return createBookingCommandSchema.parse({
    actionType: "booking.create", target: { tenantId, type: "booking", id: bookingId },
    payload: { bookingId, resourceId, startsAt }, approvalReference: { tenantId, id: randomUUID() },
    idempotencyKey: ex.key ?? randomUUID(),
  });
};
export const bookingDispatch = createDispatcher({ ...bookingHandlers, ...crmHandlers });
export const callCreateBooking = (
  db: DispatchContext["db"], actorId: string, cmd: CreateBookingCommand, now: string, over: Partial<DispatchContext> = {},
) => {
  const tid = cmd.target.tenantId;
  const ctx: DispatchContext = {
    tenantId: tid, actor: { tenantId: tid, id: actorId }, db, clock: { now: () => new Date(now) }, config: {}, generateId: randomUUID,
    resolveApproval: async (): Promise<ActionBinding> => ({
      tenantId: tid, actorId, actionType: cmd.actionType, target: cmd.target,
      payload: cmd.payload, approvalReference: cmd.approvalReference,
    }), ...over,
  };
  return createBooking(cmd, { dispatch: (parsed) => bookingDispatch(ctx, parsed) });
};
export const tableCounts = (svc: ServiceRun, tid: string) => svc(async (tx) => {
  const n = async (t: string) => +(await tx.query<{ n: string }>(`SELECT count(*) n FROM ${t} WHERE tenant_id=$1`, [tid])).rows[0]!.n;
  return { bookings: await n("bookings"), actions: await n("actions"), outbox: await n("outbox") };
});
export const bookingRow = async (svc: ServiceRun, tid: string, id: string) =>
  (await svc((tx) => tx.query<Record<string, any>>("SELECT * FROM bookings WHERE tenant_id=$1 AND id=$2", [tid, id]))).rows[0]!;
export const msgCount = async (svc: ServiceRun, tid: string) => Number((await svc((tx) => tx.query<{ n: string }>(
  "SELECT count(*) AS n FROM outbox WHERE tenant_id=$1 AND event_type='message.send_requested'", [tid]))).rows[0]!.n);
