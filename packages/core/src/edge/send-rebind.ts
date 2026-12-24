// Approving a send by its approval ID when the customer's address changed (approvals.md A-6, A-16).
import * as C from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { qFirst } from "../common.js";
import { destinationChanged, REBIND_REPLY_ACTION, SEND_REPLY_ACTION } from "../inbox/index.js";
import { keyedEnvelope, parseInput } from "./dispatch-util.js";
import { derivedId } from "./ids.js";
import type { ReplyFlowHost } from "./reply-flow.js";

const conflictReason = (e: unknown) => e instanceof C.Conflict ? e.details.reason : null;

export function createSendRebind({ tenantId, run, runApproved, read }: Pick<ReplyFlowHost, "tenantId" | "run" | "runApproved" | "read">) {
  // One key moves one request. `inbox:` is reserved, so no caller can name this key.
  const stepKey = (k: string) => `inbox:move:${derivedId(tenantId, k, "move")}`;
  /** One action (A-16): a failure leaves the request as it was, a retry with the same key replays the answer, and the
   *  same key for another request is an IdempotencyConflict. */
  const rebind = async (approvalId: string, replyId: string, k: string) => {
    const key = stepKey(k), { id: _id, ...rest } = keyedEnvelope(tenantId, key, "inbox_reply", replyId);
    const next = parseInput(C.approvalOutputSchema, await run({ actionType: REBIND_REPLY_ACTION, ...rest,
      payload: { replyId, approvalId, nextApprovalId: keyedEnvelope(tenantId, key, "approval").id } }), "result").result;
    return destinationChanged(next.send?.destination ?? null, { approvalId: next.id });
  };
  return {
    /** The reply whose request a call with this key already moved: `rebind` then answers for this approval. */
    moved: async (tx: Transaction, k: string) => (await qFirst<{ id: string }>(tx,
      "SELECT target->>'id' AS id FROM actions WHERE tenant_id=$1 AND idempotency_key=$2", [tenantId, stepKey(k)]))?.id ?? null,
    rebind,
    /** A-7. A send refused for its address, or one that another call moved first, answers through `rebind`. */
    async run(approvalId: string, k: string): Promise<C.ActionResult> {
      try { return await runApproved(approvalId); }
      catch (err) {
        const reason = conflictReason(err);
        if (reason !== "destination_changed" && reason !== "approval_not_approved") throw err;
        const reply = await read("approve", (tx) => qFirst<{ id: string }>(tx, `SELECT target_id AS id FROM approvals
          WHERE tenant_id=$1 AND id=$2 AND action_type=$3 AND target_type='inbox_reply'
            AND ($4 OR revoke_note='destination_changed')`, [tenantId, approvalId, SEND_REPLY_ACTION, reason === "destination_changed"]));
        if (!reply) throw err;
        const moved = await rebind(approvalId, reply.id, k).catch((e: unknown) => {
          if (conflictReason(e) !== "destination_unchanged") throw e;
        });
        if (moved) throw moved;
        return await runApproved(approvalId); // The address came back meanwhile, so the approval names the right one again.
      }
    },
  };
}
