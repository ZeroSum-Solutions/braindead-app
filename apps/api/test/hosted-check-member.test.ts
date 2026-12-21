import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import { asService } from "@zs/db";
import { temporaryMember } from "../src/hosted-check-member.js";
import { useDb } from "./helpers-t09.js";

function losingReplies(pool: Pool, fails: (text: string) => boolean): Pool {
  let lost = false;
  return new Proxy(pool, { get(t, k) {
    if (k !== "connect") return Reflect.get(t, k, t);
    return async () => { const c = await t.connect(); return new Proxy(c, { get(inn, n) {
      if (n !== "query") { const v = Reflect.get(inn, n, inn); return typeof v === "function" ? v.bind(inn) : v; }
      return async (...a: Parameters<PoolClient["query"]>) => {
        const res = await (inn.query as (...x: unknown[]) => Promise<unknown>)(...a);
        if (!lost && typeof a[0] === "string" && fails(a[0])) { lost = true; throw new Error("Connection terminated unexpectedly"); }
        return res;
      };
    } }); };
  } });
}
describe("check:hosted temporary member", () => {
  const sdb = useDb(false); let tid = "";
  beforeAll(async () => { tid = randomUUID();
    await asService(sdb.db.servicePool, (tx) => tx.query("INSERT INTO tenants (tenant_id,name) VALUES ($1,'Tenant A')", [tid])); });
  const user = () => ({ email: `zs-check-a-${randomUUID()}@example.com`, userId: randomUUID() });
  const cnt = async (id: string) => (await sdb.db.pool.query("SELECT 1 FROM tenant_members WHERE id=$1", [id])).rowCount;
  it("handles clean add/remove, lost COMMIT, failed DELETE, and no-op/failed add", async () => {
    const m1 = temporaryMember(sdb.db.servicePool, tid, randomUUID); await m1.add(user());
    expect([await cnt(m1.memberId), await m1.remove(), await cnt(m1.memberId)])
      .toEqual([1, { ok: true, detail: { memberId: m1.memberId, deleted: true, absent: true, error: null } }, 0]);
    const m2 = temporaryMember(losingReplies(sdb.db.servicePool, (t) => t === "COMMIT"), tid, randomUUID);
    await expect(m2.add(user())).rejects.toThrow(/Connection terminated/);
    expect([await cnt(m2.memberId), await m2.remove(), await cnt(m2.memberId)])
      .toEqual([1, { ok: true, detail: { memberId: m2.memberId, deleted: true, absent: true, error: null } }, 0]);
    const m3 = temporaryMember(losingReplies(sdb.db.servicePool, (t) => t.startsWith("DELETE FROM tenant_members")), tid, randomUUID);
    await m3.add(user());
    expect([await m3.remove(), await cnt(m3.memberId)])
      .toMatchObject([{ ok: false, detail: { deleted: false, absent: false, error: "Connection terminated unexpectedly" } }, 1]);
    await asService(sdb.db.servicePool, (tx) => tx.query("DELETE FROM tenant_members WHERE id=$1", [m3.memberId]));
    const m4 = temporaryMember(sdb.db.servicePool, randomUUID(), randomUUID);
    expect(await m4.remove()).toBeNull(); await expect(m4.add(user())).rejects.toThrow();
    expect(await m4.remove()).toMatchObject({ ok: true, detail: { deleted: false, absent: true, error: null } });
  });
});
