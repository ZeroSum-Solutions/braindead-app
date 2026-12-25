import { sql } from "drizzle-orm";
import { check, pgEnum, pgTable, primaryKey, text, unique, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { tenants } from "./index.js";
import { fk, tenantPolicy, ts } from "./tenant-policy.js";

export const memberRole = pgEnum("member_role", ["owner", "staff"]);
export const tenantMembers = pgTable("tenant_members", {
  tenantId: uuid("tenant_id").notNull(), id: uuid("id").notNull(), email: text("email").notNull(),
  userId: uuid("user_id"), role: memberRole("role").notNull(), invitedBy: uuid("invited_by"),
  createdAt: ts("created_at").notNull(), updatedAt: ts("updated_at").notNull(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  fk("tenant_members_tenant_id_fkey", [t.tenantId], [tenants.tenantId]),
  check("tenant_members_email_canonical", sql`char_length(${t.email}) BETWEEN 3 AND 254 AND ${t.email} = lower(${t.email})`),
  unique("tenant_members_tenant_email").on(t.tenantId, t.email),
  uniqueIndex("tenant_members_tenant_user").on(t.tenantId, t.userId).where(sql`${t.userId} IS NOT NULL`),
  tenantPolicy(t.tenantId, true), // redeem_tester_code finds the owner's row (plans.md PL-29).
]).enableRLS();
