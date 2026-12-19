// Inbound email receive (inbound-email.md IE-9, IE-17).
import {
  Conflict, INBOUND_ADMISSION_LIMIT, INBOUND_ADMISSION_WINDOW_MS, INBOUND_EMAIL_IDEMPOTENCY_PREFIX,
  INBOUND_EMAIL_RECEIVE_ACTION, INBOUND_EMAIL_RECEIVED_EVENT, ValidationFailed, inboundEmailReceiveCommandSchema,
} from "@zs/contracts";
import type { ActionHandler } from "../actions/dispatch.js";
import { currentTenant } from "../booking/create.js";
import { actionHandler, lockKey, one } from "../crm/rows.js";
import { derivedId } from "../edge/ids.js";

export const inboundEmailId = (tenantId: string, providerEmailId: string) =>
  derivedId(tenantId, `${INBOUND_EMAIL_IDEMPOTENCY_PREFIX}${providerEmailId}`, "inbound-email");
export const inboundSenderKey = (tenantId: string, fromAddress: string) =>
  derivedId(tenantId, "inbound-sender", fromAddress);
export const OVER_ADMISSION = "over_admission";

export const inboundEmailReceiveHandler = actionHandler(async (tx, target) => {
  if (target.type !== "inbound_email") throw new ValidationFailed("Inbound email actions require an inbound_email target");
  const tenantId = await currentTenant(tx);
  return tenantId && tenantId === target.tenantId ? { tenantId, type: "inbound_email", id: target.id } : null;
}, inboundEmailReceiveCommandSchema, async ({ tx, binding, clock, payload }) => {
  const t = binding.tenantId;
  if (payload.inboundEmailId !== inboundEmailId(t, payload.providerEmailId))
    throw new ValidationFailed("Target must name the provider email");
  // IE-17: serialize per-tenant admission cap (2,000 / 24h); read clock after lock wait.
  await lockKey(tx, `inbound-admission:${t}`);
  const now = clock();
  const used = (await one<{ used: number }>(tx,
    "SELECT count(*)::int AS used FROM inbound_emails WHERE tenant_id=$1 AND received_at > $2",
    [t, new Date(now.getTime() - INBOUND_ADMISSION_WINDOW_MS)]))!.used;
  if (used >= INBOUND_ADMISSION_LIMIT) throw new Conflict("Inbound admission limit reached", { reason: OVER_ADMISSION });
  const senderKey = inboundSenderKey(t, payload.fromAddress);
  await tx.query(
    `INSERT INTO inbound_emails (tenant_id, id, address_id, provider, provider_email_id, reply_ref,
       from_address, subject, received_at, sender_key, created_at)
     VALUES ($1,$2,$3,'resend',$4,$5,$6,$7,$8,$9,$8)`,
    [t, payload.inboundEmailId, payload.addressId, payload.providerEmailId, payload.replyRef,
      payload.fromAddress, payload.subject, now, senderKey]);
  return {
    result: { inboundEmailId: payload.inboundEmailId, senderKey },
    event: { type: INBOUND_EMAIL_RECEIVED_EVENT, payload: { inboundEmailId: payload.inboundEmailId } },
  };
});
export const inboundEmailHandlers: Readonly<Record<string, ActionHandler>> = Object.freeze({
  [INBOUND_EMAIL_RECEIVE_ACTION]: inboundEmailReceiveHandler,
});
