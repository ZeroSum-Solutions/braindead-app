import { randomUUID } from "node:crypto";
import type { ScopedDatabase, Transaction } from "@zs/db";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createOrFindContact } from "../../src/index.js";
import { contactCommand, createHarness, type Harness } from "./helpers.js";

let h: Harness;
let mutant: Harness;
beforeAll(async () => {
  [h, mutant] = await Promise.all([createHarness(), createHarness()]);
  await mutant.database.pool.query("DROP INDEX public.crm_contacts_tenant_email");
});
afterAll(async () => { await Promise.all([h?.close(), mutant?.close()]); });

const stamped = (harness: Harness, stamp: string): ScopedDatabase => ({
  ...harness.database.db,
  tenant: (tid, work) => harness.database.db.tenant(tid, async (tx) => {
    await tx.query("SELECT pg_catalog.set_config('application_name',$1,true)", [stamp]);
    return work(tx);
  }),
});

async function handlerOutcome(
  observer: Transaction, holderPid: number, stamp: string, settled: () => boolean, timeoutMs = 10_000,
): Promise<"blocked" | "settled"> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (settled()) return "settled";
    const { rows } = await observer.query<{ wait_type: string | null; wait: string | null; by_holder: boolean }>(
      "SELECT wait_event_type AS wait_type,wait_event AS wait,$1::int=ANY(pg_blocking_pids(pid)) AS by_holder " +
      "FROM pg_stat_activity WHERE application_name=$2", [holderPid, stamp]);
    if (rows.length > 1) throw new Error(`Expected one handler backend, found ${rows.length}`);
    const row = rows[0];
    if (row?.by_holder && row.wait_type === "Lock") {
      if (row.wait === "transactionid" || row.wait === "tuple") return "blocked";
      throw new Error(`handler waits on the holder for a ${row.wait} lock, not a row lock`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`sync timeout: handler neither blocked on backend ${holderPid} nor settled in ${timeoutMs} ms`);
}

async function raceSameEmail(harness: Harness) {
  const tid = harness.fixture.a.tenantId;
  const email = `race-${randomUUID()}@example.test`;
  const stamp = `zs-race-${randomUUID()}`;
  let pending: Promise<Awaited<ReturnType<typeof createOrFindContact>>> | undefined;
  let settled = false;
  let outcome: "blocked" | "settled" | undefined;
  const observer = await harness.database.pool.connect();
  try {
    await harness.fixture.a.run(async (tx) => {
      const holderPid = (await tx.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
      await tx.query(
        "INSERT INTO crm_contacts (tenant_id,id,display_name,normalized_email,e164_phone,created_at,updated_at) " +
        "VALUES ($1,$2,NULL,$3,NULL,now(),now())", [tid, randomUUID(), email]);
      pending = createOrFindContact(contactCommand(tid, { email }), harness.ctx(tid, undefined, stamped(harness, stamp)));
      pending.then(() => { settled = true; }, () => { settled = true; });
      outcome = await handlerOutcome(observer, holderPid, stamp, () => settled);
    });
  } finally { observer.release(); }
  const result = await pending!;
  const contacts = await harness.fixture.service(async (tx) =>
    (await tx.query("SELECT id FROM crm_contacts WHERE tenant_id=$1 AND normalized_email=$2", [tid, email])).rowCount);
  return { outcome, created: result.result.created, contacts };
}

it("C-8: unique email index exists and concurrent create/find yields one contact", async () => {
  const index = await h.fixture.service(async (tx) =>
    (await tx.query("SELECT indexdef FROM pg_indexes WHERE schemaname='public' AND indexname='crm_contacts_tenant_email'")).rows);
  const def = "^CREATE UNIQUE INDEX crm_contacts_tenant_email ON public\\.crm_contacts USING btree " +
    "\\(tenant_id, normalized_email\\) WHERE \\(normalized_email IS NOT NULL\\)$";
  expect(index).toEqual([{ indexdef: expect.stringMatching(new RegExp(def)) }]);
  expect(await raceSameEmail(h)).toEqual({ outcome: "blocked", created: false, contacts: 1 });
});

it("mutation: without the unique email index the same race stores a duplicate contact", async () => {
  expect(await raceSameEmail(mutant)).toEqual({ outcome: "settled", created: true, contacts: 2 });
});

it.each([
  ["neither blocks on the holder nor settles fails with a sync timeout", "SELECT pg_sleep(0.5)", /^sync timeout: /],
  ["waits on the holder for a non-row lock fails at once", "SELECT pg_advisory_xact_lock(42)", /advisory lock, not a row lock/],
] as const)("sync: a stamped backend that %s", async (_name, probe, expected) => {
  const observer = await h.database.pool.connect();
  const prober = await h.database.runtimePool.connect();
  const stamp = `zs-race-${randomUUID()}`;
  let running: Promise<unknown> | undefined;
  try {
    await h.fixture.a.run(async (tx) => {
      const holderPid = (await tx.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
      await tx.query("SELECT pg_advisory_xact_lock(42)");
      await prober.query("BEGIN");
      await prober.query("SELECT pg_catalog.set_config('application_name',$1,true)", [stamp]);
      running = prober.query(probe);
      await expect(handlerOutcome(observer, holderPid, stamp, () => false, 300)).rejects.toThrow(expected);
    });
    await running;
    await prober.query("COMMIT");
  } catch (error) {
    await prober.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally { prober.release(); observer.release(); }
});
