// Inbox reply workflows (inbox-home.md I-5..I-7, approvals.md A-5..A-8, A-16).
import * as C from "@zs/contracts";
import type { Transaction, TransactionOptions } from "@zs/db";
import { readClock } from "../booking/slots.js";
import { qFirst } from "../common.js";
import {
  RESUME_REPLY_ACTION, SEND_REPLY_ACTION, assertOrderReplyAddress, currentEmail, destinationChanged, discardReply, draftReply, openSendApproval,
  orderReplyLock,
} from "../inbox/index.js";
import type { MemberAccess } from "../members/access.js";
import { loadReply } from "../reads/inbox.js";
import { approvalReq, keyedEnvelope, parseId, parseInput, parseKey, toJson } from "./dispatch-util.js";
import { derivedId } from "./ids.js";

export interface ReplyFlowHost {
  readonly tenantId: string; readonly actorId: string; readonly clock: { now(): Date };
  readonly run: (cmd: C.ActionCommand) => Promise<C.ActionResult>;
  readonly runApproved: (approvalId: string) => Promise<C.ActionResult>;
  readonly read: <T>(
    p: C.Permission | null, work: (tx: Transaction, a: MemberAccess) => Promise<T>, o?: TransactionOptions,
  ) => Promise<T>;
}
const SQL_BOUND = `SELECT a.id FROM actions x JOIN approvals a ON a.tenant_id=x.tenant_id
  AND a.id::text=lower(x.payload->>'approvalId') WHERE x.tenant_id=$1 AND x.idempotency_key=$2
  AND x.action_type IN ('approval.approve',$3) AND a.action_type=$4 AND a.target_type='inbox_reply' AND a.target_id=$5`;
const SQL_REBOUND = `SELECT a.target_id FROM actions x JOIN approvals a ON a.tenant_id=x.tenant_id
  AND a.id::text=lower(x.payload->>'approvalId') WHERE x.tenant_id=$1
  AND ((x.idempotency_key=$2 AND x.action_type='approval.request')
    OR (x.idempotency_key=$3 AND x.action_type='approval.revoke'))
  AND a.action_type=$4 AND a.target_type='inbox_reply'`;
/** The request this key made for a call that then approved nothing. A key that ran an action of its own is not that. */
const SQL_ASKED = `SELECT a.target_id, a.payload->>'destination' AS destination FROM actions x JOIN approvals a ON a.tenant_id=x.tenant_id
  AND a.id::text=lower(x.payload->>'approvalId') WHERE x.tenant_id=$1 AND x.idempotency_key=$2 AND x.action_type='approval.request'
  AND a.action_type=$3 AND a.target_type='inbox_reply'
  AND NOT EXISTS (SELECT 1 FROM actions y WHERE y.tenant_id=$1 AND y.idempotency_key=$4)`;
const SQL_PREV = `SELECT payload->>'destination' AS destination FROM approvals
  WHERE tenant_id=$1 AND action_type=$2 AND target_type='inbox_reply' AND target_id=$3
  ORDER BY requested_at DESC,id DESC LIMIT 1`;
export function createReplyMethods(host: ReplyFlowHost) {
  const { tenantId, actorId, clock, run, runApproved, read } = host, ctx = { dispatch: run };
  const env = <T extends "inbox_reply" | "approval">(k: string, t: T, id?: string) => keyedEnvelope(tenantId, k, t, id);
  // Reserved `inbox:` prefix prevents callers from pre-claiming step keys.
  const stepKey = (k: string, step: string) => `inbox:${step}:${derivedId(tenantId, k, step)}`;
  const propose = async (reply: C.ReplyRecord, key: string) => {
    const { id, ...rest } = env(key, "approval");
    const req = approvalReq(SEND_REPLY_ACTION, "inbox_reply", reply.id, { replyId: reply.id }, `Send the reply "${reply.subject}"`);
    return parseInput(C.approvalOutputSchema,
      await run({ actionType: "approval.request", ...rest, payload: { approvalId: id, ...req } }), "result").result;
  };
  const revoke = (staleId: string, key: string, note?: string) => {
    const { id: _id, ...rest } = env(key, "approval", staleId);
    return run({ actionType: "approval.revoke", ...rest, payload: toJson({ approvalId: staleId, note }) });
  };
  return {
    async draftReply(body: unknown, key: unknown) {
      const req = parseInput(C.draftReplyRequestSchema, body), { id, ...rest } = env(parseKey(key), "inbox_reply");
      const draft = await draftReply({ actionType: "inbox.reply.draft", ...rest, payload: { replyId: id, ...req } }, ctx);
      await propose(draft.result, stepKey(rest.idempotencyKey, "propose"));
      return draft;
    },
    /** I-6, A-16: approve open proposal (or re-propose on address change -> 409) and run send. */
    async approveReply(replyId: unknown, body: unknown, key: unknown) {
      const id = parseId(replyId, "reply ID"), req = parseInput(C.approveReplyRequestSchema, body);
      const k = parseKey(key), now = new Date(readClock(clock)), copyId = env(stepKey(id, "redraft"), "inbox_reply").id;
      const st = await read("approve", async (tx) => {
        const reply = await loadReply(tx, tenantId, id);
        const bound = (await qFirst<{ id: string }>(tx,
          SQL_BOUND, [tenantId, k, RESUME_REPLY_ACTION, SEND_REPLY_ACTION, id]))?.id ?? null;
        const copy = reply?.status === "failed" && reply.deliveryReason === "destination_changed"
          ? await loadReply(tx, tenantId, copyId) : null;
        const copyOpen = copy ? await openSendApproval(tx, tenantId, copyId, now) : null;
        const current = reply ? await currentEmail(tx, tenantId, reply.contactId) : null;
        const lock = await orderReplyLock(tx, tenantId, id);
        const open = await openSendApproval(tx, tenantId, id, now);
        const previous = open ? null : (await qFirst<{ destination: string | null }>(tx,
          SQL_PREV, [tenantId, SEND_REPLY_ACTION, id])) ?? null;
        // Last: a request that this key made or moved, and that the two reads above saw, always shows here too, also when it
        // was committed just now.
        const rebound = (await qFirst<{ target_id: string }>(tx,
          SQL_REBOUND, [tenantId, stepKey(k, "repropose"), stepKey(k, "rebind"), SEND_REPLY_ACTION]))?.target_id ?? null;
        const asked = await qFirst<{ target_id: string; destination: string | null }>(tx,
          SQL_ASKED, [tenantId, stepKey(k, "propose"), SEND_REPLY_ACTION, k]);
        return { reply, open, bound, current, lock, rebound, asked, previous, copy, copyOpen };
      });
      const { reply, open, bound, current, lock, rebound, asked, previous, copy, copyOpen } = st;
      if (!reply) throw new C.TenantDenied();
      const needsEmail = () => {
        if (current === null) throw new C.Conflict("The customer has no email address to reply to", { reason: "no_email" });
      };
      const repropose = async (target: C.ReplyRecord, sk: string, extra?: { replyId?: string }) => {
        const fresh = await propose(target, sk);
        return destinationChanged(fresh.send?.destination ?? null, { ...extra, approvalId: fresh.id });
      };
      const rebind = async (staleId: string) =>
        (await revoke(staleId, stepKey(k, "rebind"), "destination_changed"), repropose(reply, stepKey(k, "repropose")));
      const usedFor = rebound ?? asked?.target_id ?? id;
      if (usedFor !== id) throw new C.IdempotencyConflict("This Idempotency-Key was used for another reply");
      if (rebound !== null) throw await repropose(reply, stepKey(k, "repropose"));
      // The first call may have refused this request for its address, and its answer may be lost: only a caller that names
      // the address goes on to approve it. One that names the current address gets a request for that one below. An order
      // reply has one address, so there is nothing to refuse.
      if (asked && !lock && reply.status === "draft" && asked.destination !== req.destination && req.destination !== current)
        throw await repropose(reply, stepKey(k, "propose"));
      const retry = bound !== null;
      if (!retry && reply.status === "failed" && reply.deliveryReason === "destination_changed") {
        assertOrderReplyAddress(lock, null); // connections.md C-33: an order reply is never drafted again for another address.
        if (copy) throw copyOpen ? destinationChanged(copyOpen.destination, { replyId: copy.id, approvalId: copyOpen.id })
          : await repropose(copy, stepKey(k, "redraft-propose"), { replyId: copy.id });
        needsEmail();
        const { id: _c, ...step } = env(stepKey(id, "redraft"), "inbox_reply");
        const drafted = await draftReply({ actionType: "inbox.reply.draft", ...step,
          payload: { replyId: copyId, contactId: reply.contactId, subject: reply.subject, body: reply.body } }, ctx);
        throw await repropose(drafted.result, stepKey(id, "redraft-propose"), { replyId: drafted.result.id });
      }
      if (!retry) {
        if (reply.status !== "draft") throw new C.Conflict("The reply is no longer a draft", { reason: "not_draft", status: reply.status });
        if (!lock) needsEmail();
        if (open?.status === "approved" && open.decidedBy !== actorId)
          throw new C.Conflict("Another owner approved this reply", { reason: "approved_by_other", approvedBy: open.decidedBy });
        assertOrderReplyAddress(lock, current); // C-33: nor proposed again for one.
        if (open && open.destination !== current) throw await rebind(open.id);
        const last = asked ?? previous; // Asking again with this key would only give its own request back.
        if (!open && last && last.destination !== current) throw await repropose(reply, stepKey(k, "repropose"));
        if (req.destination !== undefined && req.destination !== current) throw destinationChanged(current);
      }
      let approvalId = bound ?? open?.id;
      if (!retry && open?.status === "approved") {
        const { id: _id, ...rest } = env(k, "inbox_reply", id);
        await run({ actionType: RESUME_REPLY_ACTION, ...rest, payload: { replyId: id, approvalId: open.id } });
      } else if (!retry) {
        if (approvalId === undefined) {
          const created = await propose(reply, stepKey(k, "propose"));
          if ((created.send?.destination ?? null) !== (req.destination !== undefined ? req.destination : current))
            throw destinationChanged(created.send?.destination ?? null, { approvalId: created.id });
          approvalId = created.id;
        }
        const { id: _id, ...rest } = env(k, "approval", approvalId);
        await run({ actionType: "approval.approve", ...rest, payload: { approvalId } });
      }
      try { return parseInput(C.replyOutputSchema, await runApproved(approvalId!), "result"); }
      catch (err) {
        if (retry || !(err instanceof C.Conflict) || err.details.reason !== "destination_changed") throw err;
        throw await rebind(approvalId!);
      }
    },
    async discardReply(replyId: unknown, body: unknown, key: unknown) {
      const id = parseId(replyId, "reply ID");
      parseInput(C.replyStepRequestSchema, body);
      const { id: _id, ...rest } = env(parseKey(key), "inbox_reply", id);
      const discarded = await discardReply({ actionType: "inbox.reply.discard", ...rest, payload: { replyId: id } }, ctx);
      const { access, open } = await read("inbox.drafts", async (tx, a) =>
        ({ access: a, open: await openSendApproval(tx, tenantId, id, new Date(readClock(clock))) }));
      if (open && (C.roleCan(access.role, "approve") || (open.status === "pending" && open.requestedBy === actorId)))
        // Withdrawn already, by another member or by an erasure (connections.md C-34), is what this step is for.
        await revoke(open.id, stepKey(rest.idempotencyKey, "withdraw")).catch((e: unknown) => {
          if (!(e instanceof C.Conflict) || e.details.reason !== "approval_not_revocable") throw e;
        });
      return discarded;
    },
  };
}
