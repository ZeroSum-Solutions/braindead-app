// Prepaid wallet & job reservations (delivery.md D-4, D-5, D-8, D-11 rev 5).
import { randomUUID } from "node:crypto";
import { WALLET_JOB_KINDS } from "@zs/contracts";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_JOB_REGISTRY, captureReservation, creditWallet, findStaleHolds, getWallet, heldReservationForJob,
  jobRowLock, releaseReservation, reserveForJob, reserveFunds, type JobRegistry,
} from "../../src/index.js";
import { has, PRICES, useDeliverySuite } from "./helpers.js";

const DAY = 86_400_000;
let registry: JobRegistry;
const s = useDeliverySuite({
  setup: async (h) => {
    await h.database.pool.query(
      "CREATE TABLE public.test_priced_jobs (tenant_id uuid NOT NULL REFERENCES public.tenants(tenant_id),id uuid NOT NULL,"
      + "PRIMARY KEY (tenant_id,id));GRANT SELECT,INSERT,UPDATE ON public.test_priced_jobs TO service_role;"
      + "CREATE TABLE public.test_other_jobs (tenant_id uuid NOT NULL REFERENCES public.tenants(tenant_id),id uuid NOT NULL,"
      + "PRIMARY KEY (tenant_id,id));GRANT SELECT,INSERT,UPDATE ON public.test_other_jobs TO service_role;");
    registry = { ...DEFAULT_JOB_REGISTRY, enrichment: jobRowLock("test_priced_jobs"), image_job: jobRowLock("test_other_jobs") };
  },
});

async function jobs(tid: string, n: number, table = "test_priced_jobs"): Promise<string[]> {
  const ids = Array.from({ length: n }, randomUUID);
  for (const id of ids) await s.exec(`INSERT INTO ${table} (tenant_id, id) VALUES ($1,$2)`, [tid, id]);
  return ids;
}
type Kind = Parameters<typeof reserveForJob>[1]["jobKind"];
const resv = (tid: string, jobKind: Kind, jobId: string, amount: number, now = s.h.clock.now(), currency = "usd") =>
  s.svc((tx) => reserveForJob(tx, { tenantId: tid, jobKind, jobId, reservationId: randomUUID(), amount, currency, now }, registry));
const rf = (tid: string, deliveryId: string, amount: number, now = s.h.clock.now()) =>
  s.svc((tx) => reserveFunds(tx, { tenantId: tid, deliveryId, reservationId: randomUUID(), amount, now }));
const ledger = (tid: string) => s.rows<{ amount: string; idempotency_key: string; reservation_id: string }>(
  "SELECT amount, idempotency_key, reservation_id FROM wallet_ledger WHERE tenant_id=$1 AND kind='capture'", [tid]);
const ledgerSum = async (tid: string) => Number((await s.rows<{ sum: string | null }>(
  "SELECT sum(amount)::text AS sum FROM wallet_ledger WHERE tenant_id=$1", [tid]))[0]!.sum ?? 0);
const cap = (rid: string, amount?: number, now = s.h.clock.now()) => s.svc((tx) => captureReservation(tx, {
  tenantId: s.tenant, reservationId: rid, ledgerId: randomUUID(), now, ...(amount === undefined ? {} : { amount }),
}));
const rel = (rid: string, tid = s.tenant, now = s.h.clock.now()) =>
  s.svc((tx) => releaseReservation(tx, { tenantId: tid, reservationId: rid, now }));

describe("prepaid wallet credits, reservations and RLS (D-4, D-5, D-8)", () => {
  it("applies credits idempotently, rejects conflicts/zero and reads empty wallet as zero", async () => {
    expect(await s.svc((tx) => getWallet(tx, s.tenant))).toEqual({ currency: "usd", balance: 0, reserved: 0, available: 0 });
    const credit = (amount: number, key: string) =>
      s.svc((tx) => creditWallet(tx, { tenantId: s.tenant, ledgerId: randomUUID(), amount, idempotencyKey: key, now: s.h.clock.now() }));
    expect([await credit(500, "topup-1"), (await credit(500, "topup-1")).applied])
      .toEqual([{ applied: true, wallet: { currency: "usd", balance: 500, reserved: 0, available: 500 } }, false]);
    await expect(credit(900, "topup-1")).rejects.toMatchObject({ code: "Conflict", details: { reason: "idempotency_conflict" } });
    await expect(credit(0, "topup-2")).rejects.toMatchObject({ code: "ValidationFailed" });
    expect([await s.wal(), await ledgerSum(s.tenant)]).toEqual([{ balance: 500, reserved: 0 }, 500]);
  });

  it("25 racing holds of 10 on 100 balance: exactly 10 win; one hold per delivery", async () => {
    await s.h.credit(s.tenant, 100);
    const ids = await s.h.deliveries(s.tenant, 25);
    expect([(await Promise.all(ids.map((id) => rf(s.tenant, id, 10)))).filter(Boolean).length, await s.wal(),
      (await s.rows("SELECT 1 FROM wallet_reservations WHERE tenant_id=$1 AND status='held'", [s.tenant])).length])
      .toEqual([10, { balance: 100, reserved: 100 }, 10]);
    const fresh = await s.h.tenant(); await s.h.credit(fresh, 50);
    const [did] = await s.h.deliveries(fresh, 1);
    await rf(fresh, did!, 5);
    await expect(rf(fresh, did!, 5)).rejects.toMatchObject({ code: "23505", constraint: "wallet_reservations_one_held" });
    expect(await s.wal(fresh)).toEqual({ balance: 50, reserved: 5 });
  });

  it("3 concurrent workers cannot overdraw funds for 3 sends across 8 deliveries", async () => {
    await s.h.credit(s.tenant, 3 * PRICES.email);
    const cid = await s.h.contact(s.tenant);
    for (let i = 0; i < 8; i += 1) await s.enq({ contactId: cid });
    const workers = [s.w(), s.w(), s.w()];
    await workers[0]!.ingest();
    await Promise.all(workers.map((w) => w.runOnce({ claimLimit: 3 })));
    const rows = await s.rows<{ status: string; last_error: string | null }>(
      "SELECT status, last_error FROM message_deliveries WHERE tenant_id=$1", [s.tenant]);
    expect([rows.filter((r) => r.status === "sent").length,
      rows.filter((r) => r.status !== "sent").every((r) => r.last_error === "insufficient_funds"),
      await s.wal(), await ledgerSum(s.tenant),
      s.h.provider.delivered.filter((i) => i.request.tenantId === s.tenant).length]).toEqual([3, true, { balance: 0, reserved: 0 }, 0, 3]);
  });

  it("settles a reservation once under racing captures, and DB checks refuse negative/over-held", async () => {
    await s.h.credit(s.tenant, 50);
    const [[did], now] = [await s.h.deliveries(s.tenant, 1), s.h.clock.now()];
    const held = (await rf(s.tenant, did!, 20, now))!;
    expect([(await Promise.all([cap(held.id, undefined, now), cap(held.id, undefined, now)])).sort(),
      await rel(held.id, s.tenant, now), await s.wal(),
      await s.rows("SELECT amount FROM wallet_ledger WHERE tenant_id=$1 AND kind='capture'", [s.tenant])])
      .toEqual([["already_settled", "captured"], "already_settled", { balance: 30, reserved: 0 }, [{ amount: "-20" }]]);
    await expect(s.exec("UPDATE wallets SET reserved = 31 WHERE tenant_id=$1", [s.tenant]))
      .rejects.toMatchObject({ code: "23514", constraint: "wallets_reserved_within_balance" });
    await expect(s.exec("UPDATE wallets SET balance = -1 WHERE tenant_id=$1", [s.tenant])).rejects.toMatchObject({ code: "23514" });
  });

  it("isolates wallets and denies all money/ledger writes (runtime & service roles)", async () => {
    const other = await s.h.tenant();
    await s.h.credit(s.tenant, 70); await s.h.credit(other, 30);
    const read = (tid: string) =>
      s.h.database.db.tenant(tid, async (tx) => (await tx.query("SELECT tenant_id, balance FROM wallets")).rows);
    expect([await read(s.tenant), await read(other)])
      .toEqual([[{ tenant_id: s.tenant, balance: "70" }], [{ tenant_id: other, balance: "30" }]]);
    const creditSql = "INSERT INTO wallet_ledger (tenant_id,id,kind,amount,idempotency_key,created_at) "
      + "VALUES ($1,gen_random_uuid(),'credit',1000,'free','2026-10-20T00:00Z')";
    for (const sql of ["UPDATE wallets SET balance = balance + 1000", creditSql, "UPDATE wallet_reservations SET status='released'",
      "UPDATE message_deliveries SET status='pending'", "DELETE FROM wallet_ledger"])
      await expect(s.h.database.db.tenant(other, (tx) => tx.query(sql, sql.includes("$1") ? [other] : [])), sql)
        .rejects.toMatchObject({ code: "42501" });
    for (const sql of ["UPDATE wallet_ledger SET amount = 1 WHERE tenant_id=$1", "DELETE FROM wallet_ledger WHERE tenant_id=$1"])
      await expect(s.exec(sql, [s.tenant])).rejects.toMatchObject({ code: "42501" });
  });
});

describe("reserve before the vendor call (D-11, D-5)", () => {
  it("holds funds by kind+id, rejects insufficient/currency/owed, and supports reserveFunds compat", async () => {
    await s.h.credit(s.tenant, 100);
    const [[jobId], [did]] = [await jobs(s.tenant, 1), await s.h.deliveries(s.tenant, 1)];
    const held = await resv(s.tenant, "enrichment", jobId!, 30);
    expect([held, await s.wal(),
      await s.rows("SELECT job_kind, job_id, delivery_id, amount, status FROM wallet_reservations WHERE tenant_id=$1", [s.tenant]),
      await s.svc((tx) => heldReservationForJob(tx, s.tenant, "enrichment", jobId!)),
      await s.svc((tx) => heldReservationForJob(tx, s.tenant, "image_job", jobId!))]).toEqual([
      has({ amount: 30 }), { balance: 100, reserved: 30 },
      [{ job_kind: "enrichment", job_id: jobId, delivery_id: null, amount: "30", status: "held" }], held, null,
    ]);
    const dHold = await rf(s.tenant, did!, 7);
    expect([dHold, await s.rows("SELECT job_kind, job_id, delivery_id FROM wallet_reservations WHERE tenant_id=$1 AND id=$2",
      [s.tenant, dHold!.id])]).toEqual([has({ amount: 7 }), [{ job_kind: "message_delivery", job_id: did, delivery_id: did }]]);
    await expect(rf(s.tenant, randomUUID(), 1)).rejects.toMatchObject({ details: { reason: "job_not_found" } });

    const fresh = await s.h.tenant(); await s.h.credit(fresh, 10);
    const [fJob] = await jobs(fresh, 1);
    expect([await resv(fresh, "enrichment", fJob!, 11),
      await resv(fresh, "enrichment", fJob!, 5, s.h.clock.now(), "eur")]).toEqual([null, null]);
    await s.exec("UPDATE wallets SET owed = 1 WHERE tenant_id=$1", [fresh]);
    expect([await resv(fresh, "enrichment", fJob!, 5), await s.wal(fresh)]).toEqual([null, { balance: 10, reserved: 0 }]);
  });

  it("30 racing holds of 10 across 3 kinds on 100 balance: exactly 10 win", async () => {
    await s.h.credit(s.tenant, 100);
    const [msgs, enr, imgs] = [await s.h.deliveries(s.tenant, 10), await jobs(s.tenant, 10), await jobs(s.tenant, 10, "test_other_jobs")];
    const results = await Promise.all([
      ...msgs.map((id) => resv(s.tenant, "message_delivery", id, 10)),
      ...enr.map((id) => resv(s.tenant, "enrichment", id, 10)), ...imgs.map((id) => resv(s.tenant, "image_job", id, 10)),
    ]);
    expect([results.filter(Boolean).length, await s.wal(),
      (await s.rows("SELECT 1 FROM wallet_reservations WHERE tenant_id=$1 AND status='held'", [s.tenant])).length])
      .toEqual([10, { balance: 100, reserved: 100 }, 10]);
  });

  it("enforces one hold per job+kind, refuses absent/foreign jobs and unavailable/invalid kinds", async () => {
    await s.h.credit(s.tenant, 100);
    const other = await s.h.tenant();
    const [[jobId], [theirs], [delivery]] = [await jobs(s.tenant, 1), await jobs(other, 1), await s.h.deliveries(other, 1)];
    await s.exec("INSERT INTO test_other_jobs (tenant_id, id) VALUES ($1,$2)", [s.tenant, jobId]);
    await resv(s.tenant, "enrichment", jobId!, 5);
    await expect(resv(s.tenant, "enrichment", jobId!, 5))
      .rejects.toMatchObject({ code: "23505", constraint: "wallet_reservations_one_held" });
    expect(await resv(s.tenant, "image_job", jobId!, 5)).toMatchObject({ amount: 5 });
    for (const [k, id] of [["enrichment", randomUUID()], ["enrichment", theirs!], ["message_delivery", delivery!]] as const)
      await expect(resv(s.tenant, k, id, 5)).rejects.toMatchObject({ code: "Conflict", details: { reason: "job_not_found" } });
    const rawRes = (jobKind: string) => s.svc((tx) => reserveForJob(tx, {
      tenantId: s.tenant, jobKind: jobKind as Kind, jobId: randomUUID(), reservationId: randomUUID(), amount: 5, currency: "usd",
      now: s.h.clock.now(),
    }));
    await expect(rawRes("voice_minutes")).rejects.toMatchObject({ code: "Conflict", details: { reason: "job_kind_unavailable" } });
    await expect(rawRes("sms_burst")).rejects.toMatchObject({ code: "ValidationFailed" });
    await expect(resv(s.tenant, "enrichment", randomUUID(), 0)).rejects.toMatchObject({ code: "ValidationFailed" });
    expect(await s.wal()).toEqual({ balance: 100, reserved: 10 });
  });
});

describe("capture, release and stale holds (D-11)", () => {
  it("captures partially/fully/omitted idempotently, refuses invalid/over-capture, races once, releases/re-holds", async () => {
    await s.h.credit(s.tenant, 100);
    const [j1, j2, j3, j4, j5] = await jobs(s.tenant, 5);
    const hold = (await resv(s.tenant, "enrichment", j1!, 40))!;
    expect([await cap(hold.id, 25), await s.wal(), await s.svc((tx) => getWallet(tx, s.tenant)),
      await ledger(s.tenant), await cap(hold.id, 25), await rel(hold.id)]).toEqual([
      "captured", { balance: 75, reserved: 0 }, has({ available: 75 }),
      [{ amount: "-25", idempotency_key: `capture:${hold.id}`, reservation_id: hold.id }], "already_settled", "already_settled",
    ]);
    const [h2, h3] = [(await resv(s.tenant, "enrichment", j2!, 40))!, (await resv(s.tenant, "enrichment", j3!, 10))!];
    expect([await cap(h2.id), await cap(h3.id, 10), await s.wal()]).toEqual(["captured", "captured", { balance: 25, reserved: 0 }]);

    const h4 = (await resv(s.tenant, "enrichment", j4!, 20))!;
    await expect(cap(h4.id, 21)).rejects.toMatchObject({ code: "Conflict", details: { reason: "capture_exceeds_hold" } });
    for (const bad of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1])
      await expect(cap(h4.id, bad), String(bad)).rejects.toMatchObject({ code: "ValidationFailed" });
    expect((await Promise.all([cap(h4.id, 10), cap(h4.id, 15)])).sort()).toEqual(["already_settled", "captured"]);
    const r = (await ledger(s.tenant)).find((row) => row.reservation_id === h4.id)!;
    expect(await s.wal()).toEqual({ balance: 25 + Number(r.amount), reserved: 0 });

    const h5 = (await resv(s.tenant, "enrichment", j5!, 10))!;
    expect([await rel(h5.id), await s.svc((tx) => heldReservationForJob(tx, s.tenant, "enrichment", j5!))]).toEqual(["released", null]);
    const h6 = (await resv(s.tenant, "enrichment", j5!, 5))!;
    expect(await cap(h6.id, 5)).toBe("captured");
    const h7 = (await resv(s.tenant, "enrichment", j5!, 5))!;
    await expect(cap(h7.id)).rejects.toMatchObject({ code: "23505", constraint: "wallet_reservations_one_capture" });
  });

  it("reports holds strictly older than 24h without settling, and paginates oldest-first", async () => {
    const other = await s.h.tenant(); await s.h.credit(s.tenant, 100); await s.h.credit(other, 100);
    const [[oldJ, newJ, capJ, relJ], [otherJ], [delivery], t0] = [
      await jobs(s.tenant, 4), await jobs(other, 1), await s.h.deliveries(s.tenant, 1), s.h.clock.now()];
    const [old, msg, theirs, fresh, done, gone] = [
      (await resv(s.tenant, "enrichment", oldJ!, 5, t0))!, (await resv(s.tenant, "message_delivery", delivery!, 3, t0))!,
      (await resv(other, "enrichment", otherJ!, 4, new Date(t0.getTime() - 1000)))!,
      (await resv(s.tenant, "enrichment", newJ!, 6, new Date(t0.getTime() + 7_200_000)))!,
      (await resv(s.tenant, "enrichment", capJ!, 2, t0))!, (await resv(s.tenant, "enrichment", relJ!, 2, t0))!,
    ];
    await cap(done.id, undefined, t0); await rel(gone.id, s.tenant, t0);
    const sweep = async (at: number) => (await s.svc((tx) => findStaleHolds(tx, { now: new Date(at) })))
      .filter((x) => x.tenantId === s.tenant || x.tenantId === other);
    const wb = await s.wal();
    expect([await sweep(t0.getTime() + DAY - 1000), (await sweep(t0.getTime() + DAY)).map((x) => x.reservationId)])
      .toEqual([[], [theirs.id]]);
    const rep = await sweep(t0.getTime() + DAY + 1);
    expect([rep.length, rep.map((x) => x.reservationId).includes(fresh.id), await s.wal()]).toEqual([3, false, wb]);
    expect(rep).toEqual(expect.arrayContaining([
      { code: "stale_hold", tenantId: other, jobKind: "enrichment", jobId: otherJ, reservationId: theirs.id,
        amount: 4, heldSince: new Date(t0.getTime() - 1000) },
      { code: "stale_hold", tenantId: s.tenant, jobKind: "enrichment", jobId: oldJ, reservationId: old.id, amount: 5, heldSince: t0 },
      { code: "stale_hold", tenantId: s.tenant, jobKind: "message_delivery", jobId: delivery,
        reservationId: msg.id, amount: 3, heldSince: t0 },
    ]));

    const [ids, oldTs] = [await jobs(s.tenant, 3), s.h.clock.now().getTime() - 400 * DAY];
    for (const [id, off] of [[ids[0]!, 2000], [ids[1]!, 0], [ids[2]!, 1000]] as const)
      await resv(s.tenant, "enrichment", id, 1, new Date(oldTs + off));
    const p1 = await s.svc((tx) => findStaleHolds(tx, { now: s.h.clock.now(), limit: 2 }));
    expect([p1.map((x) => x.jobId),
      (await s.svc((tx) => findStaleHolds(tx, { now: s.h.clock.now(), limit: 1, after: p1[1]! }))).map((x) => x.jobId)])
      .toEqual([[ids[1], ids[2]], [ids[0]]]);
  });
});

describe("runtime role and table checks (D-11 migration)", () => {
  it("isolates job_kind/job_id under runtime role and forbids all writes", async () => {
    const other = await s.h.tenant(); await s.h.credit(s.tenant, 50); await s.h.credit(other, 50);
    const [[mine], [theirs]] = [await jobs(s.tenant, 1), await jobs(other, 1)];
    await resv(s.tenant, "enrichment", mine!, 5); await resv(other, "enrichment", theirs!, 6);
    const read = (tid: string, sql = "SELECT tenant_id, job_kind, job_id, delivery_id FROM wallet_reservations") =>
      s.h.database.db.tenant(tid, async (tx) => (await tx.query(sql)).rows);
    expect([await read(s.tenant), await read(other), await read(s.tenant, `SELECT 1 FROM wallet_reservations WHERE job_id='${theirs}'`)])
      .toEqual([[{ tenant_id: s.tenant, job_kind: "enrichment", job_id: mine, delivery_id: null }],
        [{ tenant_id: other, job_kind: "enrichment", job_id: theirs, delivery_id: null }], []]);
    const crossIns = "INSERT INTO wallet_reservations (tenant_id,id,job_kind,job_id,amount,created_at) "
      + `VALUES ('${other}',gen_random_uuid(),'enrichment',gen_random_uuid(),1,'2026-10-23T00:00Z')`;
    for (const sql of ["UPDATE wallet_reservations SET job_kind='image_job'", "UPDATE wallet_reservations SET job_id=gen_random_uuid()",
      crossIns, "DELETE FROM wallet_reservations"])
      await expect(s.h.database.db.tenant(s.tenant, (tx) => tx.query(sql)), sql).rejects.toMatchObject({ code: "42501" });
  });

  it("matches WALLET_JOB_KINDS and enforces job_delivery, kind, NOT NULL and FK checks", async () => {
    const [row] = await s.rows<{ def: string }>(
      "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname='wallet_reservations_job_kind'");
    expect([...row!.def.matchAll(/'([a-z_]+)'::text/g)].map((m) => m[1]!).sort()).toEqual([...WALLET_JOB_KINDS].sort());
    const ins = (k: string | null, j: string | null, d: string | null) => s.exec(
      "INSERT INTO wallet_reservations (tenant_id,id,job_kind,job_id,delivery_id,amount,created_at) VALUES ($1,$2,$3,$4,$5,1,$6)",
      [s.tenant, randomUUID(), k, j, d, s.h.clock.now()]);
    const [[did], id, missing] = [await s.h.deliveries(s.tenant, 1), randomUUID(), randomUUID()];
    for (const [k, j, d] of [["enrichment", id, did!], ["enrichment", did!, did!],
      ["message_delivery", did!, null], ["message_delivery", id, did!]] as const)
      await expect(ins(k, j, d)).rejects.toMatchObject({ code: "23514", constraint: "wallet_reservations_job_delivery" });
    await expect(ins("message_delivery", did!, did!)).resolves.toBeUndefined();
    await expect(ins("enrichment", id, null)).resolves.toBeUndefined();
    await expect(ins("sms_burst", randomUUID(), null)).rejects.toMatchObject({ code: "23514", constraint: "wallet_reservations_job_kind" });
    for (const [k, j, d, code] of [[null, randomUUID(), null, "23502"], ["enrichment", null, null, "23502"],
      ["message_delivery", missing, missing, "23503"]] as const) await expect(ins(k, j, d)).rejects.toMatchObject({ code });
  });
});
