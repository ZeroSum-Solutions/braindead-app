/** Demo action log (backlog B05): fixed week of receipts, newest first, keyset-paged by cursor. */
import * as C from "@zs/contracts";
import { ApiError } from "../errors";
import { ACTION_PAGE_SIZE } from "../types";
import { contactId } from "./seed";
import * as S from "./shared";

type Actor = C.ActionLogEntry["actor"];
const OWNER: Actor = { kind: "person", memberId: "4c2e8a10-6b3d-4f5a-9e71-0d2c4b6a8e01", role: "owner" };
const STAFF: Actor = { kind: "person", memberId: "4c2e8a10-6b3d-4f5a-9e71-0d2c4b6a8e02", role: "staff" };
const FOLLOW_UP: Actor = { kind: "agent", agent: "inquiry_followup" };
const REMINDER: Actor = { kind: "agent", agent: "appointment_reminder" };
const INTAKE: Actor = { kind: "system", name: "public_intake" };
const TRANSCRIPTION: Actor = { kind: "system", name: "transcription" };
export const DEMO_APPROVED_ACTION_ID = "5d3f9b21-7c4e-4a6b-8f82-1e3d5c7b9f01";
const id = (n: number) => `5d3f9b21-7c4e-4a6b-8f82-1e3d5c7b9f${String(n).padStart(2, "0")}`;
const rec = (n: number) => `6e4a0c${String(n).padStart(2, "0")}-8d5f-4b7c-9a93-2f4e6d8c0a${String(n).padStart(2, "0")}`;
const SEED: [string, string, Actor, C.ActionLogEntry["target"]["type"], string, string, number, C.ActionLogEntry["approval"]?][] = [
  [DEMO_APPROVED_ACTION_ID, "inbox.reply.send", FOLLOW_UP, "inbox_reply", rec(1), "queued", 12, { id: rec(90), status: "approved" }],
  [id(2), "approval.approve", OWNER, "approval", rec(90), "approved", 13],
  [id(3), "booking.public_request", INTAKE, "booking", rec(3), "done", 95],
  [id(4), "booking.create", STAFF, "booking", rec(4), "done", 180],
  [id(5), "agent.reminder.queue", REMINDER, "agent_decision", rec(5), "skipped", 185],
  [id(6), "crm.contact.create-or-find", OWNER, "contact", contactId(1), "done", 1470],
  [id(7), "site.release.publish", OWNER, "site", rec(7), "published", 2880],
  [id(8), "transcription.complete", TRANSCRIPTION, "transcription_job", rec(8), "completed", 4320],
];

export const demoActionLog = (start: number) =>
  SEED.map(([aid, actionType, actor, type, tid, outcome, mins, approval]) => C.actionLogEntrySchema.parse({
    id: aid, actionType, actor, target: { type, id: tid }, approval: approval ?? null, outcome, createdAt: S.isoAt(start, -mins * S.MIN_MS),
  }));

export function createDemoActions(options: { clock?: S.DemoClock; latencyMs?: number } = {}) {
  const all = demoActionLog(S.clockOf(options.clock).now().getTime()), wait = S.createWait(options.latencyMs ?? 0);
  const badCursor = () => new ApiError("validation", "That page of the log is no longer available.", 400, "ValidationFailed");
  return {
    listActions: async (q: { cursor?: string | undefined; limit?: number | undefined } = {}) => {
      await wait(); return S.paginate(all, q.limit ?? ACTION_PAGE_SIZE, q.cursor, badCursor);
    },
    getAction: async (actionId: string) => {
      await wait();
      const found = all.find((e) => e.id === actionId);
      if (!found) throw new ApiError("not_found", "We could not find that action.", 404, "NotFound");
      return found;
    },
  };
}
