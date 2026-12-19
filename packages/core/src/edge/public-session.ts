// M3a public intake session (public-intake.md P-2..P-6, P-11, BS-3).
import * as C from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { linkOrigin } from "../booking/self-service.js";
import { readClock } from "../booking/slots.js";
import { requestPublicBooking } from "../intake/index.js";
import type { BookingPageRef } from "../intake/keys.js";
import { PUBLIC_REQUEST_ACTION } from "../intake/public-request.js";
import { findSlots } from "../reads/booking.js";
import { loadPublishedPage, pageHasResource, publicPage } from "../reads/intake.js";
import { confirmBooking, confirmBudget } from "./confirm-booking.js";
import { directCommand, only } from "./dispatch-util.js";
import { derivedId } from "./ids.js";
import { directDispatch, parseInput, type EdgeDependencies } from "./session.js";

export const publicIntakeActorId = (tId: string) => derivedId(tId, "public-intake", "actor");
export function createPublicSession(deps: EdgeDependencies, ref: BookingPageRef) {
  const tenantId = C.uuidSchema.parse(ref.tenantId), pageId = C.uuidSchema.parse(ref.pageId);
  const manage = deps.bookingKeys
    ? { manage: { secret: deps.bookingKeys.secret, publicBaseUrl: deps.bookingKeys.publicBaseUrl } } : {};
  const run = directDispatch(deps, tenantId, publicIntakeActorId(tenantId),
    only(PUBLIC_REQUEST_ACTION, C.CONFIRMATION_SEND_ACTION), manage);
  const read = <T>(work: (tx: Transaction) => Promise<T>) => deps.db.tenant(tenantId, work);
  /** P-4: unpublished page and unlinked resource match forged-key 404. */
  const requirePage = async (tx: Transaction, resourceId?: string) => {
    const row = await loadPublishedPage(tx, tenantId, pageId);
    if (!row || (resourceId !== undefined && !(await pageHasResource(tx, tenantId, pageId, resourceId))))
      throw new C.NotFound();
    return row;
  };
  return {
    getPage: () => read(async (tx) => publicPage(tx, tenantId, await requirePage(tx))),
    findSlots: (query: unknown) => {
      const q = parseInput(C.slotsQuerySchema, query, "query"), now = new Date(readClock(deps.clock));
      return read(async (tx) => (await requirePage(tx, q.resourceId), findSlots(tx, tenantId, q, now)));
    },
    async request(body: unknown, rawKey: unknown) {
      const key = parseInput(C.publicIdempotencyKeySchema, rawKey, "Idempotency-Key");
      const { website: _honeypot, botToken: _token, ...input } = parseInput(C.publicBookingRequestBodySchema, body);
      const k = `public:${pageId}:${key}`, bookingId = derivedId(tenantId, k, "booking");
      const cmd = directCommand(tenantId, k, PUBLIC_REQUEST_ACTION, "booking", bookingId, {
        ...input, bookingId, intakeItemId: derivedId(tenantId, k, "intake"),
        contactId: derivedId(tenantId, k, "contact"), pageId,
      });
      const { result: r } = await requestPublicBooking(cmd, { dispatch: run });
      if (deps.bookingKeys && linkOrigin(deps.bookingKeys.publicBaseUrl))
        await confirmBooking(run, tenantId, bookingId, "booked", confirmBudget(deps.timeLeft));
      // P-6: omit outcome and contact from public reply.
      return {
        requestId: r.intakeItemId, status: "confirmed" as const,
        resourceId: r.resourceId, startsAt: r.startsAt, endsAt: r.endsAt,
      };
    },
  };
}
export type PublicSession = ReturnType<typeof createPublicSession>;
