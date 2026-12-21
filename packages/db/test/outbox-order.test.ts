// N4: outbox seq is assigned at INSERT, not COMMIT; only processed_at marks delivery progress.
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { useTwoTenantDb, withClient } from "./helpers.js";

const t = useTwoTenantDb();
const insertEvent = (tid: string) => `WITH a AS (
  INSERT INTO actions(tenant_id,id,actor_id,action_type,target,payload,idempotency_key,result,created_at)
  VALUES ('${tid}','${randomUUID()}','${randomUUID()}','test.order','{}','{}','${randomUUID()}','{}',now()) RETURNING tenant_id, id)
  INSERT INTO outbox(tenant_id,id,action_id,event_type,payload,created_at)
  SELECT tenant_id, '${randomUUID()}', id, 'test.order', '{}', now() FROM a RETURNING seq`;

it("commits outbox rows out of seq order, so only processed_at marks delivery progress", () =>
  withClient(t.db.pool, (early) => withClient(t.db.pool, async (late) => {
    try {
      await early.query("BEGIN"); const low = Number((await early.query(insertEvent(t.a.id))).rows[0]!.seq);
      await late.query("BEGIN"); const high = Number((await late.query(insertEvent(t.a.id))).rows[0]!.seq);
      await late.query("COMMIT"); expect(low).toBeLessThan(high);
      const seqs = async (sql: string, p: unknown[]) => (await t.db.pool.query<{ seq: string }>(sql, p)).rows.map((r) => Number(r.seq));
      expect(await seqs("SELECT seq FROM outbox WHERE processed_at IS NULL AND seq IN ($1,$2) ORDER BY seq", [low, high])).toEqual([high]);
      await t.db.pool.query("UPDATE outbox SET processed_at = now() WHERE seq = $1", [high]);
      await early.query("COMMIT");
      expect(await seqs("SELECT seq FROM outbox WHERE seq > $1 AND seq IN ($2,$3)", [high, low, high])).toEqual([]);
      expect(await seqs("SELECT seq FROM outbox WHERE processed_at IS NULL AND seq IN ($1,$2)", [low, high])).toEqual([low]);
    } finally {
      await early.query("ROLLBACK").catch(() => undefined); await late.query("ROLLBACK").catch(() => undefined);
    }
  })));
