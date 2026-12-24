import {
  discardReplyCommandSchema, draftReplyCommandSchema, replyOutputSchema,
  type DiscardReplyCommand, type DraftReplyCommand, type ReplyOutput,
} from "@zs/contracts";
import type { ActionHandler } from "../actions/dispatch.js";
import { dispatchWith } from "../crm/rows.js";
import {
  DISCARD_REPLY_ACTION, discardReplyHandler, DRAFT_REPLY_ACTION, draftReplyHandler,
  RESUME_REPLY_ACTION, resumeReplyHandler, SEND_REPLY_ACTION, sendReplyHandler,
} from "./replies.js";

export {
  assertOrderReplyAddress, currentEmail, destinationChanged, DISCARD_REPLY_ACTION, DRAFT_REPLY_ACTION, openSendApproval, orderReplyLock, replySendPayload,
  requireEmail, RESUME_REPLY_ACTION, SEND_REPLY_ACTION, settleReplyDelivery, type SendApproval,
} from "./replies.js";
/** M3c inbox actions (inbox-home.md I-5..I-7); send runs only under a stored approval (I-6). */
export const inboxHandlers: Readonly<Record<string, ActionHandler>> = Object.freeze({
  [DRAFT_REPLY_ACTION]: draftReplyHandler, [SEND_REPLY_ACTION]: sendReplyHandler,
  [DISCARD_REPLY_ACTION]: discardReplyHandler, [RESUME_REPLY_ACTION]: resumeReplyHandler,
});
export const draftReply = dispatchWith<DraftReplyCommand, ReplyOutput>(draftReplyCommandSchema, replyOutputSchema);
export const discardReply = dispatchWith<DiscardReplyCommand, ReplyOutput>(discardReplyCommandSchema, replyOutputSchema);
