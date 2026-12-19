import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Conflict, ValidationFailed, type ContactConsent } from "@zs/contracts";
import type { ScopedDatabase, Transaction } from "@zs/db";
import { createOrFindContact } from "../../src/index.js";
import { shouldWriteConsent } from "../../src/crm/contact.js";
import { inLosAngeles } from "../zoned.js";
import { contactCommand, createHarness, ctxWith, NOW, rejection, type Harness } from "./helpers.js";

let h: Harness;
beforeAll(async () => { h = await createHarness(); });
afterAll(async () => { await h?.close(); });

const granted = (recordedAt: string, source = "form") => ({ status: "granted" as const, source, recordedAt });
const denied = (recordedAt: string, source = "reply") => ({ status: "denied" as const, source, recordedAt });
const T1 = "2026-10-01T08:00:00.000Z";
const T2 = "2026-10-10T08:00:00.000Z";
const counts = (tenantId: string) =>
  Promise.all((["actions", "crm_contacts", "crm_contact_consent"] as const).map((t) => h.count(t, tenantId)));

describe("contact create/find on the runtime database", () => {
  it("C-2/C-5/C-6/C-12: creates normalized, fills absent fields, bumps updatedAt only on change", async () => {
    const a = h.fixture.a.tenantId;
    const cmd = contactCommand(a, { displayName: "Ana", email: "  Ana@Example.Test ", phone: "+14155550100" });
    expect((await createOrFindContact(cmd, h.ctx(a))).result).toEqual({
      created: true,
      contact: {
        id: cmd.payload.contactId, tenantId: a, displayName: "Ana", email: "ana@example.test",
        phone: "+14155550100", consent: { email: null, sms: null }, createdAt: NOW, updatedAt: NOW,
      },
    });
    const first = await createOrFindContact(contactCommand(a, { email: "fill@example.test" }), h.ctx(a, T1));
    const candidate = randomUUID();
    const found = await createOrFindContact(
      contactCommand(a, { contactId: candidate, email: "fill@example.test", phone: "+14155550101", displayName: "Fill" }), h.ctx(a, T2));
    expect([found.result.created, found.result.contact]).toEqual([false, expect.objectContaining({
      id: first.result.contact.id, phone: "+14155550101", displayName: "Fill", createdAt: T1, updatedAt: T2,
    })]);
    expect(await h.fixture.service(async (tx) =>
      (await tx.query("SELECT 1 FROM crm_contacts WHERE tenant_id=$1 AND id=$2", [a, candidate])).rowCount)).toBe(0);
    const actionsBefore = await h.count("actions", a);
    const again = await createOrFindContact(contactCommand(a, { phone: "+14155550101", displayName: "Other" }), h.ctx(a, NOW));
    expect(again.result.contact).toMatchObject({ displayName: "Fill", updatedAt: T2 });
    expect([await h.count("actions", a), await h.count("outbox", a)]).toEqual([actionsBefore + 1, actionsBefore + 1]);
  });

  it("C-5/C-6/C-7/C-18/C-19: rejects split_identity, identity_mismatch, and id_in_use with no writes", async () => {
    const a = h.fixture.a.tenantId;
    await createOrFindContact(contactCommand(a, { email: "split-a@example.test" }), h.ctx(a));
    await createOrFindContact(contactCommand(a, { phone: "+14155550102" }), h.ctx(a));
    const before = [await h.count("actions", a), await h.count("outbox", a), await h.count("crm_contact_consent", a)];
    const split = await rejection(createOrFindContact(contactCommand(a, {
      email: "split-a@example.test", phone: "+14155550102", consent: { email: granted(T1), sms: null },
    }), h.ctx(a)));
    expect(split).toBeInstanceOf(Conflict);
    expect(split).toMatchObject({ code: "Conflict", details: { reason: "split_identity" } });
    expect([await h.count("actions", a), await h.count("outbox", a), await h.count("crm_contact_consent", a)]).toEqual(before);

    await createOrFindContact(contactCommand(a, { email: "mm@example.test", phone: "+14155550103" }), h.ctx(a));
    expect(await rejection(createOrFindContact(contactCommand(a, { email: "mm@example.test", phone: "+14155550104" }), h.ctx(a))))
      .toMatchObject({ code: "Conflict", details: { reason: "identity_mismatch" } });

    const existing = (await createOrFindContact(contactCommand(a, { email: "owner@example.test" }), h.ctx(a))).result.contact;
    await createOrFindContact(contactCommand(a, { email: "matched@example.test" }), h.ctx(a));
    for (const email of ["new@example.test", "matched@example.test"]) {
      expect(await rejection(createOrFindContact(contactCommand(a, { contactId: existing.id, email }), h.ctx(a))))
        .toMatchObject({ code: "Conflict", details: { reason: "id_in_use" } });
    }
    expect((await createOrFindContact(contactCommand(a, { contactId: existing.id, email: "owner@example.test" }), h.ctx(a))).result)
      .toMatchObject({ created: false, contact: { id: existing.id } });
  });

  it("C-1/C-16/C-19: isolates identities/IDs across tenants and replays without extra actions", async () => {
    const { a, b } = h.fixture;
    const cmd = contactCommand(a.tenantId, { email: "shared@example.test" });
    const inA = await createOrFindContact(cmd, h.ctx(a.tenantId));
    const n = await h.count("actions", a.tenantId);
    expect(await createOrFindContact(cmd, h.ctx(a.tenantId))).toEqual(inA);
    expect(await h.count("actions", a.tenantId)).toBe(n);
    const inB = await createOrFindContact(
      contactCommand(b.tenantId, { contactId: inA.result.contact.id, email: "shared@example.test" }), h.ctx(b.tenantId));
    expect(inB.result).toMatchObject({ created: true, contact: { id: inA.result.contact.id, tenantId: b.tenantId } });
  });

  it("C-2/C-3/C-4/C-11/C-17: rejects future evidence and invalid identities before dispatch", async () => {
    const a = h.fixture.a.tenantId;
    await createOrFindContact(contactCommand(a, { email: "fut-a@example.test" }), h.ctx(a));
    await createOrFindContact(contactCommand(a, { phone: "+14155550105" }), h.ctx(a));
    expect(await rejection(createOrFindContact(contactCommand(a, {
      email: "fut-a@example.test", phone: "+14155550105", mode: "import",
      consent: { email: null, sms: granted("2026-10-19T08:00:00.001Z") },
    }), h.ctx(a)))).toBeInstanceOf(ValidationFailed);
    for (const payload of [{ email: "   " }, { email: "ánа@example.test" }, { phone: " +14155550123" }, { phone: "+1 415 555" }]) {
      let called = false;
      const raw = { ...contactCommand(a, { email: "ok@example.test" }) };
      expect(await rejection(createOrFindContact({ ...raw, payload: { ...raw.payload, ...payload } } as never,
        { dispatch: async () => { called = true; throw new Error(); } }))).toBeInstanceOf(ValidationFailed);
      expect(called).toBe(false);
    }
  });

  it("C-9/C-10/C-11: handles import preservation, interactive precedence, year-0000/0001 and LA timezone", async () => {
    const a = h.fixture.a.tenantId;
    const created = await createOrFindContact(contactCommand(a, {
      email: "imp@example.test", consent: { email: granted(T1, "opt-in"), sms: null },
    }), h.ctx(a, T1));
    const imported = await createOrFindContact(contactCommand(a, {
      email: "imp@example.test", mode: "import", consent: { email: denied(T2, "import-file"), sms: denied(T2, "import-file") },
    }), h.ctx(a, NOW));
    expect(imported.result.contact).toMatchObject({
      id: created.result.contact.id, updatedAt: NOW, consent: { email: granted(T1, "opt-in"), sms: denied(T2, "import-file") },
    });

    const before = await counts(a);
    for (const ts of ["0000-01-01T00:00:00.000Z", "0000-02-29T12:34:56.789Z"]) {
      const base = contactCommand(a, { email: "year-zero@example.test" });
      expect(await rejection(createOrFindContact(
        { ...base, payload: { ...base.payload, consent: { email: granted(ts, "owner"), sms: null } } }, h.ctx(a))))
        .toBeInstanceOf(ValidationFailed);
    }
    for (const clk of ["0000-06-01T00:00:00.000Z", "+010000-01-01T00:00:00.000Z"]) {
      expect(await rejection(createOrFindContact(contactCommand(a, { email: `clk-${clk.slice(0, 2)}@example.test` }), h.ctx(a, clk))))
        .toBeInstanceOf(ValidationFailed);
    }
    expect(await counts(a)).toEqual(before);

    await inLosAngeles(h.database, async (db) => {
      for (const recordedAt of ["0001-01-01T00:00:00.000Z", "2024-02-29T12:34:56.789Z"]) {
        const email = `edge-${recordedAt.slice(0, 4)}@example.test`;
        expect((await createOrFindContact(contactCommand(a, { email, consent: { email: granted(recordedAt, "owner"), sms: null } }),
          h.ctx(a, NOW, db))).result.contact.consent).toEqual({ email: granted(recordedAt, "owner"), sms: null });
        expect((await createOrFindContact(contactCommand(a, { email, consent: { email: denied(recordedAt), sms: null } }),
          h.ctx(a, NOW, db))).result.contact.consent.email).toEqual(denied(recordedAt));
      }
      const clk = "0001-01-01T00:00:00.000Z";
      const stored = (id: string) => h.fixture.service(async (tx) => (await tx.query(
        "SELECT to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\" BC') AS created," +
        "to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\" BC') AS updated " +
        "FROM crm_contacts WHERE tenant_id=$1 AND id=$2", [a, id])).rows[0]);
      const c1 = (await createOrFindContact(contactCommand(a, { email: "clock-0001@example.test" }), h.ctx(a, clk, db))).result.contact;
      expect([c1.createdAt, c1.updatedAt, await stored(c1.id)]).toEqual([clk, clk, { created: `${clk} AD`, updated: `${clk} AD` }]);
      const c2 = (await createOrFindContact(
        contactCommand(a, { email: "clock-0001@example.test", phone: "+12025550188" }), h.ctx(a, clk, db))).result.contact;
      expect([c2.id, c2.updatedAt, await stored(c1.id)]).toEqual([c1.id, clk, { created: `${clk} AD`, updated: `${clk} AD` }]);
    });

    const run = (consent: ContactConsent) => createOrFindContact(contactCommand(a, { email: "ia@example.test", consent }), h.ctx(a));
    await run({ email: denied(T1), sms: null });
    for (const [input, expected] of [
      [granted(T1), denied(T1)], [granted("2026-09-01T00:00:00.000Z"), denied(T1)],
      [denied(T1, "other"), denied(T1)], [granted(T2, "later"), granted(T2, "later")],
      [null, granted(T2, "later")], [denied(T2), denied(T2)],
    ] as const) expect((await run({ email: input, sms: null })).result.contact.consent.email).toEqual(expected);
  });

  const us = (iso: string) => (BigInt(new Date(iso).getTime()) * 1000n).toString();
  type ConsentArgs = Parameters<typeof shouldWriteConsent>;
  it.each<[ConsentArgs[0], ConsentArgs[1], ConsentArgs[2], boolean]>([
    ["import", { status: "granted", recorded_us: us(T1) }, denied(T2), false],
    ["import", undefined, denied(T2), true],
    ["interactive", { status: "denied", recorded_us: us(T1) }, granted(T1), false],
    ["interactive", { status: "granted", recorded_us: us(T1) }, denied(T1), true],
    ["interactive", { status: "granted", recorded_us: us(T1) }, granted(T1, "x"), false],
    ["interactive", { status: "denied", recorded_us: us(T1) }, null, false],
  ])("C-11: shouldWriteConsent(%s, %j, %j) -> %s", (mode, prev, next, expected) => {
    expect(shouldWriteConsent(mode, prev, next)).toBe(expected);
  });

  it("C-8: concurrent creates yield one created; opposite-order split locks never deadlock", async () => {
    const a = h.fixture.a.tenantId;
    const res = await Promise.all([0, 1, 2].map(() =>
      createOrFindContact(contactCommand(a, { email: "race@example.test", phone: "+14155550106" }), h.ctx(a))));
    expect([res.filter((r) => r.result.created).length, new Set(res.map((r) => r.result.contact.id)).size]).toEqual([1, 1]);

    const tag = randomUUID().slice(0, 8);
    const [eP, pP, eQ, pQ] = [`p-${tag}@example.test`, "+14155550201", `q-${tag}@example.test`, "+14155550202"];
    await createOrFindContact(contactCommand(a, { email: eP, phone: pP }), h.ctx(a));
    await createOrFindContact(contactCommand(a, { email: eQ, phone: pQ }), h.ctx(a));
    const cmds = [contactCommand(a, { email: eP, phone: pQ }), contactCommand(a, { email: eQ, phone: pP })];
    const peers = [{ pid: undefined as number | undefined, arrived: false }, { pid: undefined as number | undefined, arrived: false }];
    const waitPeer = async (peer: (typeof peers)[number]) => {
      for (;;) {
        if (peer.arrived) return;
        if (peer.pid !== undefined && (await h.database.pool.query(
          "SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND wait_event_type='Lock'", [peer.pid])).rowCount) return;
        await new Promise((resolve) => setImmediate(resolve));
      }
    };
    const dbFor = (me: number): ScopedDatabase => ({
      ...h.database.db,
      tenant: (tid, work) => h.database.db.tenant(tid, (tx) => {
        const run = tx.query.bind(tx) as (...args: unknown[]) => Promise<unknown>;
        let held = false;
        const query = async (...args: unknown[]) => {
          const text = String(typeof args[0] === "string" ? args[0] : (args[0] as { text?: string })?.text);
          if (held || !/crm_contacts/.test(text) || !/FOR UPDATE/.test(text)) return run(...args);
          held = true;
          peers[me]!.pid = ((await run("SELECT pg_backend_pid() AS pid")) as { rows: { pid: number }[] }).rows[0]!.pid;
          const out = await run(...args);
          peers[me]!.arrived = true;
          await waitPeer(peers[1 - me]!);
          return out;
        };
        return work({ query } as unknown as Transaction);
      }),
    });
    const settled = await Promise.allSettled([0, 1].map((i) => createOrFindContact(cmds[i]!, ctxWith(dbFor(i), a))));
    for (const s of settled) {
      expect(s).toMatchObject({ status: "rejected", reason: { code: "Conflict", details: { reason: "split_identity" } } });
    }
  });

  it("C-8: competing insert after lookup rolls back to savepoint and returns winner", async () => {
    const a = h.fixture.a.tenantId;
    const email = `savepoint-${randomUUID()}@example.test`;
    const winnerId = randomUUID();
    let raced = 0;
    const db: ScopedDatabase = {
      ...h.database.db,
      tenant: (tid, work) => h.database.db.tenant(tid, (tx) => {
        const run = tx.query.bind(tx) as (...args: unknown[]) => Promise<unknown>;
        const query = async (...args: unknown[]) => {
          if (typeof args[0] === "string" && /^\s*INSERT INTO crm_contacts/.test(args[0]) && raced++ === 0) {
            await h.fixture.service((s) => s.query(
              "INSERT INTO crm_contacts (tenant_id,id,display_name,normalized_email,e164_phone,created_at,updated_at) " +
              "VALUES ($1,$2,'Winner',$3,NULL,$4,$4)", [a, winnerId, email, NOW]));
          }
          return run(...args);
        };
        return work({ query } as unknown as Transaction);
      }),
    };
    const [ab, ob] = [await h.count("actions", a), await h.count("outbox", a)];
    const out = await createOrFindContact(contactCommand(a, { email, displayName: "Loser" }), ctxWith(db, a));
    expect([raced, out.result.created]).toEqual([1, false]);
    expect(out.result.contact).toMatchObject({ id: winnerId, email, displayName: "Winner" });
    expect([await h.count("actions", a), await h.count("outbox", a)]).toEqual([ab + 1, ob + 1]);
    expect(await h.fixture.service(async (tx) =>
      (await tx.query("SELECT 1 FROM crm_contacts WHERE tenant_id=$1 AND normalized_email=$2", [a, email])).rowCount)).toBe(1);
  });

  it.each([
    ["normalized_email", (n: string) => ({ email: `${n}@example.test`, phone: null })],
    ["e164_phone", (n: string) => ({ email: null, phone: `+1415555${n.slice(0, 4)}` })],
  ])("C-3: unique index on %s rejects duplicates within a tenant only", async (_col, id) => {
    const { a, b } = h.fixture;
    const v = id(String(Math.floor(1000 + Math.random() * 9000)));
    const ins = (tid: string) => h.fixture.service((tx) => tx.query(
      "INSERT INTO crm_contacts (tenant_id,id,display_name,normalized_email,e164_phone,created_at,updated_at) " +
      "VALUES ($1,$2,NULL,$3,$4,$5,$5)", [tid, randomUUID(), v.email, v.phone, NOW]));
    await ins(a.tenantId);
    await expect(ins(a.tenantId)).rejects.toMatchObject({ code: "23505" });
    await expect(ins(b.tenantId)).resolves.toBeDefined();
  });

  it("C-21/C-24: runtime role RLS isolation and schema guard on every CRM table", async () => {
    const { a, b } = h.fixture;
    const ins = (tid: string) => a.run((tx) => tx.query(
      "INSERT INTO crm_contacts (tenant_id,id,display_name,normalized_email,e164_phone,created_at,updated_at) " +
      "VALUES ($1,$2,NULL,$3,NULL,$4,$4)", [tid, randomUUID(), `rls-${randomUUID()}@example.test`, NOW]));
    await expect(ins(a.tenantId)).resolves.toBeDefined();
    await expect(ins(b.tenantId)).rejects.toMatchObject({ code: "42501" });
    expect(await b.run(async (tx) => (await tx.query("SELECT 1 FROM crm_contacts WHERE tenant_id=$1", [a.tenantId])).rowCount)).toBe(0);
    const rows = (await h.fixture.service((tx) => tx.query(
      "SELECT c.relname AS name,c.relrowsecurity AS rls,c.relforcerowsecurity AS forced," +
      "(SELECT count(*)::int FROM pg_policy p WHERE p.polrelid=c.oid AND p.polqual IS NOT NULL " +
      "AND p.polwithcheck IS NOT NULL) AS policies " +
      "FROM pg_class c JOIN pg_attribute a ON a.attrelid=c.oid AND a.attname='tenant_id' AND a.attnotnull " +
      "WHERE c.relnamespace='public'::regnamespace AND c.relname LIKE 'crm\\_%' ORDER BY 1"))).rows;
    expect(rows).toEqual(["crm_contact_consent", "crm_contact_profile", "crm_contacts", "crm_deals", "crm_pipelines", "crm_stages"]
      .map((name) => ({ name, rls: true, forced: true, policies: 1 })));
  });
});
