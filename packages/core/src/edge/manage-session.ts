// Customer self-service booking link (booking-self-service.md BS-1..BS-8).
import * as C from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { manageExpiry, signManageToken, verifyManageToken, type ManageSecrets } from "../booking/manage-token.js";
import { linkOrigin, manageView, type ManageLinkConfig } from "../booking/self-service.js";
import { readClock } from "../booking/slots.js";
import { findSlots } from "../reads/booking.js";
import { confirmBooking, confirmBudget } from "./confirm-booking.js";
import { directCommand, only } from "./dispatch-util.js";
import { derivedId } from "./ids.js";
import { publicIntakeActorId } from "./public-session.js";
import { directDispatch, parseInput, type EdgeDependencies } from "./session.js";

export interface ManageHandle {
  readonly tenantId: string; readonly bookingId: string; readonly expired: boolean;
  view(): Promise<C.ManageView>; slots(query: unknown): Promise<C.SlotsResponse>;
  cancel(body: unknown, rawKey: unknown): Promise<C.ManageView>;
  reschedule(body: unknown, rawKey: unknown): Promise<C.ManageRescheduleReply>;
}
export function createManageSession(deps: EdgeDependencies, secrets: ManageSecrets, publicBaseUrl: string) {
  const link: ManageLinkConfig = { secret: secrets.current, publicBaseUrl };
  return {
    open(token: string): ManageHandle | null {
      const ref = verifyManageToken(secrets, token);
      if (!ref) return null;
      const { tenantId, bookingId } = ref, actor = publicIntakeActorId(tenantId);
      const expired = () => readClock(deps.clock) >= ref.expiresAt * 1000;
      const live = <T>(work: () => Promise<T>) =>
        expired() ? Promise.reject(new C.Conflict("This link has expired", { reason: "link_expired" })) : work();
      const read = <T>(work: (tx: Transaction) => Promise<T>) => deps.db.tenant(tenantId, work);
      const viewOf = (id: string) => read(async (tx) =>
        parseInput(C.manageViewSchema, (await manageView(tx, tenantId, id, new Date(readClock(deps.clock)), link)).view, "view"));
      const key = (raw: unknown) => `manage:${bookingId}:${parseInput(C.publicIdempotencyKeySchema, raw, "Idempotency-Key")}`;
      const run = directDispatch(deps, tenantId, actor, only(C.SELF_CANCEL_ACTION, C.SELF_RESCHEDULE_ACTION), { manage: link });
      return {
        tenantId, bookingId, get expired() { return expired(); },
        view: () => live(() => viewOf(bookingId)),
        slots: (query) => live(async () => {
          const q = parseInput(C.manageSlotsQuerySchema, query, "query"), now = new Date(readClock(deps.clock));
          return read(async (tx) => {
            const { view, resourceId } = await manageView(tx, tenantId, bookingId, now, null);
            if (!view.canChange) throw new C.Conflict("The booking can no longer be changed", { reason: "not_changeable" });
            return findSlots(tx, tenantId, { resourceId, ...q }, now);
          });
        }),
        cancel: (body, rawKey) => live(async () => {
          parseInput(C.manageCancelBodySchema, body === undefined ? {} : body);
          const cmd = directCommand(tenantId, key(rawKey), C.SELF_CANCEL_ACTION, "booking", bookingId, { bookingId });
          C.selfCancelOutputSchema.parse(await run(cmd));
          return viewOf(bookingId);
        }),
        reschedule: (body, rawKey) => live(async () => {
          const req = parseInput(C.manageRescheduleBodySchema, body), k = key(rawKey);
          const newBookingId = derivedId(tenantId, k, "booking");
          const cmd = directCommand(tenantId, k, C.SELF_RESCHEDULE_ACTION, "booking", bookingId,
            { bookingId, newBookingId, startsAt: req.startsAt });
          const created = C.selfRescheduleOutputSchema.parse(await run(cmd)).result.booking;
          const confirm = directDispatch(deps, tenantId, actor, only(C.CONFIRMATION_SEND_ACTION), { manage: link });
          if (linkOrigin(publicBaseUrl))
            await confirmBooking(confirm, tenantId, created.id, "rescheduled", confirmBudget(deps.timeLeft));
          const token = signManageToken(secrets.current,
            { tenantId, bookingId: created.id, expiresAt: manageExpiry(created.startsAt) });
          return { view: await viewOf(created.id), token };
        }),
      };
    },
  };
}
export type ManageSession = ReturnType<typeof createManageSession>;
