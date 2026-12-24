// inbox.reply.rebind (approvals.md A-16): a send whose customer address changed goes back to the queue.
import * as C from "@zs/contracts";
import { qFirst } from "../common.js";
import { actionHandler, ownedTarget } from "../crm/rows.js";
import { REBIND_REPLY_ACTION, replySendPayload, SEND_REPLY_ACTION } from "../inbox/replies.js";
import { approvalRecord, insertApproval, loadApproval } from "./records.js";

/** Withdraws the request that names the old address and asks again for the current one, in one transaction. The new
 *  request keeps who asked, the summary and how long it stays open. */
export const rebindReplyHandler = actionHandler(
  ownedTarget("inbox_replies", "inbox_reply", `${REBIND_REPLY_ACTION} requires an inbox_reply target`), C.rebindReplyCommandSchema,
  async ({ tx, binding: { tenantId: t, actorId }, clock, payload: p }) => {
    // The approval before the reply, in the order a send locks them, so the two cannot deadlock.
    const stale = await loadApproval(tx, t, p.approvalId, "update");
    if (!stale || stale.action_type !== SEND_REPLY_ACTION || stale.target_type !== "inbox_reply" || stale.target_id !== p.replyId)
      throw new C.TenantDenied();
    // The reply answers first: a discard withdraws its approval too. A sent one also means the approval's send already ran.
    const reply = (await qFirst<{ status: C.ReplyStatus }>(tx,
      "SELECT status FROM inbox_replies WHERE tenant_id=$1 AND id=$2 FOR UPDATE", [t, p.replyId]))!;
    if (reply.status !== "draft") throw new C.Conflict("The reply is no longer a draft", { reason: "not_draft", status: reply.status });
    if (stale.status !== "pending" && stale.status !== "approved")
      throw new C.Conflict("The approval was already decided", { reason: "approval_not_pending" });
    const next = await replySendPayload(tx, t, p.replyId);
    if (((stale.payload as { destination?: string | null }).destination ?? null) === next.destination)
      throw new C.Conflict("The customer's address is the one this approval names", { reason: "destination_unchanged" });
    const now = clock(); // After the locks, so that waiting for them does not shorten the new request.
    await tx.query(`UPDATE approvals SET status='revoked',revoked_by=$3,revoked_at=$4,revoke_note='destination_changed'
      WHERE tenant_id=$1 AND id=$2`, [t, stale.id, actorId, now]);
    await insertApproval(tx, t, stale.requested_by, now, { approvalId: p.nextApprovalId, summary: stale.summary,
      expiresInMinutes: (stale.expires_at.getTime() - stale.requested_at.getTime()) / 60_000,
      action: { actionType: SEND_REPLY_ACTION, target: { type: "inbox_reply", id: p.replyId }, payload: next } });
    return { result: approvalRecord((await loadApproval(tx, t, p.nextApprovalId))!, now), event: { type: "approval.requested",
      payload: { approvalId: p.nextApprovalId, actionType: SEND_REPLY_ACTION, requestedBy: stale.requested_by, replaces: stale.id } } };
  });
