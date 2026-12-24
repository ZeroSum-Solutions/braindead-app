import { z } from "zod";
import {
  actionOutSchema, emptyObjectSchema, idSchema, nonnegInt, obj, pageQuerySchema, pageSchema, postgresText, targetCmd,
} from "./primitives.js";
import { bookingInstantSchema } from "./booking.js";
import { crmInstantSchema } from "./crm.js";
import { intakeChannelSchema, intakeStatusSchema } from "./intake.js";
import { deliveryFinalReasonSchema, sendDestinationSchema } from "./delivery.js";

/** M3c Inbox v1 (inbox-home.md I-1..I-9). */
export const replyStatusSchema = z.enum(["draft", "approved", "sent", "failed", "discarded"]);
export const replyChannelSchema = z.enum(["email"]);
export const MAX_REPLY_LENGTH = 5000;
export const MAX_SUBJECT_LENGTH = 200;
export const replySubjectSchema = postgresText(0, MAX_SUBJECT_LENGTH * 2, "Invalid Postgres text")
  .transform((v) => v.trim())
  .pipe(z.string().min(1, "Write a subject").max(MAX_SUBJECT_LENGTH).regex(/^[^\r\n]*$/, "A subject is one line"));
export const replyBodySchema = postgresText(0, MAX_REPLY_LENGTH * 2, "Invalid Postgres text")
  .transform((v) => v.trim()).pipe(z.string().min(1, "Write a reply first").max(MAX_REPLY_LENGTH));
export const threadIdSchema = z.string()
  .regex(/^[cve]_[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/, "Not a thread ID")
  .transform((v) => v.toLowerCase());
export const threadKindSchema = z.enum(["customer", "visitor", "sender"]);

const replyCmd = targetCmd("inbox_reply", "replyId");
export const draftReplyInputSchema = obj({
  replyId: idSchema, contactId: idSchema, subject: replySubjectSchema.nullable(), body: replyBodySchema,
});
export const draftReplyCommandSchema = replyCmd("inbox.reply.draft", draftReplyInputSchema);
export const replyRefInputSchema = obj({ replyId: idSchema });
export const resumeReplyInputSchema = obj({ replyId: idSchema, approvalId: idSchema });
export const resumeReplyCommandSchema = replyCmd("inbox.reply.resume", resumeReplyInputSchema);
/** A-16: withdraws a send bound to an address the customer left, and asks again for the current one. */
export const rebindReplyInputSchema = obj({ replyId: idSchema, approvalId: idSchema, nextApprovalId: idSchema });
export const rebindReplyCommandSchema = replyCmd("inbox.reply.rebind", rebindReplyInputSchema);
/** A-16: binds approved destination; absent only on pre-A-16 proposals (refused destination_changed). */
export const sendReplyInputSchema = obj({ replyId: idSchema, destination: z.lazy(() => sendDestinationSchema).nullable().optional() });
export const sendReplyCommandSchema = replyCmd("inbox.reply.send", sendReplyInputSchema);
export const discardReplyCommandSchema = replyCmd("inbox.reply.discard", replyRefInputSchema);

export const replyActorSchema = obj({ userId: idSchema, email: z.string().nullable() });
export const replyRecordSchema = obj({
  id: idSchema, tenantId: idSchema, contactId: idSchema, channel: replyChannelSchema, subject: z.string(), body: z.string(),
  status: replyStatusSchema, draftedBy: replyActorSchema, createdAt: crmInstantSchema, approvedBy: replyActorSchema.nullable(),
  approvedAt: crmInstantSchema.nullable(), discardedAt: crmInstantSchema.nullable(), settledAt: crmInstantSchema.nullable(),
  deliveryReason: z.lazy(() => deliveryFinalReasonSchema).nullable().default(null),
});
export type ReplyRecord = z.infer<typeof replyRecordSchema>;
export const replyOutputSchema = actionOutSchema(replyRecordSchema);
export const draftReplyRequestSchema = obj({
  contactId: idSchema, subject: replySubjectSchema.nullable().default(null), body: replyBodySchema,
});
export const replyStepRequestSchema = emptyObjectSchema;
export const approveReplyRequestSchema = obj({ destination: z.lazy(() => sendDestinationSchema).optional() });

export const threadSummarySchema = obj({
  id: z.string(), kind: threadKindSchema, contactId: idSchema.nullable(), intakeItemId: idSchema.nullable(),
  name: z.string(), email: z.string().nullable(), preview: z.string().nullable(), lastActivityAt: crmInstantSchema,
  needsReply: z.boolean(), needsReview: z.boolean(), drafts: nonnegInt,
});
export type ThreadSummary = z.infer<typeof threadSummarySchema>;
export const threadPageSchema = pageSchema(threadSummarySchema);
export type ThreadPage = z.infer<typeof threadPageSchema>;
export const listThreadsQuerySchema = pageQuerySchema;
export type ListThreadsQuery = z.infer<typeof listThreadsQuerySchema>;
export const requestEntrySchema = obj({
  type: z.literal("request"), id: idSchema, at: crmInstantSchema, channel: intakeChannelSchema,
  status: intakeStatusSchema, name: z.string(), notes: z.string().nullable(),
  booking: obj({ id: idSchema, resourceId: idSchema, startsAt: bookingInstantSchema, endsAt: bookingInstantSchema }).nullable(),
});
/** `addressLocked` (connections.md C-33): this reply can go only to the address its order was placed from. Left out for every other reply. */
export const replyEntrySchema = obj({
  type: z.literal("reply"), at: crmInstantSchema, reply: replyRecordSchema, addressLocked: z.literal(true).optional(),
});
export const emailEntrySchema = obj({
  type: z.literal("email"), id: idSchema, at: crmInstantSchema, fromAddress: z.string(),
  fromName: z.string().nullable(), subject: z.string().nullable(), contentPending: z.boolean(),
});
export const threadEntrySchema = z.discriminatedUnion("type", [requestEntrySchema, replyEntrySchema, emailEntrySchema]);
export type ThreadEntry = z.infer<typeof threadEntrySchema>;
export const THREAD_ENTRY_LIMIT = 200;
export const threadDetailSchema = obj({
  ...threadSummarySchema.shape, phone: z.string().nullable(), entries: z.array(threadEntrySchema), olderEntries: z.boolean(),
});
export type ThreadDetail = z.infer<typeof threadDetailSchema>;
export type DiscardReplyCommand = z.infer<typeof discardReplyCommandSchema>;
export type DraftReplyCommand = z.infer<typeof draftReplyCommandSchema>; export type EmailEntry = z.infer<typeof emailEntrySchema>;
export type ReplyActor = z.infer<typeof replyActorSchema>; export type ReplyEntry = z.infer<typeof replyEntrySchema>;
export type ReplyOutput = z.infer<typeof replyOutputSchema>; export type ReplyStatus = z.infer<typeof replyStatusSchema>;
export type RequestEntry = z.infer<typeof requestEntrySchema>; export type ThreadId = z.infer<typeof threadIdSchema>;
export type ThreadKind = z.infer<typeof threadKindSchema>;
