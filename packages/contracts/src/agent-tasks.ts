import { z } from "zod";
import { followUpRunStatusSchema, followUpStopReasonSchema, type AgentKind, type AgentLane } from "./agents.js";
import {
  actionOutSchema, idSchema, instantSchema, int, intRange, nonnegInt, obj, targetCmd,
} from "./primitives.js";

/** Seats and durable tasks (agents.md G-23..G-27). */
export const SEATS = ["chief_of_staff", "assistant", "sales", "front_desk", "marketer", "bookkeeper"] as const;
export const seatSchema = z.enum(SEATS);
export type Seat = z.infer<typeof seatSchema>;
export const TASK_QUEUE_ACTION = "agent.task.queue", TASK_CANCEL_ACTION = "agent.task.cancel";
export const TASK_CLAIM_ACTION = "agent.task.claim", TASK_EXPIRE_ACTION = "agent.task.expire";
export const TASK_COMPLETE_ACTION = "agent.task.complete", TASK_FAIL_ACTION = "agent.task.fail";
export const TASK_WAIT_ACTION = "agent.task.wait", TASK_SETTLE_ACTION = "agent.task.settle";
export const TASK_WORK_ACTIONS: readonly string[] = Object.freeze([
  TASK_CLAIM_ACTION, TASK_EXPIRE_ACTION, TASK_COMPLETE_ACTION, TASK_FAIL_ACTION, TASK_WAIT_ACTION, TASK_SETTLE_ACTION,
]);
export const TASK_ACTIONS: readonly string[] = Object.freeze([TASK_QUEUE_ACTION, TASK_CANCEL_ACTION, ...TASK_WORK_ACTIONS]);

export interface SeatDefinition {
  /** Every kind sits in one seat and keeps its own principal (G-14). */
  readonly agentKinds: readonly AgentKind[];
  /** All the seat's principal may run; everything else is TenantDenied. */
  readonly actions: readonly string[];
  readonly lane: AgentLane;
}
const seat = (lane: AgentLane, agentKinds: readonly AgentKind[] = [], actions: readonly string[] = []): SeatDefinition =>
  Object.freeze({ lane, agentKinds: Object.freeze([...agentKinds]), actions: Object.freeze([...actions]) });
export const SEAT_CATALOG: Readonly<Record<Seat, SeatDefinition>> = Object.freeze({
  chief_of_staff: seat("personal_data", [], [TASK_QUEUE_ACTION, TASK_CANCEL_ACTION]),
  assistant: seat("personal_data", ["inquiry_followup", "document_intake"], [TASK_QUEUE_ACTION, TASK_CANCEL_ACTION, ...TASK_WORK_ACTIONS]),
  sales: seat("personal_data"),
  front_desk: seat("personal_data", ["appointment_reminder", "review_request", "voice_receptionist"]),
  marketer: seat("no_personal_data"),
  bookkeeper: seat("personal_data"),
});

export const agentTaskTypeSchema = z.enum(["booking_reply", "order_reply", "inquiry_followup_run"]);
export type AgentTaskType = z.infer<typeof agentTaskTypeSchema>;
/** G-24: a customer's text never reaches a task, so each type names its result's IDs, counts and fixed words. */
export type AgentTaskResult = Readonly<Record<string, string | number | boolean | null | undefined>>;
/** The draft it made, if it made one. */
const replyTaskResult = obj({ replyId: idSchema.optional() });
/** G-23, G-27: who does a type, who may queue it, the record IDs it is about and what it may answer. */
export const TASK_CATALOG: Readonly<Record<AgentTaskType, {
  readonly seat: Seat; readonly queuedBy: Seat; readonly input: z.ZodType<Readonly<Record<string, string | undefined>>>;
  readonly result: z.ZodType<AgentTaskResult>;
}>> = {
  booking_reply: { seat: "assistant", queuedBy: "chief_of_staff", result: replyTaskResult, input: obj({
    contactId: idSchema, intakeItemId: idSchema.optional(), bookingId: idSchema.optional(),
  }).refine((v) => v.intakeItemId ?? v.bookingId, "Name the request or the booking to answer") },
  order_reply: { seat: "assistant", queuedBy: "chief_of_staff", result: replyTaskResult, input: obj({
    contactId: idSchema, connectionId: idSchema, orderId: z.string().regex(/^[0-9]{1,20}$/) }) },
  inquiry_followup_run: { seat: "assistant", queuedBy: "assistant", input: obj({ runId: idSchema }), result: obj({
    status: followUpRunStatusSchema, drafted: nonnegInt, skipped: nonnegInt, stopReason: followUpStopReasonSchema.nullable() }) },
};

/** G-26: a type is tried again until it has happened `max` times on one task, after delayMs * 2^(n-1), capped. */
export const TASK_FAILURES = {
  lease_expired: { max: 3, delayMs: 0 }, worker_error: { max: 5, delayMs: 30_000 },
  model_error: { max: 5, delayMs: 60_000 }, model_invalid: { max: 2, delayMs: 0 },
  limit_reached: { max: 8, delayMs: 3_600_000 },
  input_gone: { max: 1, delayMs: 0 }, refused: { max: 1, delayMs: 0 },
} as const;
export type TaskFailure = keyof typeof TASK_FAILURES;
export const TASK_RETRY_MAX_MS = 6 * 3_600_000;
export const taskFailureSchema = z.enum(Object.keys(TASK_FAILURES) as [TaskFailure, ...TaskFailure[]]);
/** After the `n`-th failure of this type: the wait before the next try, or null when the task has failed. */
export const taskRetryDelay = (failure: TaskFailure, n: number): number | null =>
  n >= TASK_FAILURES[failure].max ? null : Math.min(TASK_FAILURES[failure].delayMs * 2 ** (n - 1), TASK_RETRY_MAX_MS);

export const agentTaskStatusSchema = z.enum(["queued", "claimed", "waiting_approval", "done", "failed", "cancelled"]);
export type AgentTaskStatus = z.infer<typeof agentTaskStatusSchema>;
/** The shape every result shares; `complete` also checks the type's own schema. */
export const taskResultSchema = z.record(
  z.string().regex(/^[a-z][A-Za-z]{0,39}$/), z.union([idSchema, int, z.boolean(), z.null(), z.string().regex(/^[a-z][a-z_]{0,39}$/)]),
).refine((r) => Object.keys(r).length <= 20, "Expected at most 20 fields");
export const agentTaskSchema = obj({
  id: idSchema, seat: seatSchema, type: agentTaskTypeSchema, input: z.record(z.string(), z.string()), status: agentTaskStatusSchema,
  requestedBy: idSchema, onBehalfOf: idSchema.nullable(), attempt: nonnegInt, nextAttemptAt: instantSchema,
  leaseExpiresAt: instantSchema.nullable(), approvalId: idSchema.nullable(), lastFailure: taskFailureSchema.nullable(),
  result: taskResultSchema.nullable(), createdAt: instantSchema, finishedAt: instantSchema.nullable(),
});
export type AgentTask = z.infer<typeof agentTaskSchema>;
export const agentTaskOutputSchema = actionOutSchema(agentTaskSchema);

const taskCmd = targetCmd("agent_task", "taskId"), byId = { taskId: idSchema };
const claim = { ...byId, leaseToken: idSchema };
export const queueTaskInputSchema = obj({
  ...byId, type: agentTaskTypeSchema, input: z.record(z.string(), z.string()), onBehalfOf: idSchema.nullable(),
}).superRefine((v, ctx) => {
  const { seat: worker, queuedBy, input } = TASK_CATALOG[v.type], parsed = input.safeParse(v.input);
  if (worker !== queuedBy && v.onBehalfOf === null)
    ctx.addIssue({ code: "custom", message: "A delegated task names the member who asked", path: ["onBehalfOf"] });
  if (!parsed.success) for (const i of parsed.error.issues) ctx.addIssue({ code: "custom", message: i.message, path: ["input", ...i.path] });
});
export const queueTaskCommandSchema = taskCmd(TASK_QUEUE_ACTION, queueTaskInputSchema);
export const cancelTaskCommandSchema = taskCmd(TASK_CANCEL_ACTION, obj(byId));
export const claimTaskCommandSchema = taskCmd(TASK_CLAIM_ACTION, obj({ ...claim, leaseMs: intRange(1_000, 3_600_000) }));
export const expireTaskCommandSchema = taskCmd(TASK_EXPIRE_ACTION, obj({ ...byId, attempt: nonnegInt }));
export const completeTaskCommandSchema = taskCmd(TASK_COMPLETE_ACTION, obj({ ...claim, result: taskResultSchema }));
export const failTaskCommandSchema = taskCmd(TASK_FAIL_ACTION, obj({ ...claim, failure: taskFailureSchema.exclude(["lease_expired"]) }));
export const waitTaskCommandSchema = taskCmd(TASK_WAIT_ACTION, obj({ ...claim, approvalId: idSchema }));
export const settleTaskCommandSchema = taskCmd(TASK_SETTLE_ACTION, obj(byId));
