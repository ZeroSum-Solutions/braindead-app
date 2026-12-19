// Wallet reservations for any priced job (delivery.md D-11, rev 5): D-4/D-5 hold for every kind.
import { randomUUID } from "node:crypto";
import { WALLET_JOB_KINDS } from "@zs/contracts";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_JOB_REGISTRY, captureReservation, findStaleHolds, getWallet, heldReservationForJob,
  jobRowLock, releaseReservation, reserveForJob, reserveFunds, type JobRegistry,
} from "../../src/index.js";
import { createDeliveryHarness, type DeliveryHarness } from "./helpers.js";

const DAY = 86_400_000;
let h: DeliveryHarness, tenant: string, registry: JobRegistry;
beforeAll(async () => {
  h = await createDeliveryHarness();
  await h.database.pool.query(
    "CREATE TABLE public.test_priced_jobs (tenant_id uuid NOT NULL REFERENCES public.tenants(tenant_id),id uuid NOT NULL,"
    + "PRIMARY KEY (tenant_id,id));GRANT SELECT,INSERT,UPDATE ON public.test_priced_jobs TO service_role;"
    + "CREATE TABLE public.test_other_jobs (tenant_id uuid NOT NULL REFERENCES public.tenants(tenant_id),id uuid NOT NULL,"
    + "PRIMARY KEY (tenant_id,id));GRANT SELECT,INSERT,UPDATE ON public.test_other_jobs TO service_role;");
  registry = { ...DEFAULT_JOB_REGISTRY, enrichment: jobRowLock("test_priced_jobs"), image_job: jobRowLock("test_other_jobs") };
});
beforeEach(async () => { tenant = await h.tenant(); });
afterEach(async () => { await h.reset(); });
afterAll(async () => { await h?.close(); });

async function jobs(tid: string, n: number, table = "test_priced_jobs"): Promise<string[]> {
  const ids = Array.from({ length: n }, randomUUID);
  for (const id of ids) await h.exec(`INSERT INTO ${table} (tenant_id, id) VALUES ($1,$2)`, [tid, id]);
  return ids;
}
type Kind = Parameters<typeof reserveForJob>[1]["jobKind"];
const resv = (tid: string, jobKind: Kind, jobId: string, amount: number, now = h.clock.now(), currency = "usd") =>
  h.service((tx) => reserveForJob(tx, { tenantId: tid, jobKind, jobId, reservationId: randomUUID(), amount, currency, now }, registry));
const ledger = (tid: string) => h.rows<{ amount: string; idempotency_key: string; reservation_id: string }>(
  "SELECT amount, idempotency_key, reservation_id FROM wallet_ledger WHERE tenant_id=$1 AND kind='capture'", [tid]);
const cap = (rid: string, amount?: number) => h.service((tx) => captureReservation(tx, {
  tenantId: tenant, reservationId: rid, ledgerId: randomUUID(), now: h.clock.now(), ...(amount === undefined ? {} : { amount }),
}));
const rel = (rid: string, tid = tenant, now = h.clock.now()) =>
  h.service((tx) => releaseReservation(tx, { tenantId: tid, reservationId: rid, now }));

describe("reserve before the vendor call (D-11, D-5)", () => {
  it("holds funds by kind+id, rejects insufficient/currency/owed, and supports reserveFunds compat", async () => {
    await h.credit(tenant, 100);
    const [[jobId], [did]] = [await jobs(tenant, 1), await h.deliveries(tenant, 1)];
    const held = await resv(tenant, "enrichment", jobId!, 30);
    expect([held, await h.wallet(tenant),
      await h.rows("SELECT job_kind, job_id, delivery_id, amount, status FROM wallet_reservations WHERE tenant_id=$1", [tenant]),
      await h.service((tx) => heldReservationForJob(tx, tenant, "enrichment", jobId!)),
      await h.service((tx) => heldReservationForJob(tx, tenant, "image_job", jobId!))]).toEqual([
      expect.objectContaining({ amount: 30 }), { balance: 100, reserved: 30 },
      [{ job_kind: "enrichment", job_id: jobId, delivery_id: null, amount: "30", status: "held" }], held, null,
    ]);

    const rf = (deliveryId: string, amount: number) =>
      h.service((tx) => reserveFunds(tx, { tenantId: tenant, deliveryId, reservationId: randomUUID(), amount, now: h.clock.now() }));
    const dHold = await rf(did!, 7);
    expect(dHold).toMatchObject({ amount: 7 });
    expect(await h.rows("SELECT job_kind, job_id, delivery_id FROM wallet_reservations WHERE tenant_id=$1 AND id=$2", [tenant, dHold!.id]))
      .toEqual([{ job_kind: "message_delivery", job_id: did, delivery_id: did }]);
    await expect(rf(randomUUID(), 1)).rejects.toMatchObject({ details: { reason: "job_not_found" } });

    const fresh = await h.tenant();
    await h.credit(fresh, 10);
    const [fJob] = await jobs(fresh, 1);
    expect(await resv(fresh, "enrichment", fJob!, 11)).toBeNull();
    expect(await resv(fresh, "enrichment", fJob!, 5, h.clock.now(), "eur")).toBeNull();
    await h.exec("UPDATE wallets SET owed = 1 WHERE tenant_id=$1", [fresh]);
    expect(await resv(fresh, "enrichment", fJob!, 5)).toBeNull();
    expect(await h.wallet(fresh)).toEqual({ balance: 10, reserved: 0 });
  });

  it("30 racing holds of 10 across 3 kinds on 100 balance: exactly 10 win", async () => {
    await h.credit(tenant, 100);
    const [msgs, enr, imgs] = [await h.deliveries(tenant, 10), await jobs(tenant, 10), await jobs(tenant, 10, "test_other_jobs")];
    const results = await Promise.all([
      ...msgs.map((id) => resv(tenant, "message_delivery", id, 10)),
      ...enr.map((id) => resv(tenant, "enrichment", id, 10)), ...imgs.map((id) => resv(tenant, "image_job", id, 10)),
    ]);
    expect(results.filter(Boolean)).toHaveLength(10);
    expect(await h.wallet(tenant)).toEqual({ balance: 100, reserved: 100 });
    expect(await h.rows("SELECT 1 FROM wallet_reservations WHERE tenant_id=$1 AND status='held'", [tenant])).toHaveLength(10);
  });

  it("enforces one hold per job+kind, refuses absent/foreign jobs and unavailable/invalid kinds", async () => {
    await h.credit(tenant, 100);
    const other = await h.tenant();
    const [[jobId], [theirs], [delivery]] = [await jobs(tenant, 1), await jobs(other, 1), await h.deliveries(other, 1)];
    await h.exec("INSERT INTO test_other_jobs (tenant_id, id) VALUES ($1,$2)", [tenant, jobId]);
    await resv(tenant, "enrichment", jobId!, 5);
    await expect(resv(tenant, "enrichment", jobId!, 5))
      .rejects.toMatchObject({ code: "23505", constraint: "wallet_reservations_one_held" });
    expect(await resv(tenant, "image_job", jobId!, 5)).toMatchObject({ amount: 5 });
    for (const [k, id] of [["enrichment", randomUUID()], ["enrichment", theirs!], ["message_delivery", delivery!]] as const)
      await expect(resv(tenant, k, id, 5)).rejects.toMatchObject({ code: "Conflict", details: { reason: "job_not_found" } });
    const rawRes = (jobKind: string) => h.service((tx) => reserveForJob(tx, {
      tenantId: tenant, jobKind: jobKind as Kind, jobId: randomUUID(), reservationId: randomUUID(), amount: 5, currency: "usd",
      now: h.clock.now(),
    }));
    await expect(rawRes("voice_minutes")).rejects.toMatchObject({ code: "Conflict", details: { reason: "job_kind_unavailable" } });
    await expect(rawRes("sms_burst")).rejects.toMatchObject({ code: "ValidationFailed" });
    await expect(resv(tenant, "enrichment", randomUUID(), 0)).rejects.toMatchObject({ code: "ValidationFailed" });
    expect(await h.wallet(tenant)).toEqual({ balance: 100, reserved: 10 });
  });
});

describe("capture, release and stale holds (D-11)", () => {
  const held = async (amount: number) => {
    await h.credit(tenant, 100);
    const [jobId] = await jobs(tenant, 1);
    return { jobId: jobId!, hold: (await resv(tenant, "enrichment", jobId!, amount))! };
  };

  it("captures partially/fully/omitted idempotently, refuses invalid/over-capture, races once, releases/re-holds", async () => {
    const { hold } = await held(40);
    expect([await cap(hold.id, 25), await h.wallet(tenant)]).toEqual(["captured", { balance: 75, reserved: 0 }]);
    expect(await h.service((tx) => getWallet(tx, tenant))).toMatchObject({ available: 75 });
    expect(await ledger(tenant)).toEqual([{ amount: "-25", idempotency_key: `capture:${hold.id}`, reservation_id: hold.id }]);
    expect([await cap(hold.id, 25), await rel(hold.id)]).toEqual(["already_settled", "already_settled"]);
    const [j2, j3] = await jobs(tenant, 2);
    const [h2, h3] = [(await resv(tenant, "enrichment", j2!, 40))!, (await resv(tenant, "enrichment", j3!, 10))!];
    expect([await cap(h2.id), await cap(h3.id, 10)]).toEqual(["captured", "captured"]);
    expect(await h.wallet(tenant)).toEqual({ balance: 25, reserved: 0 });

    const [j4] = await jobs(tenant, 1);
    const h4 = (await resv(tenant, "enrichment", j4!, 20))!;
    await expect(cap(h4.id, 21)).rejects.toMatchObject({ code: "Conflict", details: { reason: "capture_exceeds_hold" } });
    for (const bad of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1])
      await expect(cap(h4.id, bad), String(bad)).rejects.toMatchObject({ code: "ValidationFailed" });
    expect((await Promise.all([cap(h4.id, 10), cap(h4.id, 15)])).sort()).toEqual(["already_settled", "captured"]);
    const r = (await ledger(tenant)).find((row) => row.reservation_id === h4.id)!;
    expect(await h.wallet(tenant)).toEqual({ balance: 25 + Number(r.amount), reserved: 0 });

    const [j5] = await jobs(tenant, 1);
    const h5 = (await resv(tenant, "enrichment", j5!, 10))!;
    expect(await rel(h5.id)).toBe("released");
    expect(await h.service((tx) => heldReservationForJob(tx, tenant, "enrichment", j5!))).toBeNull();
    const h6 = (await resv(tenant, "enrichment", j5!, 5))!;
    expect(await cap(h6.id, 5)).toBe("captured");
    const h7 = (await resv(tenant, "enrichment", j5!, 5))!;
    await expect(cap(h7.id)).rejects.toMatchObject({ code: "23505", constraint: "wallet_reservations_one_capture" });
  });

  it("reports holds strictly older than 24h without settling, and paginates oldest-first", async () => {
    const other = await h.tenant();
    await h.credit(tenant, 100); await h.credit(other, 100);
    const [oldJ, newJ, capJ, relJ] = await jobs(tenant, 4);
    const [[otherJ], [delivery]] = [await jobs(other, 1), await h.deliveries(tenant, 1)];
    const t0 = h.clock.now();
    const old = (await resv(tenant, "enrichment", oldJ!, 5, t0))!;
    const msg = (await resv(tenant, "message_delivery", delivery!, 3, t0))!;
    const theirs = (await resv(other, "enrichment", otherJ!, 4, new Date(t0.getTime() - 1000)))!;
    const fresh = (await resv(tenant, "enrichment", newJ!, 6, new Date(t0.getTime() + 7_200_000)))!;
    const done = (await resv(tenant, "enrichment", capJ!, 2, t0))!;
    const gone = (await resv(tenant, "enrichment", relJ!, 2, t0))!;
    await h.service((tx) => captureReservation(tx, { tenantId: tenant, reservationId: done.id, ledgerId: randomUUID(), now: t0 }));
    await rel(gone.id, tenant, t0);
    const sweep = async (at: number) => (await h.service((tx) => findStaleHolds(tx, { now: new Date(at) })))
      .filter((s) => s.tenantId === tenant || s.tenantId === other);
    const wb = await h.wallet(tenant);
    expect(await sweep(t0.getTime() + DAY - 1000)).toEqual([]);
    expect((await sweep(t0.getTime() + DAY)).map((s) => s.reservationId)).toEqual([theirs.id]);
    const rep = await sweep(t0.getTime() + DAY + 1);
    expect(rep).toHaveLength(3);
    expect(rep).toEqual(expect.arrayContaining([
      { code: "stale_hold", tenantId: other, jobKind: "enrichment", jobId: otherJ, reservationId: theirs.id,
        amount: 4, heldSince: new Date(t0.getTime() - 1000) },
      { code: "stale_hold", tenantId: tenant, jobKind: "enrichment", jobId: oldJ, reservationId: old.id, amount: 5, heldSince: t0 },
      { code: "stale_hold", tenantId: tenant, jobKind: "message_delivery", jobId: delivery, reservationId: msg.id,
        amount: 3, heldSince: t0 },
    ]));
    expect(rep.map((s) => s.reservationId)).not.toContain(fresh.id);
    expect(await h.wallet(tenant)).toEqual(wb);

    const [ids, oldTs] = [await jobs(tenant, 3), h.clock.now().getTime() - 400 * DAY];
    for (const [id, off] of [[ids[0]!, 2000], [ids[1]!, 0], [ids[2]!, 1000]] as const)
      await resv(tenant, "enrichment", id, 1, new Date(oldTs + off));
    const p1 = await h.service((tx) => findStaleHolds(tx, { now: h.clock.now(), limit: 2 }));
    expect(p1.map((s) => s.jobId)).toEqual([ids[1], ids[2]]);
    expect((await h.service((tx) => findStaleHolds(tx, { now: h.clock.now(), limit: 1, after: p1[1]! }))).map((s) => s.jobId))
      .toEqual([ids[0]]);
  });
});

describe("runtime role and table checks (D-11 migration)", () => {
  it("isolates job_kind/job_id under runtime role and forbids all writes", async () => {
    const other = await h.tenant();
    await h.credit(tenant, 50); await h.credit(other, 50);
    const [[mine], [theirs]] = [await jobs(tenant, 1), await jobs(other, 1)];
    await resv(tenant, "enrichment", mine!, 5); await resv(other, "enrichment", theirs!, 6);
    const read = (tid: string, sql = "SELECT tenant_id, job_kind, job_id, delivery_id FROM wallet_reservations") =>
      h.database.db.tenant(tid, async (tx) => (await tx.query(sql)).rows);
    expect(await read(tenant)).toEqual([{ tenant_id: tenant, job_kind: "enrichment", job_id: mine, delivery_id: null }]);
    expect(await read(other)).toEqual([{ tenant_id: other, job_kind: "enrichment", job_id: theirs, delivery_id: null }]);
    expect(await read(tenant, `SELECT 1 FROM wallet_reservations WHERE job_id='${theirs}'`)).toEqual([]);
    const crossIns = "INSERT INTO wallet_reservations (tenant_id,id,job_kind,job_id,amount,created_at) "
      + `VALUES ('${other}',gen_random_uuid(),'enrichment',gen_random_uuid(),1,'2026-10-23T00:00Z')`;
    for (const sql of [
      "UPDATE wallet_reservations SET job_kind='image_job'", "UPDATE wallet_reservations SET job_id=gen_random_uuid()",
      crossIns, "DELETE FROM wallet_reservations",
    ]) await expect(h.database.db.tenant(tenant, (tx) => tx.query(sql)), sql).rejects.toMatchObject({ code: "42501" });
  });

  it("matches WALLET_JOB_KINDS and enforces job_delivery, kind, NOT NULL and FK checks", async () => {
    const [row] = await h.rows<{ def: string }>(
      "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname='wallet_reservations_job_kind'");
    expect([...row!.def.matchAll(/'([a-z_]+)'::text/g)].map((m) => m[1]!).sort()).toEqual([...WALLET_JOB_KINDS].sort());
    const ins = (k: string | null, j: string | null, d: string | null) => h.exec(
      "INSERT INTO wallet_reservations (tenant_id,id,job_kind,job_id,delivery_id,amount,created_at) VALUES ($1,$2,$3,$4,$5,1,$6)",
      [tenant, randomUUID(), k, j, d, h.clock.now()]);
    const [[did], id, missing] = [await h.deliveries(tenant, 1), randomUUID(), randomUUID()];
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
