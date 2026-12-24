// Inbox replies (inbox-home.md I-4..I-7). Approved sends hand off to the outbox atomically.
import {
  Conflict, discardReplyCommandSchema, draftReplyCommandSchema, MAX_SUBJECT_LENGTH, MESSAGE_SEND_REQUESTED,
  replySubjectSchema, resumeReplyCommandSchema, sendReplyCommandSchema, TenantDenied, uuidSchema, ValidationFailed,
  type JsonValue, type MessageSendRequested, type ReplyRecord, type ReplyStatus,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { requireReplyRunning } from "../agents/stop.js";
import { pgErrCode, qFirst, readLocked } from "../common.js";
import { actionHandler, createTarget, idInUse, ownedTarget, rowOwned } from "../crm/rows.js";
import { channelDestination } from "../delivery/policy.js";
import { orderReplyApprovalId } from "../edge/ids.js";
import { loadReply } from "../reads/inbox.js";

export const DRAFT_REPLY_ACTION = "inbox.reply.draft", SEND_REPLY_ACTION = "inbox.reply.send"; // I-6: approval-gated.
export const DISCARD_REPLY_ACTION = "inbox.reply.discard", RESUME_REPLY_ACTION = "inbox.reply.resume";
export const REBIND_REPLY_ACTION = "inbox.reply.rebind"; // A-16; its handler is in approvals/rebind.ts.
/** D-6 rev 6: customer's normalized email right now, or null if none is usable. */
export async function currentEmail(tx: Transaction, t: string, contactId: string): Promise<string | null> {
  const c = await qFirst<{ normalized_email: string | null; e164_phone: string | null }>(tx,
    "SELECT normalized_email, e164_phone FROM crm_contacts WHERE tenant_id=$1 AND id=$2", [t, contactId]);
  return c ? channelDestination("email", c) : null;
}
/** I-6: email is the only reply channel in v1. */
export async function requireEmail(tx: Transaction, t: string, contactId: string): Promise<string> {
  const email = await currentEmail(tx, t, contactId);
  if (email === null) throw new Conflict("The customer has no email address to reply to", { reason: "no_email" });
  return email;
}
type OrderReplyLock = { readonly destination: string | null } | undefined;
/** `hold` keeps an erasure of the order (C-34) waiting until this transaction ends, or this one until the erasure has. */
export const orderReplyLock = (tx: Transaction, t: string, replyId: string, hold = false): Promise<OrderReplyLock> => {
  const read = () => qFirst<{ destination: string | null }>(tx,
    `SELECT payload->>'destination' AS destination FROM approvals WHERE tenant_id=$1 AND id=$2${hold ? " FOR SHARE" : ""}`,
    [t, orderReplyApprovalId(t, replyId)]);
  return hold ? readLocked(read) : read();
};
/** C-33, the address lock: refuses an order reply for any address but the one its order was placed from. Any other reply passes. */
export function assertOrderReplyAddress(lock: OrderReplyLock, address: string | null): void {
  if (lock && (address === null || lock.destination !== address))
    throw new Conflict("This order reply can go only to the address the order was placed from; look the order up again",
      { reason: "order_reply_address" });
}
/** connections.md C-34: a proposal about an order reply waits for an erasure or holds it off, and is refused once the reply has ended. */
export async function holdOrderReply(tx: Transaction, t: string, replyId: string) {
  if (!(await orderReplyLock(tx, t, replyId, true))) return;
  const r = await qFirst<{ status: ReplyStatus }>(tx, "SELECT status FROM inbox_replies WHERE tenant_id=$1 AND id=$2", [t, replyId]);
  if (r?.status !== "draft") throw new Conflict("The reply is no longer a draft", { reason: "not_draft", status: r?.status ?? null });
}
/** A-16: approval payload binds the customer's address alongside the reply's fixed text. */
export async function replySendPayload(tx: Transaction, t: string, replyId: string) {
  const r = await qFirst<{ contact_id: string }>(tx,
    "SELECT contact_id FROM inbox_replies WHERE tenant_id=$1 AND id=$2", [t, replyId]);
  const destination = r ? await currentEmail(tx, t, r.contact_id) : null;
  assertOrderReplyAddress(await orderReplyLock(tx, t, replyId), destination);
  return { replyId, destination };
}
export const destinationChanged = (destination: string | null, details: Record<string, unknown> = {}) =>
  new Conflict("The customer's address changed after this send was proposed; approve it again for the new address",
    { reason: "destination_changed", destination, ...details });
const WRONG_TARGET = "Inbox reply actions require an inbox_reply target";
interface DraftRow { status: ReplyStatus; contact_id: string; subject: string; body: string }
const replyResult = async (tx: Transaction, t: string, id: string): Promise<{ result: ReplyRecord }> => {
  const reply = await loadReply(tx, t, id);
  if (!reply) throw new TenantDenied();
  return { result: reply };
};
const draftActionHandler = <P extends { replyId: string }>(
  schema: Parameters<typeof actionHandler<P>>[1],
  apply: (ctx: { tx: Transaction; t: string; actorId: string; now: Date; payload: P; draft: DraftRow }) =>
    Promise<{ type: string; payload: JsonValue } | void>,
) => actionHandler(ownedTarget("inbox_replies", "inbox_reply", WRONG_TARGET), schema,
  async ({ tx, binding: { tenantId: t, actorId }, now, payload }) => {
    const draft = await readLocked(() => qFirst<DraftRow>(tx,
      "SELECT status, contact_id, subject, body FROM inbox_replies WHERE tenant_id=$1 AND id=$2 FOR UPDATE", [t, payload.replyId]));
    if (!draft) throw new TenantDenied();
    if (draft.status !== "draft") throw new Conflict("The reply is no longer a draft", { reason: "not_draft", status: draft.status });
    const event = await apply({ tx, t, actorId, now, payload, draft });
    return { ...(await replyResult(tx, t, payload.replyId)), ...(event ? { event } : {}) };
  });
const defaultSubject = (businessName: string): string => {
  const s = replySubjectSchema.safeParse(`Message from ${businessName.replace(/\s+/g, " ").trim()}`.slice(0, MAX_SUBJECT_LENGTH));
  if (!s.success) throw new ValidationFailed("The business name cannot make a subject");
  return s.data;
};
export const draftReplyHandler = actionHandler(createTarget("inbox_replies", "inbox_reply", "reply", WRONG_TARGET),
  draftReplyCommandSchema, async ({ tx, binding: { tenantId: t, actorId }, now, payload: p }) => {
    if (!(await rowOwned(tx, "SELECT 1 FROM crm_contacts WHERE tenant_id=$1 AND id=$2", [t, p.contactId])))
      throw new TenantDenied("Contact is not owned by this tenant");
    const subject = p.subject ?? defaultSubject((await qFirst<{ name: string }>(tx,
      "SELECT name FROM tenants WHERE tenant_id=$1", [t]))!.name);
    try {
      await tx.query(`INSERT INTO inbox_replies (tenant_id,id,contact_id,channel,subject,body,drafted_by,created_at)
         VALUES ($1,$2,$3,'email',$4,$5,$6,$7)`, [t, p.replyId, p.contactId, subject, p.body, actorId, now]);
    } catch (e) { if (pgErrCode(e) === "23505") throw idInUse("reply"); throw e; }
    return replyResult(tx, t, p.replyId);
  });
export const sendReplyHandler = draftActionHandler(sendReplyCommandSchema, async ({ tx, t, actorId, now, payload: p, draft }) => {
  await requireReplyRunning(tx, t, p.replyId);
  // A-16 / D-6: verify current email still matches the approved destination.
  const destination = await currentEmail(tx, t, draft.contact_id);
  assertOrderReplyAddress(await orderReplyLock(tx, t, p.replyId), destination);
  if (destination === null && !p.destination) await requireEmail(tx, t, draft.contact_id);
  if (!p.destination || p.destination !== destination) throw destinationChanged(destination);
  await tx.query("UPDATE inbox_replies SET status='approved', approved_by=$3, approved_at=$4 WHERE tenant_id=$1 AND id=$2",
    [t, p.replyId, actorId, now]);
  const event: MessageSendRequested = {
    messageId: p.replyId, contactId: draft.contact_id, channel: "email", purpose: "transactional",
    subject: draft.subject, body: draft.body, destination,
  };
  return { type: MESSAGE_SEND_REQUESTED, payload: { ...event } };
});
/** I-6: binds a caller's retry key to an already-approved, unexecuted send owned by this actor. */
export const resumeReplyHandler = draftActionHandler(resumeReplyCommandSchema, async ({ tx, t, actorId, payload: p }) => {
  const a = await qFirst<{ status: string; decided_by: string | null; executed: boolean }>(tx,
    `SELECT a.status, a.decided_by, EXISTS (SELECT 1 FROM actions x
        WHERE x.tenant_id = a.tenant_id AND (x.approval_reference->>'id')::uuid = a.id) AS executed
       FROM approvals a WHERE a.tenant_id=$1 AND a.id=$2 AND a.action_type=$3 AND a.target_type='inbox_reply' AND a.target_id=$4`,
    [t, p.approvalId, SEND_REPLY_ACTION, p.replyId]);
  if (!a || a.status !== "approved" || a.decided_by !== actorId || a.executed)
    throw new Conflict("The approval is not approved", { reason: "approval_not_approved" });
});
export const discardReplyHandler = draftActionHandler(discardReplyCommandSchema, async ({ tx, t, actorId, now, payload: p }) => {
  await tx.query("UPDATE inbox_replies SET status='discarded', discarded_by=$3, discarded_at=$4 WHERE tenant_id=$1 AND id=$2",
    [t, p.replyId, actorId, now]);
});
export interface SendApproval {
  readonly id: string; readonly status: "pending" | "approved"; readonly requestedBy: string;
  readonly decidedBy: string | null; readonly destination: string | null; // A-16 bound address.
}
export async function openSendApproval(tx: Transaction, t: string, replyId: string, now: Date): Promise<SendApproval | null> {
  const r = await qFirst<{
    id: string; status: "pending" | "approved"; requested_by: string; decided_by: string | null; destination: string | null;
  }>(tx, `SELECT id, status, requested_by, decided_by, payload->>'destination' AS destination FROM approvals
      WHERE tenant_id=$1 AND action_type=$2 AND target_type='inbox_reply' AND target_id=$3
        AND status IN ('pending','approved') AND expires_at > $4 ORDER BY requested_at DESC, id DESC LIMIT 1`,
    [t, SEND_REPLY_ACTION, replyId, now]);
  return r ? { id: r.id, status: r.status, requestedBy: r.requested_by, decidedBy: r.decided_by, destination: r.destination } : null;
}
/** I-6: delivery worker settle hook (service role); non-UUID IDs safely return false. */
export async function settleReplyDelivery(
  tx: Transaction, tenantId: string, replyId: string, outcome: "sent" | "failed", at: Date,
): Promise<boolean> {
  if (!Number.isFinite(at.getTime())) throw new ValidationFailed("Invalid settle time");
  if (!uuidSchema.safeParse(replyId).success || !uuidSchema.safeParse(tenantId).success) return false;
  return rowOwned(tx, "UPDATE inbox_replies SET status=$3, settled_at=$4 WHERE tenant_id=$1 AND id=$2 AND status='approved'",
    [tenantId, replyId, outcome, at]);
}
