// Inbound email slice 1 (inbound-email.md IE-3, IE-4, IE-8, IE-9, IE-17).
import * as C from "@zs/contracts";
import { OVER_ADMISSION, inboundEmailId } from "../inbound-email/actions.js";
import {
  collapseByTenant, inboundSubject, routeRecipients, senderAddress,
  type InboundEmailEvent, type RoutedRecipient,
} from "../inbound-email/routing.js";
import { directCommand, only } from "./dispatch-util.js";
import { derivedId } from "./ids.js";
import { directDispatch, type EdgeDependencies } from "./session.js";

export const inboundEmailActorId = (tId: string) => derivedId(tId, "inbound-email", "actor");
export interface InboundEmailSessionOptions { readonly domain: string }
export type InboundTenantOutcome =
  | { readonly tenantId: string; readonly outcome: "received"; readonly inboundEmailId: string; readonly senderKey: string }
  | { readonly tenantId: string; readonly outcome: "already_received"; readonly inboundEmailId: string }
  | { readonly tenantId: string; readonly outcome: typeof OVER_ADMISSION };
export type InboundEmailOutcome =
  | { readonly handled: true; readonly tenants: readonly InboundTenantOutcome[]; readonly receivedForUnrouted: number }
  | { readonly handled: false; readonly reason: "unrouted"; readonly receivedForUnrouted: number }
  | { readonly handled: false; readonly reason: "malformed_event" };
interface Route { readonly tenantId: string; readonly addressId: string; readonly recipient: RoutedRecipient }
export function createInboundEmailSession(deps: EdgeDependencies, opts: InboundEmailSessionOptions) {
  const domain = opts.domain.trim().toLowerCase();
  async function lookUp(recipients: readonly RoutedRecipient[]): Promise<Route[]> {
    const handles = [...new Set(recipients.map((r) => r.handle))];
    if (!handles.length) return [];
    const sql = `SELECT h.handle,r.tenant_id,r.address_id FROM unnest($1::text[]) AS h(handle),
      LATERAL public.inbound_email_route(h.handle) r`;
    const found = await deps.db.withoutTenant(
      async (tx) => (await tx.query<{ handle: string; tenant_id: string; address_id: string }>(sql, [handles])).rows);
    const byHandle = new Map(found.map((r) => [r.handle, r]));
    return recipients.flatMap((recipient) => {
      const row = byHandle.get(recipient.handle);
      return row ? [{ tenantId: row.tenant_id, addressId: row.address_id, recipient }] : [];
    });
  }
  async function receiveFor(
    route: Route, providerEmailId: string, fromAddress: string, subject: string | null,
  ): Promise<InboundTenantOutcome> {
    const { tenantId } = route, id = inboundEmailId(tenantId, providerEmailId);
    const cmd = directCommand(tenantId, `${C.INBOUND_EMAIL_IDEMPOTENCY_PREFIX}${providerEmailId}`,
      C.INBOUND_EMAIL_RECEIVE_ACTION, "inbound_email", id, {
        inboundEmailId: id, provider: "resend", providerEmailId, addressId: route.addressId,
        replyRef: route.recipient.replyRef, fromAddress, subject,
      });
    const run = directDispatch(deps, tenantId, inboundEmailActorId(tenantId), only(C.INBOUND_EMAIL_RECEIVE_ACTION));
    try {
      const p = C.inboundEmailReceiveResultSchema.parse((await run(cmd)).result);
      return { tenantId, outcome: "received", inboundEmailId: p.inboundEmailId, senderKey: p.senderKey };
    } catch (err) {
      if (err instanceof C.Conflict && (err as C.ActionError).details?.reason === OVER_ADMISSION)
        return { tenantId, outcome: OVER_ADMISSION };
      if (err instanceof C.IdempotencyConflict) return { tenantId, outcome: "already_received", inboundEmailId: id };
      throw err;
    }
  }
  return {
    async receive(event: InboundEmailEvent): Promise<InboundEmailOutcome> {
      const routing = routeRecipients(event, domain), routes = collapseByTenant(await lookUp(routing.recipients));
      if (!routes.length) return { handled: false, reason: "unrouted", receivedForUnrouted: routing.receivedForUnrouted };
      const fromAddress = senderAddress(event.data.from);
      if (fromAddress === null) return { handled: false, reason: "malformed_event" };
      const subject = inboundSubject(event.data.subject), tenants: InboundTenantOutcome[] = [];
      let failure: { readonly error: unknown } | null = null;
      // Try every tenant so one fault never stalls another; rethrow first failure so Resend retries.
      for (const route of routes) {
        try { tenants.push(await receiveFor(route, event.data.email_id, fromAddress, subject)); }
        catch (error) { failure ??= { error }; }
      }
      if (failure) throw failure.error;
      return { handled: true, tenants, receivedForUnrouted: routing.receivedForUnrouted };
    },
  };
}
export type InboundEmailSession = ReturnType<typeof createInboundEmailSession>;
