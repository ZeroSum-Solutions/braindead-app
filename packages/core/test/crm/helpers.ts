import { randomUUID } from "node:crypto";
import {
  ActionError, createDealCommandSchema, createOrFindContactCommandSchema, moveDealStageCommandSchema,
  setDealDetailsCommandSchema, type ActionCommand, type CreateDealInput, type CreateOrFindContactInput,
  type CrmWriteContext, type MemberRole, type MoveDealStageInput, type SetDealDetailsInput,
} from "@zs/contracts";
import type { ScopedDatabase, Transaction } from "@zs/db";
import { createTestDatabase, createTwoTenantFixture, type TestDatabase, type TwoTenantFixture } from "@zs/db/testing";
import { expect } from "vitest";
import { createDispatcher, crmHandlers, dealDetailsHandlers, type DispatchContext } from "../../src/index.js";

export const NOW = "2026-10-19T08:00:00.000Z";
const dispatch = createDispatcher({ ...crmHandlers, ...dealDetailsHandlers });

export interface Harness {
  database: TestDatabase;
  fixture: TwoTenantFixture;
  ctx(tenantId: string, now?: string, db?: ScopedDatabase): CrmWriteContext;
  q<T extends Record<string, any> = Record<string, any>>(sql: string, params?: unknown[]): Promise<T[]>;
  seedMember(tenantId: string, role: MemberRole, now?: string): Promise<string>;
  seedPipeline(tenantId: string, names?: string[], outcomes?: Record<string, "won" | "lost">): Promise<{
    pipelineId: string; stages: [string, string]; stageIds: string[];
  }>;
  count(table: "actions" | "outbox" | "crm_contacts" | "crm_deals" | "crm_contact_consent", tenantId: string): Promise<number>;
  close(): Promise<void>;
}

export function ctxWith(db: ScopedDatabase, tenantId: string, now = NOW, actorId = randomUUID()): CrmWriteContext {
  const pending = new Map<string, Omit<ActionCommand, "idempotencyKey">>();
  const context: DispatchContext = {
    tenantId, actor: { tenantId, id: actorId }, db, clock: { now: () => new Date(now) }, config: {},
    generateId: randomUUID, resolveApproval: async (_tx, ref) => ({ ...pending.get(ref.id)!, tenantId, actorId }),
  };
  return {
    dispatch: (cmd) => {
      const { idempotencyKey: _, ...binding } = cmd;
      pending.set(cmd.approvalReference.id, binding);
      return dispatch(context, cmd);
    },
  };
}

export async function createHarness(): Promise<Harness> {
  const database = await createTestDatabase(), fixture = await createTwoTenantFixture(database), actorId = randomUUID();
  const q = <T extends Record<string, any> = Record<string, any>>(sql: string, params: unknown[] = []) =>
    fixture.service(async (tx) => (await tx.query<T>(sql, params)).rows);
  return {
    database, fixture, q,
    ctx: (tid, now = NOW, db = database.db) => ctxWith(db, tid, now, actorId),
    async seedMember(tid, role, now = NOW) {
      const uid = randomUUID();
      await q("INSERT INTO tenant_members (tenant_id,id,email,user_id,role,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$6)",
        [tid, randomUUID(), `${role}-${uid.slice(0, 8)}@example.com`, uid, role, new Date(now)]);
      return uid;
    },
    async seedPipeline(tid, names = ["New", "Won"], outcomes = {}) {
      const pipelineId = randomUUID(), stageIds: string[] = [];
      await fixture.service(async (tx) => {
        await tx.query("INSERT INTO crm_pipelines (tenant_id,id,name) VALUES ($1,$2,$3)",
          [tid, pipelineId, `Sales ${pipelineId.slice(0, 6)}`]);
        for (const [pos, name] of names.entries()) {
          const sid = randomUUID();
          stageIds.push(sid);
          await tx.query("INSERT INTO crm_stages (tenant_id,id,pipeline_id,name,position,outcome) VALUES ($1,$2,$3,$4,$5,$6)",
            [tid, sid, pipelineId, name, pos, outcomes[name] ?? "open"]);
        }
      });
      return { pipelineId, stages: [stageIds[0]!, stageIds[1] ?? stageIds[0]!], stageIds };
    },
    count: async (table, tid) =>
      Number((await q<{ n: string }>(`SELECT count(*)::text AS n FROM ${table} WHERE tenant_id=$1`, [tid]))[0]!.n),
    close: () => database.close(),
  };
}

export const interceptTenant = (
  db: ScopedDatabase, wrap: (run: (...args: unknown[]) => Promise<unknown>) => (...args: unknown[]) => Promise<unknown>,
): ScopedDatabase => ({
  ...db,
  tenant: (tid, work) => db.tenant(tid, (tx) =>
    work({ query: wrap(tx.query.bind(tx) as (...a: unknown[]) => Promise<unknown>) } as unknown as Transaction)),
});

const env = (tenantId: string, type: string, id: string, key?: string) =>
  ({ target: { tenantId, type, id }, approvalReference: { tenantId, id: randomUUID() }, idempotencyKey: key ?? randomUUID() });
export const contactCommand = (tid: string, p: Partial<CreateOrFindContactInput> & { contactId?: string }, key?: string) => {
  const contactId = p.contactId ?? randomUUID();
  return createOrFindContactCommandSchema.parse({
    actionType: "crm.contact.create-or-find", ...env(tid, "contact", contactId, key),
    payload: { displayName: null, email: null, phone: null, mode: "interactive", consent: { email: null, sms: null }, ...p, contactId },
  });
};
export const dealCommand = (tid: string, p: Omit<CreateDealInput, "dealId"> & { dealId?: string }) => {
  const dealId = p.dealId ?? randomUUID();
  return createDealCommandSchema.parse({ actionType: "crm.deal.create", ...env(tid, "deal", dealId), payload: { ...p, dealId } });
};
export const moveCommand = (tid: string, payload: MoveDealStageInput) =>
  moveDealStageCommandSchema.parse({ actionType: "crm.deal.move-stage", ...env(tid, "deal", payload.dealId), payload });
export const detailsCommand = (tid: string, payload: SetDealDetailsInput) =>
  setDealDetailsCommandSchema.parse({ actionType: "crm.deal.set-details", ...env(tid, "deal", payload.dealId), payload });

export const rejection = async (p: Promise<unknown>): Promise<unknown> => {
  try { await p; } catch (e) { return e; }
  throw new Error("Expected a rejection");
};
export const actionErr = async (p: Promise<unknown>): Promise<ActionError> => {
  const err = await rejection(p);
  if (err instanceof ActionError) return err;
  throw err;
};
export const expectFail = async (p: Promise<unknown>, code: string, reason?: string) =>
  expect(await actionErr(p)).toMatchObject(reason ? { code, details: { reason } } : { code });
export const sqlErr = (p: Promise<unknown>) => rejection(p) as Promise<{ code?: string; constraint?: string }>;
