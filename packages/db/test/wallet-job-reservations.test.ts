// delivery.md D-11 migration: backfills wallet_reservations.job_kind/job_id and moves unique indexes.
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { seedTenant, withStagedDb, withTx } from "./helpers.js";

const MIGRATION = "20261023300000_wallet_job_reservations.sql";

it.each([["the superuser", false], ["a migrator that is not a superuser", true]])(
  "backfills reservations stored before the migration as message_delivery jobs and moves the unique indexes (%s)",
  (_, nonSuperuserMigrator) => withStagedDb((n) => n < MIGRATION, async ({ db, s, migrateAs }) => {
    const tid = await seedTenant(s, "Halden & Rowe");
    const [heldId, capturedId, releasedId] = [randomUUID(), randomUUID(), randomUUID()];
    await withTx(db.pool, async (owner) => {
      for (const [did, st] of [[heldId, "held"], [capturedId, "captured"], [releasedId, "released"]] as const)
        await owner.query("INSERT INTO wallet_reservations (tenant_id,id,delivery_id,amount,status,created_at,settled_at)"
          + " VALUES ($1,$2,$3,5,$4,'2026-10-20T09:00Z',CASE WHEN $4='held' THEN NULL ELSE '2026-10-20T09:01Z'::timestamptz END)",
        [tid, randomUUID(), did, st]);
    }, { setup: "SET LOCAL session_replication_role = replica" });
    const pq = (sql: string) => db.pool.query(sql), rel = "'public.wallet_reservations'::regclass";
    expect((await pq(`SELECT 1 FROM pg_attribute WHERE attrelid=${rel} AND attname IN ('job_kind','job_id')`)).rowCount).toBe(0);
    expect((await migrateAs()).map((r) => r.name)).toContain(MIGRATION);
    expect(await s.rows("SELECT status, job_kind, job_id, delivery_id FROM wallet_reservations WHERE tenant_id=$1 ORDER BY status",
      [tid])).toEqual([["captured", capturedId], ["held", heldId], ["released", releasedId]]
      .map(([status, id]) => ({ status, job_kind: "message_delivery", job_id: id, delivery_id: id })));
    expect((await pq(`SELECT attname, attnotnull FROM pg_attribute WHERE attrelid=${rel}`
      + " AND attname IN ('job_kind','job_id','delivery_id') ORDER BY attname")).rows).toEqual([
      { attname: "delivery_id", attnotnull: false }, { attname: "job_id", attnotnull: true }, { attname: "job_kind", attnotnull: true },
    ]);
    const idxs = (await pq("SELECT indexname, indexdef FROM pg_indexes WHERE tablename='wallet_reservations'"
      + " AND indexname LIKE 'wallet_reservations_one_%' ORDER BY 1")).rows as { indexname: string; indexdef: string }[];
    expect(idxs.map((i) => i.indexname)).toEqual(["wallet_reservations_one_capture", "wallet_reservations_one_held"]);
    for (const i of idxs) {
      expect(i.indexdef).toContain("UNIQUE"); expect(i.indexdef).toContain("(tenant_id, job_kind, job_id)");
      expect(i.indexdef).not.toContain("delivery_id");
    }
    expect((await pq(`SELECT relrowsecurity AS r, relforcerowsecurity AS f FROM pg_class WHERE oid=${rel}`)).rows)
      .toEqual([{ r: true, f: true }]);
    expect((await pq(`SELECT 1 FROM pg_constraint WHERE conrelid=${rel} AND contype='f'`
      + " AND confrelid='public.message_deliveries'::regclass")).rowCount).toBe(1);
  }, { nonSuperuserMigrator }), 180_000);
