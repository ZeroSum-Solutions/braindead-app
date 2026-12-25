// approvals.md A-9: who may ask for an action, and which actions run only once approved.
import * as C from "@zs/contracts";

export interface ApprovalPolicy { readonly request: C.Permission; readonly required: boolean }
const req = (request: C.Permission): ApprovalPolicy => Object.freeze({ request, required: true });
export const APPROVAL_POLICIES: Readonly<Record<string, ApprovalPolicy>> = Object.freeze({
  "inbox.reply.send": req("inbox.drafts"), "template.standing.grant": req("agents"), "catalog.intake.apply": req("publish"),
  "media.variant.approve": req("publish"), "contact.profile.apply": req("enrich"), [C.OUTREACH_CAMPAIGN_ACTIVATE_ACTION]: req("outreach"),
});
export const isApprovalAction = (t: string) => t.startsWith("approval.");
export const isSiteAction = (t: string) => t.startsWith("site.");
/** Member actions that require their dedicated edge route, worker principal, or direct decision. */
export const NEVER_APPROVED_ACTIONS: ReadonlySet<string> = new Set([
  "inbox.reply.rebind", // A-16: only the by-ID approve runs it.
  "calendar.google.connect", "wallet.topup.create", "plan.checkout.create", C.TESTER_CODE_REDEEM_ACTION, "connection.connect",
  "connection.disconnect",
  "catalog.intake.upload", "media.asset.upload", "media.variant.generate", "media.variant.stage", "media.variant.fail",
  "media.variant.reject", "tenant.template.apply", C.OUTREACH_CAMPAIGN_CREATE_ACTION, C.OUTREACH_PROSPECTS_IMPORT_ACTION,
  C.OUTREACH_CAMPAIGN_PAUSE_ACTION, C.OUTREACH_PROSPECT_STOP_ACTION, C.OUTREACH_MAILBOX_CONNECT_ACTION,
  C.OUTREACH_MAILBOX_DISCONNECT_ACTION, C.ORDER_REPLY_DRAFT_ACTION, C.ALERT_DEVICE_ADD_ACTION, C.ALERT_DEVICE_REMOVE_ACTION,
  C.EXPORT_START_ACTION, C.BRIEFING_OPEN_ACTION,
]);
export const cannotBeApproved = (t: string) => isApprovalAction(t) || isSiteAction(t) || NEVER_APPROVED_ACTIONS.has(t);
export function approvalPolicy(
  actionType: string, actionPermissions: Readonly<Record<string, C.Permission>>,
  policies: Readonly<Record<string, ApprovalPolicy>> = APPROVAL_POLICIES,
): ApprovalPolicy | null {
  const own = Object.hasOwn(actionPermissions, actionType) ? actionPermissions[actionType] : undefined;
  if (!own || cannotBeApproved(actionType)) return null;
  return Object.hasOwn(policies, actionType) ? policies[actionType]! : { request: own, required: false };
}
