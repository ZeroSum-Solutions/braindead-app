// What a card says (approvals.md A-12, A-17). The server decides what is pending, who sees it and what runs.
import type { ApprovalView, JsonValue } from "@zs/contracts";
import { isApiError } from "@/lib/api";
import { actionLabel, actorLabel } from "@/lib/action-log";
import { isDefinitive } from "@/lib/intent-key";

export type Decision = "approve" | "reject";
export interface Failure { approval: ApprovalView; decision: Decision; error: unknown }
/** `gone`: a decision failed and the approval has since left the pending list. */
export interface QueueRow { approval: ApprovalView; failure: Failure | null; gone: boolean }

const KNOWN: Readonly<Record<string, { title: string; look: { href: string; label: string } }>> = {
  "contact.profile.apply": { title: "Add a company detail", look: { href: "/customers/enrichment", label: "See company details" } },
  "media.variant.approve": { title: "Use an edited image", look: { href: "/site", label: "See the image" } },
  "catalog.intake.apply": { title: "Apply a price list", look: { href: "/agents", label: "See the price list" } },
  "template.standing.grant": { title: "Let an agent send a message", look: { href: "/agents", label: "See the message" } },
};
const CHANNEL = { email: "Email", sms: "Text message" } as const;

const known = (a: ApprovalView) => Object.hasOwn(KNOWN, a.actionType) ? KNOWN[a.actionType]! : null;
export const lookLink = (a: ApprovalView) => known(a)?.look ?? null;
export const channelLabel = (channel: keyof typeof CHANNEL) => CHANNEL[channel];
export const customerName = (a: ApprovalView) => a.contact?.displayName?.trim() || null;
export function cardTitle(a: ApprovalView): string {
  const name = customerName(a);
  if (a.send) return `${CHANNEL[a.send.channel]} to ${name ?? a.send.destination ?? "a customer"}`;
  const title = known(a)?.title ?? actionLabel(a.actionType);
  return name ? `${title} for ${name}` : title;
}
export const requesterLabel = ({ requester: r }: ApprovalView): string =>
  r.kind === "person" && r.email ? r.email : actorLabel(r);

const asText = (value: JsonValue) => typeof value === "string" ? value : JSON.stringify(value, null, 2);
/** The payload as it will run: one row per top-level field, nothing left out. */
export const payloadRows = (payload: JsonValue): [name: string, text: string][] =>
  payload !== null && typeof payload === "object" && !Array.isArray(payload)
    ? Object.entries(payload).map(([name, value]) => [name, asText(value)]) : [["value", asText(payload)]];

/** A failed decision keeps its card, in its place, until it is tried again or dismissed. */
export function queueRows(items: readonly ApprovalView[], failures: Failures): QueueRow[] {
  const here = new Set(items.map((a) => a.id));
  return [
    ...items.map((approval) => ({ approval, failure: failures.get(approval.id) ?? null, gone: false })),
    ...[...failures.values()].filter((f) => !here.has(f.approval.id)).map((failure) => ({ approval: failure.approval, failure, gone: true })),
  ].sort((a, b) => b.approval.requestedAt.localeCompare(a.approval.requestedAt));
}
const CLOSED: ReadonlySet<string> = new Set(["destination_changed", "approval_not_pending", "approval_expired", "not_draft"]);
/** An action that was approved and then failed runs again when the same owner approves again (A-7). */
export const canRetry = ({ error }: Failure) => !(isApiError(error, "conflict") && error.reason !== null && CLOSED.has(error.reason));

export type Failures = ReadonlyMap<string, Failure>;
/** An approval that may still have to run keeps its "Try again" when a later "Reject" finds it already decided. */
export function noteFailure(all: Failures, next: Failure): Failures {
  const before = all.get(next.approval.id);
  return before && before.decision !== next.decision && canRetry(before) && !canRetry(next) ? all : new Map(all).set(next.approval.id, next);
}
/** A decided send also settles the card of the same reply that was bound to an earlier address (A-16). */
export const settleFailures = (all: Failures, done: ApprovalView): Failures => new Map([...all].filter(([id, { approval: a }]) =>
  id !== done.id && !(a.send && done.send && a.target.id === done.target.id)));

/** The words where the shared ones send the owner to the Inbox's button instead of this card's. */
export function failureText({ error }: Failure): string | undefined {
  if (!isApiError(error, "conflict")) return undefined;
  if (error.reason === "no_email" || (error.reason === "destination_changed" && error.details.destination === null)) {
    return "Nothing was sent. This customer has no email address. Add one in Customers, then come back here.";
  }
  return undefined;
}
/** A refused run has left the pending list, and this card is where it can still be finished. */
export const goneText = (f: Failure) => isDefinitive(f.error) && canRetry(f)
  ? "This is no longer in the queue, and it is not done. When the cause is fixed, try again here." : null;

export function doneMessage(a: ApprovalView, decision: Decision): string {
  if (decision === "reject") return a.send ? "Rejected. Nothing was sent." : "Rejected. Nothing changed.";
  return a.send ? "Approved. The message is queued to send." : "Approved.";
}
