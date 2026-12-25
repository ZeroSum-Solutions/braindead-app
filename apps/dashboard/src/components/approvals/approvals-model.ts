// What a card says (approvals.md A-12, A-17). The server decides what is pending, who sees it and what runs.
import type { ApprovalStanding, ApprovalView, JsonValue } from "@zs/contracts";
import { isApiError } from "@/lib/api";
import { actionLabel, actorLabel } from "@/lib/action-log";
import { isDefinitive } from "@/lib/intent-key";

export type Decision = "approve" | "reject";
/** `lateReject`: a later "Reject" found that the approval was already decided. */
export interface Failure { approval: ApprovalView; decision: Decision; error: unknown; lateReject?: true }
/** `gone`: a decision failed and the approval no longer waits for one. */
export interface QueueRow { approval: ApprovalView; failure: Failure | null; gone: boolean }

/** A-12: the types whose card shows everything that will happen. No other type, known or new, can be approved here. */
const SHOWN_WHOLE: Readonly<Record<string, (a: ApprovalView) => boolean>> = { "inbox.reply.send": (a) => a.send !== null };
export const canApproveHere = (a: ApprovalView) => Object.hasOwn(SHOWN_WHOLE, a.actionType) && SHOWN_WHOLE[a.actionType]!(a);
/** `look`: the screen that shows the content and approves it. */
const KNOWN: Readonly<Record<string, { title: string; look: { href: string; label: string } | null }>> = {
  "contact.profile.apply": { title: "Add a company detail", look: { href: "/customers/enrichment", label: "See company details" } },
  "media.variant.approve": { title: "Use an edited image", look: { href: "/site", label: "See the image" } },
  "catalog.intake.apply": { title: "Apply a price list", look: { href: "/agents", label: "See the price list" } },
  "template.standing.grant": { title: "Let an agent send a message", look: { href: "/agents", label: "See the message" } },
  "outreach.campaign.activate": { title: "Start an outreach campaign", look: null },
};
const CHANNEL = { email: "Email", sms: "Text message" } as const;

const known = (a: ApprovalView) => Object.hasOwn(KNOWN, a.actionType) ? KNOWN[a.actionType]! : null;
export const lookLink = (a: ApprovalView) => known(a)?.look ?? null;
export const elsewhereText = (a: ApprovalView) => canApproveHere(a) ? null : lookLink(a)
  ? "This card does not show everything that would happen. Check it on its own screen and approve it there, or reject it here."
  : "This card does not show everything that would happen, and no screen shows it yet. You can only reject it here.";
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

/** The approval an alert was about, when it is not a card in the queue any more (A-20). */
export function linkedNote(standing: ApprovalStanding | "missing"): string | null {
  if (standing === "pending") return null;
  if (standing === "missing") return "The approval you opened is not here. It may be gone, or belong to another business or person.";
  return `The approval you opened no longer waits: it ${standing === "expired" ? "expired" : `was ${standing}`}.`;
}

const CLOSED: ReadonlySet<string> = new Set(["destination_changed", "approval_not_pending", "approval_expired", "not_draft"]);
/** An action that was approved and then failed runs again when the same owner approves again (A-7). */
export const canRetry = ({ error }: Failure) => !(isApiError(error, "conflict") && error.reason !== null && CLOSED.has(error.reason));
/** A failed decision keeps its card, in its place, until it is tried again or dismissed. `more`: the server has older ones that are
 *  not loaded, so a card older than the last one loaded may still wait. An answer that closed the approval counts before the list. */
export function queueRows(items: readonly ApprovalView[], failures: Failures, more = false): QueueRow[] {
  const here = new Set(items.map((a) => a.id)), last = more ? items.at(-1)?.requestedAt : undefined;
  const older = (a: ApprovalView) => last !== undefined && a.requestedAt <= last;
  // Only the run asks for an address, so `no_email` says that the approval was recorded.
  const closed = (f: Failure | undefined) => f !== undefined
    && (f.lateReject === true || !canRetry(f) || (isApiError(f.error, "conflict") && f.error.reason === "no_email"));
  return [
    ...items.map((approval) => ({ approval, failure: failures.get(approval.id) ?? null, gone: closed(failures.get(approval.id)) })),
    ...[...failures.values()].filter((f) => !here.has(f.approval.id))
      .map((failure) => ({ approval: failure.approval, failure, gone: closed(failure) || !older(failure.approval) })),
  ].sort((a, b) => b.approval.requestedAt.localeCompare(a.approval.requestedAt));
}
/** The card itself, then the ones after it, then the ones before it: where the focus goes once a decision is made. */
export const focusOrder = (rows: readonly QueueRow[], id: string): string[] => {
  const ids = rows.map((r) => r.approval.id), at = Math.max(ids.indexOf(id), 0);
  return [...ids.slice(at), ...ids.slice(0, at).reverse()];
};

export type Failures = ReadonlyMap<string, Failure>;
/** An approval that may still have to run keeps its retry when a later "Reject" finds it already decided. */
export function noteFailure(all: Failures, next: Failure): Failures {
  const before = all.get(next.approval.id), late = before?.decision === "approve" && next.decision === "reject" && canRetry(before) && !canRetry(next);
  return new Map(all).set(next.approval.id, late ? { ...before, lateReject: true } : next);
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
/** What a card that no longer waits says next to its retry: it is where an approved action that did not run can still be finished. */
export const retryLabel = (f: Failure) => f.decision === "approve" ? "Retry approval" : "Try again";
export function goneText(f: Failure): string | null {
  const refused = isDefinitive(f.error);
  if (!canRetry(f)) return null;
  if (f.decision === "reject") return refused ? "This is no longer in the queue, and it is not done. When the cause is fixed, try again here." : null;
  return (f.lateReject ? `This was not rejected: it was already ${refused ? "approved" : "decided"}. ` : "") + (refused
    ? "It is approved, but it has not run. When the cause is fixed, retry the approval here."
    : "The answer to your approval was lost, so it may have run already. Retrying the approval never runs it twice.");
}

export function doneMessage(a: ApprovalView, decision: Decision): string {
  if (decision === "reject") return a.send ? "Rejected. Nothing was sent." : "Rejected. Nothing changed.";
  return a.send ? "Approved. The message is queued to send." : "Approved.";
}
