import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Conflict, ValidationFailed, type ContactConsent, type CreateOrFindContactInput } from "@zs/contracts";
import type { ScopedDatabase } from "@zs/db";
import { bookingHandlers, createDispatcher, createOrFindContact, crmHandlers, type DispatchContext } from "../../src/index.js";
import { shouldWriteConsent } from "../../src/crm/contact.js";
import { inLosAngeles } from "../zoned.js";
import { contactCommand, createHarness, ctxWith, expectFail, interceptTenant, NOW, rejection, type Harness } from "./helpers.js";

let h: Harness, a: string, b: string;
beforeAll(async () => { h = await createHarness(); [a, b] = [h.fixture.a.tenantId, h.fixture.b.tenantId]; });
afterAll(async () => { await h?.close(); });

const granted = (recordedAt: string, source = "form") => ({ status: "granted" as const, source, recordedAt });
const denied = (recordedAt: string, source = "reply") => ({ status: "denied" as const, source, recordedAt });
const T1 = "2026-10-01T08:00:00.000Z", T2 = "2026-10-10T08:00:00.000Z";
const counts = (tid: string) => Promise.all((["actions", "crm_contacts", "crm_contact_consent"] as const).map((t) => h.count(t, tid)));
const cf = (p: Partial<CreateOrFindContactInput> & { contactId?: string }, now = NOW, db?: ScopedDatabase, tid = a) =>
  createOrFindContact(contactCommand(tid, p), h.ctx(tid, now, db));

describe("contact create/find on the runtime database", () => {
  it("C-1/C-2/C-5..C-7/C-12/C-16/C-18/C-19: creates, fills, rejects conflicts, isolates tenants, replays", async () => {
    const cmd = contactCommand(a, { displayName: "Ana", email: "  Ana@Example.Test ", phone: "+14155550100" });
    expect((await createOrFindContact(cmd, h.ctx(a))).result).toEqual({
      created: true, contact: {
        id: cmd.payload.contactId, tenantId: a, displayName: "Ana", email: "ana@example.test",
        phone: "+14155550100", consent: { email: null, sms: null }, createdAt: NOW, updatedAt: NOW,
      },
    });
    const first = await cf({ email: "fill@example.test" }, T1), candidate = randomUUID();
    const found = await cf({ contactId: candidate, email: "fill@example.test", phone: "+14155550101", displayName: "Fill" }, T2);
    expect([found.result.created, found.result.contact,
      (await h.q("SELECT 1 FROM crm_contacts WHERE tenant_id=$1 AND id=$2", [a, candidate])).length])
      .toEqual([false, expect.objectContaining({
        id: first.result.contact.id, phone: "+14155550101", displayName: "Fill", createdAt: T1, updatedAt: T2,
      }), 0]);
    const actionsBefore = await h.count("actions", a);
    expect((await cf({ phone: "+14155550101", displayName: "Other" })).result.contact)
      .toMatchObject({ displayName: "Fill", updatedAt: T2 });
    expect([await h.count("actions", a), await h.count("outbox", a)]).toEqual([actionsBefore + 1, actionsBefore + 1]);

    await cf({ email: "split-a@example.test" });
    await cf({ phone: "+14155550102" });
    const before = [await h.count("actions", a), await h.count("outbox", a), await h.count("crm_contact_consent", a)];
    const split = await rejection(cf({
      email: "split-a@example.test", phone: "+14155550102", consent: { email: granted(T1), sms: null },
    }));
    expect(split).toBeInstanceOf(Conflict);
    expect(split).toMatchObject({ code: "Conflict", details: { reason: "split_identity" } });
    expect([await h.count("actions", a), await h.count("outbox", a), await h.count("crm_contact_consent", a)]).toEqual(before);

    await cf({ email: "mm@example.test", phone: "+14155550103" });
    await expectFail(cf({ email: "mm@example.test", phone: "+14155550104" }), "Conflict", "identity_mismatch");
    const existing = (await cf({ email: "owner@example.test" })).result.contact;
    await cf({ email: "matched@example.test" });
    for (const email of ["new@example.test", "matched@example.test"])
      await expectFail(cf({ contactId: existing.id, email }), "Conflict", "id_in_use");
    expect((await cf({ contactId: existing.id, email: "owner@example.test" })).result)
      .toMatchObject({ created: false, contact: { id: existing.id } });

    const repCmd = contactCommand(a, { email: "shared@example.test" }), inA = await createOrFindContact(repCmd, h.ctx(a));
    const n = await h.count("actions", a);
    expect([await createOrFindContact(repCmd, h.ctx(a)), await h.count("actions", a)]).toEqual([inA, n]);
    expect((await cf({ contactId: inA.result.contact.id, email: "shared@example.test" }, NOW, undefined, b)).result)
      .toMatchObject({ created: true, contact: { id: inA.result.contact.id, tenantId: b } });
  });

  it("C-2..C-4/C-9..C-11/C-17: rejects bad identities/future/year-0, preserves import, handles LA tz & precedence", async () => {
    await cf({ email: "fut-a@example.test" });
    await cf({ phone: "+14155550105" });
    expect(await rejection(cf({
      email: "fut-a@example.test", phone: "+14155550105", mode: "import",
      consent: { email: null, sms: granted("2026-10-19T08:00:00.001Z") },
    }))).toBeInstanceOf(ValidationFailed);
    for (const payload of [{ email: "   " }, { email: "ánа@example.test" }, { phone: " +14155550123" }, { phone: "+1 415 555" }]) {
      let called = false;
      const raw = contactCommand(a, { email: "ok@example.test" });
      expect(await rejection(createOrFindContact({ ...raw, payload: { ...raw.payload, ...payload } } as never,
        { dispatch: async () => { called = true; throw new Error(); } }))).toBeInstanceOf(ValidationFailed);
      expect(called).toBe(false);
    }

    const created = await cf({ email: "imp@example.test", consent: { email: granted(T1, "opt-in"), sms: null } }, T1);
    const imported = await cf({
      email: "imp@example.test", mode: "import", consent: { email: denied(T2, "import-file"), sms: denied(T2, "import-file") },
    });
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
    for (const clk of ["0000-06-01T00:00:00.000Z", "+010000-01-01T00:00:00.000Z"])
      expect(await rejection(cf({ email: `clk-${clk.slice(0, 2)}@example.test` }, clk))).toBeInstanceOf(ValidationFailed);
    expect(await counts(a)).toEqual(before);

    await inLosAngeles(h.database, async (db) => {
      for (const rec of ["0001-01-01T00:00:00.000Z", "2024-02-29T12:34:56.789Z"]) {
        const email = `edge-${rec.slice(0, 4)}@example.test`;
        expect((await cf({ email, consent: { email: granted(rec, "owner"), sms: null } }, NOW, db)).result.contact.consent)
          .toEqual({ email: granted(rec, "owner"), sms: null });
        expect((await cf({ email, consent: { email: denied(rec), sms: null } }, NOW, db)).result.contact.consent.email)
          .toEqual(denied(rec));
      }
      const clk = "0001-01-01T00:00:00.000Z";
      const stored = async (id: string) => (await h.q(
        "SELECT to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\" BC') AS created," +
        "to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\" BC') AS updated " +
        "FROM crm_contacts WHERE tenant_id=$1 AND id=$2", [a, id]))[0];
      const c1 = (await cf({ email: "clock-0001@example.test" }, clk, db)).result.contact;
      expect([c1.createdAt, c1.updatedAt, await stored(c1.id)]).toEqual([clk, clk, { created: `${clk} AD`, updated: `${clk} AD` }]);
      const c2 = (await cf({ email: "clock-0001@example.test", phone: "+12025550188" }, clk, db)).result.contact;
      expect([c2.id, c2.updatedAt, await stored(c1.id)]).toEqual([c1.id, clk, { created: `${clk} AD`, updated: `${clk} AD` }]);
    });

    const run = (consent: ContactConsent) => cf({ email: "ia@example.test", consent });
    await run({ email: denied(T1), sms: null });
    for (const [input, expected] of [
      [granted(T1), denied(T1)], [granted("2026-09-01T00:00:00.000Z"), denied(T1)], [denied(T1, "other"), denied(T1)],
      [granted(T2, "later"), granted(T2, "later")], [null, granted(T2, "later")], [denied(T2), denied(T2)],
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
  ])("C-11: shouldWriteConsent(%s, %j, %j) -> %s", (m, p, n, exp) => { expect(shouldWriteConsent(m, p, n)).toBe(exp); });

  it("C-8: concurrent creates, opposite-order split locks (no deadlock), and savepoint rollback on race", async () => {
    const res = await Promise.all([0, 1, 2].map(() => cf({ email: "race@example.test", phone: "+14155550106" })));
    expect([res.filter((r) => r.result.created).length, new Set(res.map((r) => r.result.contact.id)).size]).toEqual([1, 1]);

    const tag = randomUUID().slice(0, 8);
    const [eP, pP, eQ, pQ] = [`p-${tag}@example.test`, "+14155550201", `q-${tag}@example.test`, "+14155550202"];
    await cf({ email: eP, phone: pP });
    await cf({ email: eQ, phone: pQ });
    const cmds = [contactCommand(a, { email: eP, phone: pQ }), contactCommand(a, { email: eQ, phone: pP })];
    const peers = [{ pid: undefined as number | undefined, arrived: false }, { pid: undefined as number | undefined, arrived: false }];
    const dbFor = (me: number) => interceptTenant(h.database.db, (run) => {
      let held = false;
      return async (...args) => {
        const text = String(typeof args[0] === "string" ? args[0] : (args[0] as { text?: string })?.text);
        if (held || !/crm_contacts/.test(text) || !/FOR UPDATE/.test(text)) return run(...args);
        held = true;
        peers[me]!.pid = ((await run("SELECT pg_backend_pid() AS pid")) as { rows: { pid: number }[] }).rows[0]!.pid;
        const out = await run(...args);
        peers[me]!.arrived = true;
        const peer = peers[1 - me]!;
        while (!peer.arrived && !(peer.pid !== undefined && (await h.database.pool.query(
          "SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND wait_event_type='Lock'", [peer.pid])).rowCount))
          await new Promise((r) => setImmediate(r));
        return out;
      };
    });
    for (const s of await Promise.allSettled([0, 1].map((i) => createOrFindContact(cmds[i]!, ctxWith(dbFor(i), a)))))
      expect(s).toMatchObject({ status: "rejected", reason: { code: "Conflict", details: { reason: "split_identity" } } });

    const email = `savepoint-${randomUUID()}@example.test`, winnerId = randomUUID();
    let raced = 0;
    const spDb = interceptTenant(h.database.db, (run) => async (...args) => {
      if (typeof args[0] === "string" && /^\s*INSERT INTO crm_contacts/.test(args[0]) && raced++ === 0)
        await h.q("INSERT INTO crm_contacts (tenant_id,id,display_name,normalized_email,e164_phone,created_at,updated_at) " +
          "VALUES ($1,$2,'Winner',$3,NULL,$4,$4)", [a, winnerId, email, NOW]);
      return run(...args);
    });
    const [ab, ob] = [await h.count("actions", a), await h.count("outbox", a)];
    const out = await createOrFindContact(contactCommand(a, { email, displayName: "Loser" }), ctxWith(spDb, a));
    expect([raced, out.result.created, out.result.contact, await h.count("actions", a), await h.count("outbox", a),
      (await h.q("SELECT 1 FROM crm_contacts WHERE tenant_id=$1 AND normalized_email=$2", [a, email])).length])
      .toEqual([1, false, expect.objectContaining({ id: winnerId, email, displayName: "Winner" }), ab + 1, ob + 1, 1]);
  });

  it("C-3/C-21/C-23/C-24: unique indexes, registered handler, runtime RLS, and schema guard", async () => {
    for (const v of [
      { email: `u-${randomUUID()}@example.test`, phone: null },
      { email: null, phone: `+1415555${Math.floor(1000 + Math.random() * 9000)}` },
    ]) {
      const ins = (tid: string) => h.q(
        "INSERT INTO crm_contacts (tenant_id,id,display_name,normalized_email,e164_phone,created_at,updated_at) " +
        "VALUES ($1,$2,NULL,$3,$4,$5,$5)", [tid, randomUUID(), v.email, v.phone, NOW]);
      await ins(a);
      await expect(ins(a)).rejects.toMatchObject({ code: "23505" });
      await expect(ins(b)).resolves.toBeDefined();
    }
    const regId = randomUUID(), regActor = randomUUID();
    const regCmd = contactCommand(a, { contactId: regId, displayName: "Example Person", email: "person@example.test" });
    const regDispatch = createDispatcher({ ...bookingHandlers, ...crmHandlers });
    const regCtx: DispatchContext = {
      tenantId: a, actor: { tenantId: a, id: regActor }, db: h.database.db, clock: { now: () => new Date(NOW) },
      config: {}, generateId: randomUUID,
      resolveApproval: async () => ({
        tenantId: a, actorId: regActor, actionType: regCmd.actionType, target: regCmd.target,
        payload: regCmd.payload, approvalReference: regCmd.approvalReference,
      }),
    };
    const regOut = await createOrFindContact(regCmd, {
      dispatch: async (p) => { await h.seedPipeline(a); return regDispatch(regCtx, p); },
    });
    expect(regOut.result).toMatchObject({ created: true, contact: { id: regId, tenantId: a, email: "person@example.test" } });
    expect(await h.q("SELECT id,normalized_email FROM crm_contacts WHERE tenant_id=$1 AND id=$2", [a, regId]))
      .toEqual([{ id: regId, normalized_email: "person@example.test" }]);

    const insRls = (tid: string) => h.fixture.a.run((tx) => tx.query(
      "INSERT INTO crm_contacts (tenant_id,id,display_name,normalized_email,e164_phone,created_at,updated_at) " +
      "VALUES ($1,$2,NULL,$3,NULL,$4,$4)", [tid, randomUUID(), `rls-${randomUUID()}@example.test`, NOW]));
    await expect(insRls(a)).resolves.toBeDefined();
    await expect(insRls(b)).rejects.toMatchObject({ code: "42501" });
    expect(await h.fixture.b.run(async (tx) => (await tx.query("SELECT 1 FROM crm_contacts WHERE tenant_id=$1", [a])).rowCount)).toBe(0);
    const rows = await h.q(
      "SELECT c.relname AS name,c.relrowsecurity AS rls,c.relforcerowsecurity AS forced," +
      "(SELECT count(*)::int FROM pg_policy p WHERE p.polrelid=c.oid AND p.polqual IS NOT NULL " +
      "AND p.polwithcheck IS NOT NULL) AS policies " +
      "FROM pg_class c JOIN pg_attribute a ON a.attrelid=c.oid AND a.attname='tenant_id' AND a.attnotnull " +
      "WHERE c.relnamespace='public'::regnamespace AND c.relname LIKE 'crm\\_%' ORDER BY 1");
    expect(rows).toEqual(["crm_contact_consent", "crm_contact_profile", "crm_contacts", "crm_deals", "crm_pipelines", "crm_stages"]
      .map((name) => ({ name, rls: true, forced: true, policies: 1 })));
  });
});
