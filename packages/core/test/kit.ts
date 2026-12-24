import { randomUUID } from "node:crypto";
import { expect } from "vitest";
import { ActionError, type ActionCommand, type MemberRole } from "@zs/contracts";
import { asService, type Transaction } from "@zs/db";
import { createTestDatabase, createTwoTenantFixture, type TestDatabase, type TwoTenantFixture } from "@zs/db/testing";
import {
  approvalForAction, approvalsFromRecords, createDeliveryWorker, createDispatcher, createSession, creditWallet, derivedId,
  memberAuthorize, settleReplyDelivery, type ActionHandler, type DeliveryReport, type EdgeDependencies, type FakeProvider, type Session,
} from "../src/index.js";
import { encodeRgbaPng } from "../src/images/png.js";

export const DAY_MS = 86_400_000, HOUR_MS = 3_600_000;
export const SYNTH_UNSUB_SECRET = ["unit", "unsub", "u".repeat(32)].join("-");
export const UNSUB_BASE_URL = "https://api.example.test/public/v1/unsubscribe";
export const MONDAY_WEEKLY = JSON.stringify([{ weekday: 1, windows: [{ startMinute: 540, endMinute: 1020 }] }]);
export const EVERY_DAY_WEEKLY = JSON.stringify(
  [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, windows: [{ startMinute: 540, endMinute: 1020 }] })));

export function rgbaPng(seed: number, size = 24): Uint8Array {
  const rgba = new Uint8Array(size * size * 4);
  for (let p = 0; p < size * size; p += 1) {
    rgba[p * 4] = (p * 7 + seed * 13) & 0xff;
    rgba[p * 4 + 1] = (p * 3 + seed * 5 + 40) & 0xff;
    rgba[p * 4 + 2] = (p * 11 + seed) & 0xff;
    rgba[p * 4 + 3] = 255;
  }
  return encodeRgbaPng({ width: size, height: size, rgba });
}

export async function catchActionError(work: Promise<unknown> | (() => unknown)): Promise<ActionError> {
  try { await (typeof work === "function" ? work() : work); }
  catch (err) { if (err instanceof ActionError) return err; throw err; }
  throw new Error("Expected ActionError rejection");
}

export async function expectErr(work: Promise<unknown> | (() => unknown), code: string, details?: Record<string, unknown>) {
  const err = await catchActionError(work);
  expect(err.code).toBe(code);
  if (details) expect(err.details).toMatchObject(details);
  return err;
}

export interface TestEnv {
  database: TestDatabase; fixture: TwoTenantFixture; a: string; b: string; clock: { now: () => Date };
  getNow: () => number; setNow: (v: number | string) => number; advance: (ms: number) => number;
  deps: (extra?: Partial<EdgeDependencies>) => EdgeDependencies;
  session: (tenantId: string, actorId: string, extra?: Partial<EdgeDependencies>) => Session;
  service: <T>(work: (tx: Transaction) => Promise<T>) => Promise<T>;
  rows: <T = Record<string, any>>(sql: string, params?: unknown[]) => Promise<T[]>;
  one: <T = Record<string, any>>(sql: string, params?: unknown[]) => Promise<T>;
  count: (sql: string, params?: unknown[]) => Promise<number>;
  addMember: (tenantId: string, role: MemberRole) => Promise<{ userId: string; memberId: string; email: string }>;
  freshTenant: (name?: string) => Promise<{ tenantId: string; ownerId: string }>;
  seedResource: (tenantId: string, opts?: { weekly?: string; step?: number; horizon?: number }) => Promise<string>;
  seedPage: (tenantId: string, resourceId: string) => Promise<string>;
  seedPipeline: (tenantId: string, stages: [string, string?][]) => Promise<{ pipelineId: string; stageIds: string[] }>;
  credit: (tenantId: string, amount: number) => Promise<void>;
  setAddr: (tenantId: string, cid: string, col: "normalized_email" | "e164_phone", v: string | null) => Promise<void>;
  close: () => Promise<void>;
}

export async function createTestEnv(startIso = "2026-10-19T08:00:00.000Z"): Promise<TestEnv> {
  const database = await createTestDatabase(), fixture = await createTwoTenantFixture(database);
  let now = Date.parse(startIso);
  const clock = { now: () => new Date(now) };
  const service = <T>(work: (tx: Transaction) => Promise<T>) => asService(database.servicePool, work);
  const rows = async <T = Record<string, any>>(sql: string, p: unknown[] = []) => service(async (t) => (await t.query(sql, p)).rows as T[]);
  const one = async <T = Record<string, any>>(sql: string, p: unknown[] = []) => (await rows<T>(sql, p))[0]!;
  const count = async (sql: string, p: unknown[] = []) => (await rows(sql, p)).length;
  const deps = (extra?: Partial<EdgeDependencies>): EdgeDependencies => ({ db: database.db, clock, generateId: randomUUID, ...extra });
  const addMember = async (tenantId: string, role: MemberRole) => {
    const userId = randomUUID(), memberId = randomUUID(), email = `${role}-${memberId.slice(0, 8)}@example.com`;
    await service((tx) => tx.query(
      "INSERT INTO tenant_members (tenant_id,id,email,user_id,role,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$6)",
      [tenantId, memberId, email, userId, role, new Date(now)]));
    return { userId, memberId, email };
  };
  return {
    database, fixture, a: fixture.a.tenantId, b: fixture.b.tenantId, clock, getNow: () => now,
    setNow: (v) => (now = typeof v === "number" ? v : Date.parse(v)), advance: (ms) => (now += ms),
    deps, session: (tid, aid, extra) => createSession(deps(extra), { tenantId: tid, actorId: aid }),
    service, rows, one, count, addMember,
    freshTenant: async (name = "Halden & Rowe") => {
      const tenantId = randomUUID();
      await service((tx) => tx.query("INSERT INTO tenants (tenant_id,name) VALUES ($1,$2)", [tenantId, name]));
      return { tenantId, ownerId: (await addMember(tenantId, "owner")).userId };
    },
    seedResource: async (tenantId, opts = {}) => {
      const id = randomUUID();
      await service((tx) => tx.query(
        "INSERT INTO booking_resources (tenant_id,id,time_zone,weekly,overrides,slot_length_minutes,slot_step_minutes,"
        + "buffer_before_minutes,buffer_after_minutes,minimum_notice_minutes,booking_horizon_minutes) "
        + "VALUES ($1,$2,'UTC',$3::jsonb,'[]'::jsonb,60,$4,0,0,0,$5)",
        [tenantId, id, opts.weekly ?? EVERY_DAY_WEEKLY, opts.step ?? 60, opts.horizon ?? 525_600]));
      return id;
    },
    seedPage: async (tenantId, resourceId) => {
      const pageId = randomUUID();
      await service(async (tx) => {
        await tx.query("INSERT INTO booking_pages (tenant_id,id,title,published,disclosure_version,created_at) "
          + "VALUES ($1,$2,'Book',true,'v1',$3)", [tenantId, pageId, new Date(now)]);
        await tx.query("INSERT INTO booking_page_resources (tenant_id,page_id,resource_id,position) VALUES ($1,$2,$3,0)",
          [tenantId, pageId, resourceId]);
      });
      return pageId;
    },
    seedPipeline: async (tenantId, stages) => {
      const pipelineId = randomUUID(), stageIds = stages.map(() => randomUUID());
      await service(async (tx) => {
        await tx.query("INSERT INTO crm_pipelines (tenant_id,id,name) VALUES ($1,$2,'Sales')", [tenantId, pipelineId]);
        for (const [i, [name, outcome]] of stages.entries())
          await tx.query(outcome
            ? "INSERT INTO crm_stages (tenant_id,id,pipeline_id,name,position,outcome) VALUES ($1,$2,$3,$4,$5,$6)"
            : "INSERT INTO crm_stages (tenant_id,id,pipeline_id,name,position) VALUES ($1,$2,$3,$4,$5)",
          outcome ? [tenantId, stageIds[i], pipelineId, name, i, outcome] : [tenantId, stageIds[i], pipelineId, name, i]);
      });
      return { pipelineId, stageIds };
    },
    credit: async (tid, amount) => {
      await service((tx) => creditWallet(tx, { tenantId: tid, ledgerId: randomUUID(), amount,
        idempotencyKey: `credit:${randomUUID()}`, now: new Date(now) }));
    },
    setAddr: async (tid, cid, col, v) => {
      await service((tx) => tx.query(`UPDATE crm_contacts SET ${col}=$3 WHERE tenant_id=$1 AND id=$2`, [tid, cid, v]));
    },
    close: async () => { await database.close(); },
  };
}

export const makeDeliveryWorker = (
  env: TestEnv, provider: FakeProvider, opts: {
    workerId?: string; maxAttempts?: number; backoffBaseMs?: number; backoffMaxMs?: number;
    dedupeMarginMs?: number; settle?: boolean; report?: (e: DeliveryReport) => void;
  } = {},
) => createDeliveryWorker({
  service: env.service, providers: { email: provider, sms: provider },
  approvals: approvalsFromRecords(approvalForAction, env.clock), clock: env.clock, generateId: randomUUID,
  ...(opts.report ? { report: opts.report } : {}),
  ...(opts.settle ? { onSettled: async (tx, t, msg, out, at) => { await settleReplyDelivery(tx, t, msg, out, at); } } : {}),
  config: {
    workerId: opts.workerId ?? "test-worker", leaseMs: 60_000, providerTimeoutMs: 5_000,
    ...(opts.maxAttempts !== undefined ? { maxAttempts: opts.maxAttempts } : {}),
    ...(opts.backoffBaseMs !== undefined ? { backoffBaseMs: opts.backoffBaseMs } : {}),
    ...(opts.backoffMaxMs !== undefined ? { backoffMaxMs: opts.backoffMaxMs } : {}),
    ...(opts.dedupeMarginMs !== undefined ? { dedupeMarginMs: opts.dedupeMarginMs } : {}),
    pricing: { currency: "usd", email: 2, smsSegment: 3 },
    unsubscribe: { secret: SYNTH_UNSUB_SECRET, baseUrl: UNSUB_BASE_URL },
  },
});

export const dispatchDirect = (
  env: TestEnv, handlers: Record<string, ActionHandler>, tenantId: string, actorId: string,
  command: ActionCommand, withAuthorize = true,
) => {
  const { idempotencyKey: _k, ...fields } = command;
  return createDispatcher(handlers)({
    tenantId, actor: { id: actorId, tenantId }, db: env.database.db, clock: env.clock, config: {}, generateId: randomUUID,
    resolveApproval: async () => ({ ...fields, tenantId, actorId }),
    ...(withAuthorize ? { authorize: memberAuthorize(tenantId, actorId) } : {}),
  }, command);
};

export const mkCmd = (
  tenantId: string, actionType: string, targetType: string, targetId: string,
  payload: ActionCommand["payload"], key: string = randomUUID(),
): ActionCommand => ({
  actionType, target: { tenantId, type: targetType, id: targetId },
  approvalReference: { tenantId, id: derivedId(tenantId, key, "approval") },
  idempotencyKey: key as ActionCommand["idempotencyKey"], payload,
});

/** A database where `step` runs once, just before the first statement that holds `sql`. */
export const beforeQuery = (env: TestEnv, sql: string, step: () => Promise<unknown>) => {
  const db = env.database.db; let done = false;
  return { ...db, tenant: ((t, work, o) => db.tenant(t, (tx) => work(new Proxy(tx, {
    get: (target, p) => p !== "query" ? Reflect.get(target, p) : async (...q: Parameters<typeof tx.query>) => {
      if (!done && String(q[0]).includes(sql)) { done = true; await step(); }
      return target.query(...q);
    },
  })), o)) as typeof db.tenant } as typeof db;
};
export const afterFirstTenantTx = (env: TestEnv, hook: () => Promise<unknown>) => {
  let pending: (() => Promise<unknown>) | null = hook;
  const db = env.database.db;
  return { ...db, tenant: async (t: string, work: Parameters<typeof db.tenant>[1], opts?: Parameters<typeof db.tenant>[2]) => {
    const out = await db.tenant(t, work, opts);
    const fn = pending; pending = null;
    if (fn) await fn();
    return out;
  } } as typeof db;
};

/** A gate: whoever comes to a statement like this one waits there until it is opened. */
export function makeGate(env: TestEnv, at: RegExp) {
  let arrived = () => {}, open = () => {};
  const reached = new Promise<void>((r) => { arrived = r; }), opened = new Promise<void>((r) => { open = r; });
  const wrap = <T extends { query: unknown }>(tx: T): T => ({ ...tx, query: async (sql: string, p?: unknown[]) => {
    if (at.test(sql)) { arrived(); await opened; }
    return (tx.query as (q: string, v?: unknown[]) => Promise<unknown>)(sql, p);
  } });
  const db = env.database.db;
  return { reached, open: () => open(), wrap, db: { ...db, tenant: ((t, work, opts) => db.tenant(t, (tx) => work(wrap(tx)), opts)) as typeof db.tenant } };
}
