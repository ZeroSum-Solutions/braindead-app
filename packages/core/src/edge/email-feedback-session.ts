// M5 Resend email feedback webhook (resend.md R-8): bounce/complaint suppresses the delivery address.
import { SUPPRESSION_RECORD_ACTION, uuidSchema, type SuppressionResult } from "@zs/contracts";
import { resendSuppressionReason, type ResendEmailEvent } from "../delivery/resend-webhook.js";
import { recordSuppression, suppressionTargetId } from "../delivery/suppression.js";
import { directCommand, loadDelivery, only } from "./dispatch-util.js";
import { derivedId } from "./ids.js";
import { directDispatch, type EdgeDependencies } from "./session.js";

export const emailFeedbackActorId = (tId: string) => derivedId(tId, "email-feedback", "actor");
export type EmailFeedbackOutcome =
  | { readonly handled: true; readonly tenantId: string; readonly deliveryId: string; readonly result: SuppressionResult }
  | { readonly handled: false; readonly reason: string };
export function createEmailFeedbackSession(deps: EdgeDependencies, opts: { readonly providerName?: string } = {}) {
  const provider = opts.providerName ?? "resend";
  return {
    async receive(eventId: string, event: ResendEmailEvent): Promise<EmailFeedbackOutcome> {
      const wanted = resendSuppressionReason(event);
      if ("ignored" in wanted) return { handled: false, reason: wanted.ignored };
      const t = uuidSchema.safeParse(event.data.tags?.zs_tenant);
      const d = uuidSchema.safeParse(event.data.tags?.zs_delivery);
      if (!t.success || !d.success) return { handled: false, reason: "untagged" };
      const [tenantId, deliveryId] = [t.data, d.data];
      const row = await loadDelivery(deps.db, tenantId, deliveryId, "email", provider);
      if (!row?.recipient_address) return { handled: false, reason: "unknown_delivery" };
      if (row.provider_message_id !== null && row.provider_message_id !== event.data.email_id)
        return { handled: false, reason: "email_mismatch" };
      const address = row.recipient_address;
      if (!event.data.to.some((to) => to.trim().toLowerCase() === address.toLowerCase()))
        return { handled: false, reason: "recipient_mismatch" };
      const run = directDispatch(deps, tenantId, emailFeedbackActorId(tenantId), only(SUPPRESSION_RECORD_ACTION));
      const cmd = directCommand(tenantId, `email-feedback:${eventId}`, SUPPRESSION_RECORD_ACTION, "suppression",
        suppressionTargetId(tenantId, "email", address),
        { channel: "email", address, reason: wanted.reason, source: `${provider}:${event.type}:${deliveryId}`.slice(0, 200) });
      return { handled: true, tenantId, deliveryId, result: await recordSuppression(cmd, { dispatch: run }) };
    },
  };
}
export type EmailFeedbackSession = ReturnType<typeof createEmailFeedbackSession>;
