// Leaf module: template rendering and delivery digest (agents.md G-19, delivery.md D-6).
import { renderTemplate, type DeliveryChannel, type DeliveryPurpose } from "@zs/contracts";
import { deliveryContentDigest } from "../delivery/policy.js";

interface Wording {
  readonly channel: DeliveryChannel; readonly purpose: DeliveryPurpose;
  readonly subject: string | null; readonly body: string;
}

export const renderedContent = (rev: Pick<Wording, "subject" | "body">, values: Readonly<Record<string, string>>) => ({
  subject: rev.subject === null ? null : renderTemplate(rev.subject, values),
  body: renderTemplate(rev.body, values),
});

export function sendDigest(
  rev: Wording, values: Readonly<Record<string, string>>, messageId: string, contactId: string, destination: string | null,
): string {
  const { subject, body } = renderedContent(rev, values);
  return deliveryContentDigest({ messageId, contactId, channel: rev.channel, purpose: rev.purpose, subject, body, destination });
}
