import { randomUUID } from "node:crypto";
import {
  ActionError, createDealCommandSchema, createOrFindContactCommandSchema, moveDealStageCommandSchema,
  setDealDetailsCommandSchema, type ActionCommand, type CreateDealInput, type CreateOrFindContactInput,
  type CrmWriteContext, type MemberRole, type MoveDealStageInput, type SetDealDetailsInput,
} from "@zs/contracts";
import type { ScopedDatabase } from "@zs/db";
import { createTestDatabase, createTwoTenantFixture, type TestDatabase, type TwoTenantFixture } from "@zs/db/testing";
import { createDispatcher, crmHandlers, dealDetailsHandlers, type DispatchContext } from "../../src/index.js";

export const NOW = "2026-10-19T08:00:00.000Z";
const dispatch = createDispatcher({ ...crmHandlers, ...dealDetailsHandlers });

export interface Harness {
  database: TestDatabase;
  fixture: TwoTenantFixture;
  ctx(tenantId: string, now?: string, db?: ScopedDatabase): CrmWriteContext;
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
    dispatch: (command) => {
      const { idempotencyKey: _key, ...binding } = command;
      pending.set(command.approvalReference.id, binding);
      return dispatch(context, command);
    },
  };
}

export async function createHarness(): Promise<Harness> {
  const database = await createTestDatabase();
  const fixture = await createTwoTenantFixture(database);
  const actorId = randomUUID();
  return {
    database, fixture,
    ctx: (tenantId, now = NOW, db = database.db) => ctxWith(db, tenantId, now, actorId),
    async seedMember(tenantId, role, now = NOW) {
      const userId = randomUUID();
      await fixture.service((tx) => tx.query(
        "INSERT INTO tenant_members (tenant_id,id,email,user_id,role,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$6)",
        [tenantId, randomUUID(), `${role}-${userId.slice(0, 8)}@example.com`, userId, role, new Date(now)]));
      return userId;
    },
    async seedPipeline(tenantId, names = ["New", "Won"], outcomes = {}) {
      const pipelineId = randomUUID();
      const stageIds: string[] = [];
      await fixture.service(async (tx) => {
        await tx.query("INSERT INTO crm_pipelines (tenant_id,id,name) VALUES ($1,$2,$3)",
          [tenantId, pipelineId, `Sales ${pipelineId.slice(0, 6)}`]);
        for (const [pos, name] of names.entries()) {
          const sid = randomUUID();
          stageIds.push(sid);
          await tx.query("INSERT INTO crm_stages (tenant_id,id,pipeline_id,name,position,outcome) VALUES ($1,$2,$3,$4,$5,$6)",
            [tenantId, sid, pipelineId, name, pos, outcomes[name] ?? "open"]);
        }
      });
      return { pipelineId, stages: [stageIds[0]!, stageIds[1] ?? stageIds[0]!], stageIds };
    },
    count: (table, tenantId) => fixture.service(async (tx) =>
      Number((await tx.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${table} WHERE tenant_id=$1`, [tenantId])).rows[0]!.n)),
    close: () => database.close(),
  };
}

const env = (tenantId: string, type: string, id: string, key?: string) => ({
  target: { tenantId, type, id }, approvalReference: { tenantId, id: randomUUID() }, idempotencyKey: key ?? randomUUID(),
});
export function contactCommand(tenantId: string, payload: Partial<CreateOrFindContactInput> & { contactId?: string }, key?: string) {
  const contactId = payload.contactId ?? randomUUID();
  return createOrFindContactCommandSchema.parse({
    actionType: "crm.contact.create-or-find", ...env(tenantId, "contact", contactId, key),
    payload: {
      displayName: null, email: null, phone: null, mode: "interactive", consent: { email: null, sms: null }, ...payload, contactId,
    },
  });
}
export function dealCommand(tenantId: string, payload: Omit<CreateDealInput, "dealId"> & { dealId?: string }) {
  const dealId = payload.dealId ?? randomUUID();
  return createDealCommandSchema.parse({
    actionType: "crm.deal.create", ...env(tenantId, "deal", dealId), payload: { ...payload, dealId },
  });
}
export const moveCommand = (tenantId: string, payload: MoveDealStageInput) =>
  moveDealStageCommandSchema.parse({ actionType: "crm.deal.move-stage", ...env(tenantId, "deal", payload.dealId), payload });
export const detailsCommand = (tenantId: string, payload: SetDealDetailsInput) =>
  setDealDetailsCommandSchema.parse({ actionType: "crm.deal.set-details", ...env(tenantId, "deal", payload.dealId), payload });

export async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try { await promise; } catch (error) { return error; }
  throw new Error("Expected a rejection");
}
export async function actionErr(promise: Promise<unknown>): Promise<ActionError> {
  const err = await rejection(promise);
  if (err instanceof ActionError) return err;
  throw err;
}
export const sqlErr = (promise: Promise<unknown>) =>
  rejection(promise) as Promise<{ code?: string; constraint?: string }>;
