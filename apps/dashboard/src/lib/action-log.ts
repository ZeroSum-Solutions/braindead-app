import type { ActionActor, ActionLogEntry, AgentKind, Seat, SystemActor } from "@zs/contracts";

const AGENT_NAMES: Record<AgentKind, string> = {
  inquiry_followup: "Follow-up agent", appointment_reminder: "Reminder agent", review_request: "Review request agent",
  document_intake: "Document agent", voice_receptionist: "Phone agent",
};
const SEAT_NAMES: Record<Seat, string> = {
  chief_of_staff: "Your companion", assistant: "Assistant", sales: "Sales and follow-up", front_desk: "Front desk",
  marketer: "Marketer", bookkeeper: "Bookkeeper",
};
const SYSTEM_NAMES: Record<SystemActor, string> = {
  public_intake: "Your booking page", unsubscribe: "A customer's unsubscribe link", inbound_sms: "An incoming text",
  sms_status: "Text delivery update", email_feedback: "Email delivery update", voice: "Your phone line",
  enrichment: "Company lookup", outreach: "Outreach", transcription: "Transcription",
  document_intake: "Document reader", images: "Image worker", automation: "An automation",
};
type Tone = "success" | "warn" | "neutral" | "danger";
const APPROVAL_LABEL: Record<NonNullable<ActionLogEntry["approval"]>["status"], { label: string; tone: Tone }> = {
  approved: { label: "Approved", tone: "success" }, pending: { label: "Waiting for approval", tone: "warn" },
  rejected: { label: "Rejected", tone: "danger" }, revoked: { label: "Approval revoked", tone: "warn" },
  expired: { label: "Approval expired", tone: "neutral" },
};

/** People show by role: the log names no one by email address. */
export const actorLabel = (actor: ActionActor) => actor.kind === "agent" ? AGENT_NAMES[actor.agent]
  : actor.kind === "seat" ? SEAT_NAMES[actor.seat]
  : actor.kind === "system" ? SYSTEM_NAMES[actor.name]
  : actor.memberId === null ? "A former member" : actor.role === "owner" ? "Owner" : "Staff";

export function actionLabel(actionType: string): string {
  const words = actionType.replace(/[._-]+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}
export const recordLabel = actionLabel;
export const outcomeLabel = actionLabel;
export const approvalBadge = (approval: NonNullable<ActionLogEntry["approval"]>) => APPROVAL_LABEL[approval.status];
export const shortId = (id: string) => id.slice(0, 8);
export const recordHref = (target: ActionLogEntry["target"]) =>
  target.type === "contact" ? `/customers/${encodeURIComponent(target.id)}` : null;
