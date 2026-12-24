import {
  companyDailyBudgetMicros, uuidSchema, type ApprovalRecord, type BookingPageSummary, type CompanyBudget, type FollowUpRun, type ReplyRecord,
} from "@zs/contracts";
import type { z } from "zod";
import { zonedParts } from "../../time";
import { ApiError, defaultMessage, demoError, demoValidationError } from "../errors";
import type { WriteOptions } from "../types";

export const MIN_MS = 60_000, HOUR_MS = 3_600_000, DAY_MS = 86_400_000;
export const DEMO_BOOKING_HOST = "https://book.example.com";
export const DEMO_TENANT_ID = "6f1c2a9e-3b4d-4e8f-9a1b-2c3d4e5f6a70";
export const DEMO_ZONE = "America/New_York";
export const DEMO_BUSINESS = "Halden & Rowe Fine Jewelry";

export interface DemoClock { now(): Date }
export type DemoRole = "owner" | "staff";
export interface DemoActor { role: DemoRole; userId: string }
interface KillMark { at: string; by: string; note: string | null }
export interface DemoCtx {
  now(): Date; newId(): string; wait(): Promise<void>; actor(): DemoActor;
  /** `wait`, plus the time that `delayNextWrite` asked for. */
  waitToWrite(): Promise<void>;
  /** The answer to a write that went through, unless `loseNextResponse` asked to lose it. */
  answer<T>(result: T): T;
  idempotent<T>(op: string, payload: unknown, options: WriteOptions, run: () => T): Promise<T>;
  parse<T extends z.ZodType>(schema: T, value: unknown): z.output<T>;
}

export const clone = <T>(v: T): T => structuredClone(v);
export const seqUuid = (prefix: string, n: number) => `${prefix}${String(n).padStart(12, "0")}`;
export const clockOf = (clock?: DemoClock): DemoClock => clock ?? { now: () => new Date() };
export const createWait = (ms = 0) => () => (ms > 0 ? new Promise<void>((r) => setTimeout(r, ms)) : Promise.resolve());
export const isoAt = (base: Date | number, delta = 0) =>
  new Date((typeof base === "number" ? base : base.getTime()) + delta).toISOString();
export const notFound = () => demoError("NotFound");
export const forbidden = () => demoError("Forbidden");
export const conflict = (reason: string, extra?: Record<string, unknown>) => demoError("Conflict", { reason, ...extra });
export const networkError = () => new ApiError("network", defaultMessage("network"));
export const newestFirst = <T extends { id: string }>(at: (x: T) => string) => (a: T, b: T) =>
  at(b).localeCompare(at(a)) || b.id.localeCompare(a.id);
export const oldestFirst = <T extends { id: string }>(at: (x: T) => string) => (a: T, b: T) =>
  at(a).localeCompare(at(b)) || a.id.localeCompare(b.id);
export const uuidGet = <T>(items: ReadonlyMap<string, T> | readonly T[], id: string, keyOf?: (item: T) => string) =>
  uuidSchema.safeParse(id).success
    ? (items instanceof Map ? items.get(id) : (items as readonly T[]).find((i) => keyOf!(i) === id)) : undefined;
const pageOrigin = (): string => {
  const origin = (globalThis as { location?: { origin?: string } }).location?.origin;
  return origin && origin !== "null" ? origin : "http://127.0.0.1";
};

/** Recursive sorted-key JSON serialization matching Postgres JSONB / dispatch.ts semantics. */
export function canonicalJson(v: unknown): string {
  if (v === null || v === undefined || typeof v !== "object") return v === undefined ? "null" : (JSON.stringify(v) ?? "null");
  if (typeof (v as { toJSON?: unknown }).toJSON === "function") return canonicalJson((v as { toJSON: () => unknown }).toJSON());
  if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? "null" : canonicalJson(x))).join(",")}]`;
  const r = v as Record<string, unknown>;
  const kv = Object.keys(r).sort().flatMap((k) => (r[k] === undefined ? [] : [`${JSON.stringify(k)}:${canonicalJson(r[k])}`]));
  return `{${kv.join(",")}}`;
}
/** Binds actor identity, operation name, and canonicalized payload (matches packages/core/src/actions/dispatch.ts). */
export const canonicalFingerprint = (actorId: string, op: string, payload: unknown) => canonicalJson([actorId, op, payload]);

export function parseWith<T extends z.ZodType>(schema: T, value: unknown): z.output<T> {
  const p = schema.safeParse(value);
  if (!p.success) throw demoValidationError(p.error.issues);
  return p.data;
}
export const requireOwner = (actor: () => DemoActor) => { if (actor().role !== "owner") throw forbidden(); };
export const ensureOwner = async (ctx: Pick<DemoCtx, "actor" | "wait">) => {
  if (ctx.actor().role !== "owner") { await ctx.wait(); throw forbidden(); }
};
export const findOwned = <T>(map: ReadonlyMap<string, T>, id: string, err: () => Error = notFound): T => {
  const item = map.get(id);
  if (item === undefined) throw err();
  return item;
};
export const checkRevision = (current: number, expected: number) => {
  if (current !== expected) throw conflict("stale_revision", { currentRevision: current });
};
export const requireStatus = <T extends { status: string }>(
  map: ReadonlyMap<string, T>, id: string, expected: string, reason: string, withStatus = false,
): T => {
  parseWith(uuidSchema, id);
  const item = findOwned(map, id, forbidden);
  if (item.status !== expected) throw conflict(reason, withStatus ? { status: item.status } : undefined);
  return item;
};
export const runMutation = <S extends z.ZodType, R>(
  ctx: DemoCtx, op: string, input: unknown, opts: WriteOptions, schema: S, fn: (req: z.output<S>) => R, owner = false,
) => ctx.idempotent(op, input, opts, () => {
  const req = ctx.parse(schema, input);
  if (owner) requireOwner(ctx.actor);
  return fn(req);
});

export function paginate<T extends { id: string }>(rows: T[], limit: number, cursor?: string, onMissing?: () => Error) {
  const after = cursor === undefined ? -1 : rows.findIndex((i) => i.id === cursor);
  if (cursor !== undefined && after === -1 && onMissing) throw onMissing();
  const start = after + 1, items = rows.slice(start, start + limit);
  return { items, nextCursor: start + limit < rows.length ? items.at(-1)!.id : null };
}
export function inQuietHours(s: { quietStartMinute: number; quietEndMinute: number; timeZone: string }, now: Date): boolean {
  const { quietStartMinute: start, quietEndMinute: end } = s;
  if (start === end) return false;
  const { minute } = zonedParts(now, s.timeZone);
  return start < end ? minute >= start && minute < end : minute >= start || minute < end;
}
/** agents.md G-22 on the demo's Studio trial: one budget for follow-up drafts, wording suggestions and website tasks. */
export const demoCompanyBudget = (spentMicros: number): CompanyBudget => {
  const capMicros = companyDailyBudgetMicros("studio");
  return { spentMicros, capMicros, warning: spentMicros * 5 >= capMicros * 4 };
};
export const firstBlock = <R extends string>(checks: [boolean, R][]): R | null => checks.find(([hit]) => hit)?.[1] ?? null;
export const sha256Hex = async (data: BufferSource) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", data))].map((b) => b.toString(16).padStart(2, "0")).join("");

export const buildBookingPage = (
  id: string, key: string, title: string, description: string | null, published: boolean, disclosureVersion: string, resourceIds: string[],
): BookingPageSummary => ({
  id, title, description, published, disclosureVersion, resourceIds, publicKey: key,
  bookingUrl: `${DEMO_BOOKING_HOST}/book/${key}`,
  embedScript: `<div data-zs-booking="${key}"></div>\n<script src="${DEMO_BOOKING_HOST}/embed.js" async></script>`,
  embedIframe: `<iframe src="${DEMO_BOOKING_HOST}/book/${key}?embed=1" title="Book an appointment" `
    + `style="width:100%;min-height:640px;border:0" loading="lazy"></iframe>`,
});
export const occupiedSlot = (r: { slotLengthMinutes: number; bufferBeforeMinutes: number; bufferAfterMinutes: number }, ms: number) => {
  const endsMs = ms + r.slotLengthMinutes * MIN_MS;
  return { startsMs: ms, endsMs, occStart: ms - r.bufferBeforeMinutes * MIN_MS, occEnd: endsMs + r.bufferAfterMinutes * MIN_MS };
};
export const makeReply = (
  fields: Pick<ReplyRecord, "id" | "contactId" | "subject" | "body" | "status" | "draftedBy" | "createdAt"> & Partial<ReplyRecord>,
): ReplyRecord => ({
  tenantId: DEMO_TENANT_ID, channel: "email", approvedBy: null, approvedAt: null,
  discardedAt: null, settledAt: null, deliveryReason: null, ...fields,
});
export const makeApproval = (
  fields: Pick<ApprovalRecord,
    "id" | "actionType" | "target" | "payload" | "summary" | "status" | "standing" | "requestedBy" | "requestedAt" | "expiresAt"
  > & Partial<ApprovalRecord>,
): ApprovalRecord => ({
  tenantId: DEMO_TENANT_ID, decidedBy: null, decidedAt: null, decisionNote: null,
  revokedBy: null, revokedAt: null, revokeNote: null, executedActionId: null, send: null, ...fields,
});
export const makeRun = (
  id: string, agent: FollowUpRun["agent"], requestedBy: string | null, startedAt: string, finishedAt: string,
  stopReason: FollowUpRun["stopReason"], considered = 0, drafted = 0,
): FollowUpRun => ({
  id, agent, requestedBy, startedAt, finishedAt, status: stopReason ? "stopped" : "completed",
  stopReason, considered, drafted, skipped: considered - drafted,
});

export function createLazyRunner(wait: () => Promise<void>, init: () => Promise<void>) {
  let seeded: Promise<void> | null = null;
  return async <T>(fn: () => T | Promise<T>): Promise<T> => { await (seeded ??= init()); await wait(); return fn(); };
}
export function createAsyncOnce(hooks?: { before?: () => Promise<void>; after?: () => void }) {
  const replies = new Map<string, { print: string; response: Promise<unknown> }>();
  return async <T>(key: string, body: unknown, work: () => Promise<T>): Promise<T> => {
    const print = canonicalJson(body);
    await hooks?.before?.();
    const stored = replies.get(key);
    let response: Promise<unknown>;
    if (stored) {
      if (stored.print !== print) throw conflict("idempotency_key_reused");
      response = stored.response;
    } else {
      response = work().then(clone);
      replies.set(key, { print, response });
      response.catch(() => replies.delete(key));
    }
    const answer = clone(await response) as T;
    hooks?.after?.();
    return answer;
  };
}
export function createAgentGate<S extends { enabled: boolean }>(ctx: DemoCtx, init: S, revision = 1, updatedAt: string | null = null) {
  let settings = clone(init), rev = revision, upd = updatedAt, killed: KillMark | null = null, globalKilled = false;
  return {
    get: () => ({ settings, revision: rev, updatedAt: upd, killed, globalKilled }),
    statusBase: () => ({ settings: { ...settings }, revision: rev, updatedAt: upd, killed: killed && { ...killed }, globalKilled }),
    save(next: S, expected?: number) {
      if (expected !== undefined) checkRevision(rev, expected);
      settings = next; rev += 1; upd = ctx.now().toISOString();
    },
    kill(note?: string | null) { if (!killed) killed = { at: ctx.now().toISOString(), by: ctx.actor().userId, note: note ?? null }; },
    resume() { requireOwner(ctx.actor); killed = null; },
    setGlobal(v: boolean) { globalKilled = v; },
    isGlobal: () => globalKilled,
  };
}
export function createGrantFlow<G extends { grantId: string; expiresAtMs: number; stagedBy: string }>(
  ctx: Pick<DemoCtx, "now" | "newId" | "actor">, param: string, ttlMs: number,
) {
  let staged: G | null = null;
  const active = () => {
    if (staged && ctx.now().getTime() >= staged.expiresAtMs) staged = null;
    return staged && staged.stagedBy === ctx.actor().userId ? staged : null;
  };
  return {
    active,
    stage(data: Omit<G, "grantId" | "expiresAtMs" | "stagedBy">) {
      staged = { ...data, grantId: `g${ctx.newId().replaceAll("-", "")}`.padEnd(43, "0"),
        expiresAtMs: ctx.now().getTime() + ttlMs, stagedBy: ctx.actor().userId } as G;
      return { authorizeUrl: `${pageOrigin()}/account/connections?${param}=confirm` };
    },
    claim(grantId: string) {
      const grant = active();
      if (grant && grant.grantId !== grantId) { requireOwner(ctx.actor); throw conflict("grant_changed"); }
      staged = null; requireOwner(ctx.actor);
      if (!grant) throw notFound();
      return grant;
    },
    clear() { const had = staged !== null; staged = null; return had; },
    expire() { if (staged) staged.expiresAtMs = ctx.now().getTime(); },
  };
}
export function createConnectionStore<C extends { id: string; status: string; createdAt: string }>(ctx: DemoCtx, workerMs: number) {
  const map = new Map<string, C>(), changedAt = new Map<string, number>();
  const touch = (c: C, status: C["status"]) => { c.status = status; changedAt.set(c.id, ctx.now().getTime()); };
  const add = (c: C) => { map.set(c.id, c); changedAt.set(c.id, ctx.now().getTime()); return clone(c); };
  const sweep = (fn: (c: C, now: number) => void) => {
    const now = ctx.now().getTime();
    for (const c of map.values()) if (now - (changedAt.get(c.id) ?? now) >= workerMs) fn(c, now);
  };
  const disconnect = (id: string, before?: (raw: string) => string) => {
    const parsed = before ? before(id) : id;
    requireOwner(ctx.actor);
    const conn = findOwned(map, parsed);
    if (conn.status === "active" || conn.status === "reauthorize") touch(conn, "disconnecting");
    return clone(conn);
  };
  const list = () => clone([...map.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id)));
  return { map, changedAt, touch, add, sweep, disconnect, list };
}
