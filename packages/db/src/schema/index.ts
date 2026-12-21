import { sql } from "drizzle-orm";
import { bigint, check, index, jsonb, pgTable, primaryKey, text, unique, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import type { ApprovalReference, JsonValue, Target } from "@zs/contracts";
import { fk, tenantPolicy, ts } from "./tenant-policy.js";

export const tenants = pgTable("tenants", {
  tenantId: uuid("tenant_id").primaryKey(), name: text("name").notNull(), provisioningOwnerEmail: text("provisioning_owner_email"),
}, (t) => [
  check("tenants_name_nonempty", sql`length(${t.name}) > 0`),
  check("tenants_provisioning_owner_email_shape",
    sql`${t.provisioningOwnerEmail} IS NULL OR (length(${t.provisioningOwnerEmail}) BETWEEN 3 AND 320 AND ${t.provisioningOwnerEmail} = lower(${t.provisioningOwnerEmail}))`),
  tenantPolicy(t.tenantId, true),
]).enableRLS();

export const actions = pgTable("actions", {
  tenantId: uuid("tenant_id").notNull(), id: uuid("id").notNull(), actorId: uuid("actor_id").notNull(),
  actionType: text("action_type").notNull(), target: jsonb("target").$type<Target>().notNull(),
  payload: jsonb("payload").$type<JsonValue>().notNull(), approvalReference: jsonb("approval_reference").$type<ApprovalReference>(),
  idempotencyKey: text("idempotency_key").notNull(), result: jsonb("result").$type<JsonValue>().notNull(), createdAt: ts("created_at").notNull(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  fk("actions_tenant_id_fkey", [t.tenantId], [tenants.tenantId]),
  unique("actions_tenant_key").on(t.tenantId, t.idempotencyKey),
  uniqueIndex("actions_tenant_approval").on(t.tenantId, sql`((${t.approvalReference}->>'id')::uuid)`).where(sql`${t.approvalReference} IS NOT NULL`),
  index("actions_tenant_created").on(t.tenantId, t.createdAt.desc().nullsFirst(), t.id.desc().nullsFirst()),
  check("actions_type_nonempty", sql`length(${t.actionType}) > 0`),
  check("actions_key_nonempty", sql`length(${t.idempotencyKey}) > 0`),
  tenantPolicy(t.tenantId, true),
]).enableRLS();

export const outbox = pgTable("outbox", {
  tenantId: uuid("tenant_id").notNull(), id: uuid("id").notNull(), actionId: uuid("action_id").notNull(),
  eventType: text("event_type").notNull(), payload: jsonb("payload").$type<JsonValue>().notNull(), createdAt: ts("created_at").notNull(),
  // seq and processed_at come last to match DB column order.
  seq: bigint("seq", { mode: "bigint" }).generatedAlwaysAsIdentity().notNull(), processedAt: ts("processed_at"),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  unique("outbox_one_per_action").on(t.tenantId, t.actionId),
  fk("outbox_tenant_id_fkey", [t.tenantId], [tenants.tenantId]),
  fk("outbox_tenant_id_action_id_fkey", [t.tenantId, t.actionId], [actions.tenantId, actions.id]),
  check("outbox_type_nonempty", sql`length(${t.eventType}) > 0`),
  index("outbox_unprocessed").on(t.eventType, t.seq).where(sql`${t.processedAt} IS NULL`),
  index("outbox_tenant_type_created").on(t.tenantId, t.eventType, t.createdAt, t.id),
  tenantPolicy(t.tenantId, true),
]).enableRLS();

export * from "./booking.js";
export * from "./crm.js";
export * from "./members.js";
