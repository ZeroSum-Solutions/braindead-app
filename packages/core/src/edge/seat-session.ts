// Seat principals and their task steps (agents.md G-23..G-27).
import * as C from "@zs/contracts";
import { seatActorId } from "../agents/tasks.js";
import { directCommand, parseInput, toJson } from "./dispatch-util.js";
import { derivedId } from "./ids.js";
import { directDispatch, type Authorize, type EdgeDependencies } from "./session.js";

/** G-23: a seat's principal runs only the actions its catalog entry names. */
export const seatAuthorizeFor = (seat: C.Seat): Authorize => async (_tx, b) => {
  if (b.actorId !== seatActorId(b.tenantId, seat) || !C.SEAT_CATALOG[seat].actions.includes(b.actionType)) throw new C.TenantDenied();
};
export interface TaskClaim { readonly task: C.AgentTask; readonly leaseToken: string }
/** Every step has a key made from the task and its attempt, so a repeated call replays and never moves a task twice. */
export function createSeatSession(deps: EdgeDependencies, tenantId: string, seat: C.Seat) {
  const tid = C.uuidSchema.parse(tenantId), actorId = seatActorId(tid, seat);
  const dispatch = directDispatch(deps, tid, actorId, seatAuthorizeFor(seat));
  const run = async (action: string, key: string, taskId: string, rest: object = {}) => parseInput(C.agentTaskOutputSchema,
    await dispatch(directCommand(tid, `agent:task:${key}`, action, "agent_task", taskId, toJson({ taskId, ...rest }))), "result").result;
  const step = (verb: string, action: string, { task, leaseToken }: TaskClaim, rest: object) =>
    run(action, `${verb}:${task.id}:${task.attempt}`, task.id, { leaseToken, ...rest });
  return {
    principal: { tenantId: tid, actorId },
    queue: (key: string, type: C.AgentTaskType, input: Readonly<Record<string, string>>, onBehalfOf: string | null = null) =>
      run(C.TASK_QUEUE_ACTION, `queue:${key}`, derivedId(tid, key, "agent_task"), { type, input, onBehalfOf }),
    async claim(taskId: string, leaseMs: number): Promise<TaskClaim> {
      const leaseToken = deps.generateId();
      return { task: await run(C.TASK_CLAIM_ACTION, `claim:${leaseToken}`, taskId, { leaseToken, leaseMs }), leaseToken };
    },
    complete: (c: TaskClaim, result: Readonly<Record<string, C.JsonValue>> = {}) => step("complete", C.TASK_COMPLETE_ACTION, c, { result }),
    fail: (c: TaskClaim, failure: C.TaskFailure) => step("fail", C.TASK_FAIL_ACTION, c, { failure }),
    waitForApproval: (c: TaskClaim, approvalId: string) => step("wait", C.TASK_WAIT_ACTION, c, { approvalId }),
    expire: (taskId: string, attempt: number) => run(C.TASK_EXPIRE_ACTION, `expire:${taskId}:${attempt}`, taskId, { attempt }),
    settle: (taskId: string) => run(C.TASK_SETTLE_ACTION, `settle:${taskId}`, taskId),
    cancel: (taskId: string) => run(C.TASK_CANCEL_ACTION, `cancel:${taskId}`, taskId),
  };
}
export type SeatSession = ReturnType<typeof createSeatSession>;
