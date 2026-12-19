// plans.md PL-10 migration: dates legacy resolved_at/recovered_at at migration time and refuses undated resolutions.
import { expect, it } from "vitest";
import { expectCode, seedTenant, withStagedDb } from "./helpers.js";

const MIGRATION = "20261120100000_plan_invoice_resolved_at.sql";

it.each([["the superuser", false], ["a migrator that is not a superuser", true]])(
  "dates rows stored before the migration at the migration time and refuses an undated resolution (%s)", (_, nonSuperuserMigrator) =>
    withStagedDb((n) => n < MIGRATION, async ({ db, s, migrateAs }) => {
      const tid = await seedTenant(s, "Halden & Rowe");
      for (const id of ["sub_recovered", "sub_failed_only", "sub_paid_only"])
        await s.exec("INSERT INTO plan_subscriptions (tenant_id,id,status,started_at,status_since,created_at,updated_at)"
          + " VALUES ($1,$2,'active','2026-01-01T00:00Z','2026-01-01T00:00Z','2026-01-01T00:00Z','2026-01-01T00:00Z')", [tid, id]);
      for (const [id, sub, st] of [["in_resolved", "sub_recovered", "resolved"],
        ["in_failed", "sub_failed_only", "failed"], ["in_paid", "sub_paid_only", "paid"]] as const)
        await s.exec("INSERT INTO plan_invoices (tenant_id,id,stripe_subscription_id,status,first_failed_at,paid_at,"
          + "created_at,updated_at) VALUES ($1,$2,$3,$4,'2026-02-01T00:00Z',"
          + "CASE WHEN $4='paid' THEN '2026-02-02T00:00Z'::timestamptz END,'2026-02-01T00:00Z','2026-02-03T00:00Z')",
        [tid, id, sub, st]);
      const started = Date.now() - 5_000;
      expect((await migrateAs()).map((r) => r.name)).toContain(MIGRATION);
      const mapOf = async (tb: string, col: string) => Object.fromEntries((await s.rows<{ id: string; t: Date | null }>(
        `SELECT id, ${col} AS t FROM ${tb} WHERE tenant_id=$1 ORDER BY id`, [tid])).map((r) => [r.id, r.t]));
      const inv = await mapOf("plan_invoices", "resolved_at"), sub = await mapOf("plan_subscriptions", "recovered_at");
      expect(inv.in_resolved!.getTime()).toBeGreaterThanOrEqual(started);
      expect([inv.in_failed, inv.in_paid, sub.sub_paid_only]).toEqual([null, null, null]);
      expect(sub.sub_recovered!.getTime()).toBeGreaterThanOrEqual(started);
      expect(sub.sub_failed_only!.getTime()).toBeGreaterThanOrEqual(started);
      await expectCode(db.pool.query("UPDATE plan_invoices SET status='resolved', resolved_at=NULL WHERE tenant_id=$1 AND id='in_failed'",
        [tid]), "23514", "plan_invoices_resolved_dated");
      expect((await db.pool.query("SELECT relname, relforcerowsecurity FROM pg_class WHERE oid IN"
        + " ('public.plan_invoices'::regclass,'public.plan_subscriptions'::regclass) ORDER BY relname")).rows)
        .toEqual([{ relname: "plan_invoices", relforcerowsecurity: true }, { relname: "plan_subscriptions", relforcerowsecurity: true }]);
    }, { nonSuperuserMigrator }), 60_000);
