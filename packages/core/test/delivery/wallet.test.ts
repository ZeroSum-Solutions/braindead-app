// M3d prepaid wallet (delivery.md D-4, D-5, D-8): never negative, no overdraw, settle once.
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { captureReservation, creditWallet, getWallet, releaseReservation, reserveFunds } from "../../src/index.js";
import { createDeliveryHarness, PRICES, type DeliveryHarness } from "./helpers.js";

let h: DeliveryHarness, tenant: string;
beforeAll(async () => { h = await createDeliveryHarness(); });
beforeEach(async () => { tenant = await h.tenant(); });
afterEach(async () => { await h.reset(); });
afterAll(async () => { await h?.close(); });

const ledgerSum = async (tid: string) => Number((await h.rows<{ sum: string | null }>(
  "SELECT sum(amount)::text AS sum FROM wallet_ledger WHERE tenant_id=$1", [tid]))[0]!.sum ?? 0);

describe("credits and reservations", () => {
  it("applies credits idempotently, rejects conflicts/zero and reads empty wallet as zero", async () => {
    expect(await h.service((tx) => getWallet(tx, tenant))).toEqual({ currency: "usd", balance: 0, reserved: 0, available: 0 });
    const now = h.clock.now();
    const credit = (amount: number, key: string) =>
      h.service((tx) => creditWallet(tx, { tenantId: tenant, ledgerId: randomUUID(), amount, idempotencyKey: key, now }));
    expect(await credit(500, "topup-1")).toEqual({ applied: true, wallet: { currency: "usd", balance: 500, reserved: 0, available: 500 } });
    expect((await credit(500, "topup-1")).applied).toBe(false);
    await expect(credit(900, "topup-1")).rejects.toMatchObject({ code: "Conflict", details: { reason: "idempotency_conflict" } });
    await expect(credit(0, "topup-2")).rejects.toMatchObject({ code: "ValidationFailed" });
    expect([await h.wallet(tenant), await ledgerSum(tenant)]).toEqual([{ balance: 500, reserved: 0 }, 500]);
  });

  it("25 racing holds of 10 on 100 balance: exactly 10 win; one hold per delivery", async () => {
    await h.credit(tenant, 100);
    const ids = await h.deliveries(tenant, 25);
    const rf = (tid: string, deliveryId: string, amount: number) =>
      h.service((tx) => reserveFunds(tx, { tenantId: tid, deliveryId, reservationId: randomUUID(), amount, now: h.clock.now() }));
    expect((await Promise.all(ids.map((id) => rf(tenant, id, 10)))).filter(Boolean)).toHaveLength(10);
    expect(await h.wallet(tenant)).toEqual({ balance: 100, reserved: 100 });
    expect(await h.rows("SELECT 1 FROM wallet_reservations WHERE tenant_id=$1 AND status='held'", [tenant])).toHaveLength(10);

    const fresh = await h.tenant();
    await h.credit(fresh, 50);
    const [did] = await h.deliveries(fresh, 1);
    await rf(fresh, did!, 5);
    await expect(rf(fresh, did!, 5)).rejects.toMatchObject({ code: "23505", constraint: "wallet_reservations_one_held" });
    expect(await h.wallet(fresh)).toEqual({ balance: 50, reserved: 5 });
  });

  it("3 concurrent workers cannot overdraw funds for 3 sends across 8 deliveries", async () => {
    await h.credit(tenant, 3 * PRICES.email);
    const cid = await h.contact(tenant);
    for (let i = 0; i < 8; i += 1) await h.enqueue(tenant, { contactId: cid });
    const workers = [h.worker(), h.worker(), h.worker()];
    await workers[0]!.ingest();
    await Promise.all(workers.map((w) => w.runOnce({ claimLimit: 3 })));
    const rows = await h.rows<{ status: string; last_error: string | null }>(
      "SELECT status, last_error FROM message_deliveries WHERE tenant_id=$1", [tenant]);
    expect(rows.filter((r) => r.status === "sent")).toHaveLength(3);
    expect(rows.filter((r) => r.status !== "sent").every((r) => r.last_error === "insufficient_funds")).toBe(true);
    expect([await h.wallet(tenant), await ledgerSum(tenant)]).toEqual([{ balance: 0, reserved: 0 }, 0]);
    expect(h.provider.delivered.filter((i) => i.request.tenantId === tenant)).toHaveLength(3);
  });

  it("settles a reservation once under racing captures, and DB checks refuse negative/over-held", async () => {
    await h.credit(tenant, 50);
    const [[did], now] = [await h.deliveries(tenant, 1), h.clock.now()];
    const held = await h.service((tx) =>
      reserveFunds(tx, { tenantId: tenant, deliveryId: did!, reservationId: randomUUID(), amount: 20, now }));
    const cap = () => h.service((tx) => captureReservation(tx, { tenantId: tenant, reservationId: held!.id, ledgerId: randomUUID(), now }));
    expect((await Promise.all([cap(), cap()])).sort()).toEqual(["already_settled", "captured"]);
    expect(await h.service((tx) => releaseReservation(tx, { tenantId: tenant, reservationId: held!.id, now }))).toBe("already_settled");
    expect(await h.wallet(tenant)).toEqual({ balance: 30, reserved: 0 });
    expect(await h.rows("SELECT amount FROM wallet_ledger WHERE tenant_id=$1 AND kind='capture'", [tenant])).toEqual([{ amount: "-20" }]);
    await expect(h.exec("UPDATE wallets SET reserved = 31 WHERE tenant_id=$1", [tenant]))
      .rejects.toMatchObject({ code: "23514", constraint: "wallets_reserved_within_balance" });
    await expect(h.exec("UPDATE wallets SET balance = -1 WHERE tenant_id=$1", [tenant])).rejects.toMatchObject({ code: "23514" });
  });
});

describe("runtime role (two tenants) and ledger immutability", () => {
  it("isolates wallets and denies all money/ledger writes (runtime & service roles)", async () => {
    const other = await h.tenant();
    await h.credit(tenant, 70); await h.credit(other, 30);
    const read = (tid: string) => h.database.db.tenant(tid, async (tx) => (await tx.query("SELECT tenant_id, balance FROM wallets")).rows);
    expect([await read(tenant), await read(other)]).toEqual([
      [{ tenant_id: tenant, balance: "70" }], [{ tenant_id: other, balance: "30" }],
    ]);
    const creditSql = "INSERT INTO wallet_ledger (tenant_id,id,kind,amount,idempotency_key,created_at) "
      + "VALUES ($1,gen_random_uuid(),'credit',1000,'free','2026-10-20T00:00Z')";
    for (const sql of [
      "UPDATE wallets SET balance = balance + 1000", creditSql, "UPDATE wallet_reservations SET status='released'",
      "UPDATE message_deliveries SET status='pending'", "DELETE FROM wallet_ledger",
    ]) await expect(h.database.db.tenant(other, (tx) => tx.query(sql, sql.includes("$1") ? [other] : [])), sql)
      .rejects.toMatchObject({ code: "42501" });
    for (const sql of ["UPDATE wallet_ledger SET amount = 1 WHERE tenant_id=$1", "DELETE FROM wallet_ledger WHERE tenant_id=$1"])
      await expect(h.exec(sql, [tenant])).rejects.toMatchObject({ code: "42501" });
  });
});
