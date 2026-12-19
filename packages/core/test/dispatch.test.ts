// Shared dispatcher transactional path tests under the runtime role.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  ActionError, BindingMismatch, Conflict, IdempotencyConflict, NotImplemented, TenantDenied,
  ValidationFailed, type ActionBinding, type ActionCommand,
} from "@zs/contracts";
import { createScopedDatabase } from "@zs/db";
import { createTestDatabase, createTwoTenantFixture, type TestDatabase, type TwoTenantFixture } from "@zs/db/testing";
import { createDispatcher, type ActionHandler, type DispatchContext } from "../src/index.js";

const instant = new Date("2026-10-17T12:00:00Z");
const pass: ActionHandler<{ outboxEventType: string }>["resolveTarget"] = async (_tx, t) => t;
const touch: ActionHandler<{ outboxEventType: string }> = {
  resolveTarget: async (tx, t) => {
    const r = (await tx.query<{ tenant_id: string; id: string }>("SELECT tenant_id,id FROM test_state WHERE id=$1", [t.id])).rows[0];
    return r ? { tenantId: r.tenant_id, id: r.id, type: "test_state" } : null;
  },
  handle: async ({ tx, command: c, config, now }) => {
    const sql = "UPDATE test_state SET touches=touches+1 WHERE id=$1 RETURNING touches";
    const r = (await tx.query<{ touches: number }>(sql, [c.target.id])).rows[0]!;
    if (fail) throw new Error("after state write");
    return {
      result: { touches: r.touches, at: now.toISOString(), eventType: config.outboxEventType },
      event: { type: config.outboxEventType, payload: { touches: r.touches } },
    };
  },
};
const disp = createDispatcher<{ outboxEventType: string }>({ "noop.touch": touch, "noop.retouch": touch });
const one = (h: ActionHandler<any>, name = "noop.touch") => createDispatcher({ [name]: h });

let db: TestDatabase, fx: TwoTenantFixture, ctx: DispatchContext<{ outboxEventType: string }>;
let cmd: ActionCommand, appr: ActionBinding, fail = false;
const mkRow = async (t = fx.a.tenantId) => {
  const id = randomUUID();
  await fx.service((tx) => tx.query("INSERT INTO test_state (tenant_id,id) VALUES ($1,$2)", [t, id]));
  return id;
};
const counts = () => fx.a.run(async (tx) => ({
  state: (await tx.query("SELECT touches FROM test_state WHERE id=$1", [cmd.target.id])).rows[0]?.touches,
  actions: (await tx.query("SELECT * FROM actions WHERE idempotency_key=$1", [cmd.idempotencyKey])).rows,
  outbox: (await tx.query("SELECT o.* FROM outbox o JOIN actions a ON a.tenant_id=o.tenant_id"
    + " AND a.id=o.action_id WHERE a.idempotency_key=$1", [cmd.idempotencyKey])).rows,
}));
const clean = async () => expect(await counts()).toMatchObject({ state: 0, actions: [], outbox: [] });
const rls = (tbl: string, grants: string, to = "authenticated") =>
  `ALTER TABLE ${tbl} ENABLE ROW LEVEL SECURITY;ALTER TABLE ${tbl} FORCE ROW LEVEL SECURITY;`
  + `CREATE POLICY tenant_scope ON ${tbl} TO authenticated`
  + ` USING(tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid)`
  + ` WITH CHECK(tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid);`
  + `GRANT ${grants} ON ${tbl} TO ${to};`;

beforeAll(async () => {
  db = await createTestDatabase(); fx = await createTwoTenantFixture(db);
  await db.pool.query(
    "CREATE TABLE test_state(tenant_id uuid NOT NULL REFERENCES tenants(tenant_id),id uuid NOT NULL,"
    + "touches int NOT NULL DEFAULT 0,PRIMARY KEY(tenant_id,id));"
    + rls("test_state", "SELECT,INSERT,UPDATE") + "GRANT ALL ON test_state TO service_role;"
    + "CREATE EXTENSION IF NOT EXISTS btree_gist;"
    + "CREATE TABLE test_constraints(tenant_id uuid NOT NULL,scope_id uuid NOT NULL,slot int4range NOT NULL,"
    + "CONSTRAINT test_overlap EXCLUDE USING gist(tenant_id WITH =,scope_id WITH =,slot WITH &&));"
    + rls("test_constraints", "SELECT,INSERT", "authenticated,service_role"));
});
afterAll(() => db?.close());
beforeEach(async () => {
  fail = false; const id = await mkRow();
  cmd = { actionType: "noop.touch", target: { tenantId: fx.a.tenantId, id, type: "test_state" }, payload: { value: 1 },
    approvalReference: { tenantId: fx.a.tenantId, id: randomUUID() }, idempotencyKey: randomUUID() };
  ctx = { tenantId: fx.a.tenantId, actor: { id: randomUUID(), tenantId: fx.a.tenantId }, db: db.db,
    clock: { now: () => instant }, generateId: randomUUID, config: { outboxEventType: "test.action.completed" },
    resolveApproval: async () => appr };
  appr = { tenantId: ctx.tenantId, actorId: ctx.actor.id, actionType: cmd.actionType,
    target: cmd.target, payload: cmd.payload, approvalReference: cmd.approvalReference };
});

describe("shared transactional action path", () => {
  it("consumes approvals once concurrently, scopes uniqueness, binds fields and replays", async () => {
    const out = await Promise.allSettled([disp(ctx, cmd), disp(ctx, { ...cmd, idempotencyKey: randomUUID() })]);
    expect(out.filter((o) => o.status === "fulfilled")).toHaveLength(1);
    const rej = out.find((o) => o.status === "rejected");
    expect(rej?.status === "rejected" && rej.reason).toBeInstanceOf(Conflict);
    if (rej?.status === "rejected") {
      expect(rej.reason.details).toMatchObject({ constraint: "actions_tenant_approval", postgresCode: "23505" });
    }
    await expect(disp(ctx, { ...cmd, idempotencyKey: randomUUID() }))
      .rejects.toMatchObject({ code: "Conflict", details: { constraint: "actions_tenant_approval" } });
    expect((await counts()).state).toBe(1);

    const bId = await mkRow(fx.b.tenantId);
    const bCmd: ActionCommand = { ...cmd, target: { ...cmd.target, tenantId: fx.b.tenantId, id: bId },
      approvalReference: { tenantId: fx.b.tenantId, id: cmd.approvalReference!.id } };
    const bBind: ActionBinding = { ...appr, tenantId: fx.b.tenantId, target: bCmd.target, approvalReference: bCmd.approvalReference };
    await expect(disp({ ...ctx, tenantId: fx.b.tenantId, actor: { ...ctx.actor, tenantId: fx.b.tenantId },
      resolveApproval: async () => bBind }, bCmd)).resolves.toMatchObject({ result: { touches: 1 } });

    const c0 = { ...cmd, target: { ...cmd.target, id: await mkRow() }, idempotencyKey: randomUUID(),
      approvalReference: { tenantId: ctx.tenantId, id: randomUUID() } };
    cmd = c0; appr = { ...appr, target: c0.target, approvalReference: c0.approvalReference };
    const actionId = randomUUID(), eventId = randomUUID(), ids = [actionId, eventId];
    const custom = createDispatcher<{ label: string; revision: number }>({
      "noop.touch": { resolveTarget: pass, handle: async ({ config }) => ({ result: config }) },
    });
    expect(await custom({ ...ctx, config: { label: "CRM", revision: 7 }, generateId: () => ids.shift()! }, c0))
      .toEqual({ actionId, result: { label: "CRM", revision: 7 } });
    const ev = (await counts()).outbox[0]!;
    expect(ev).toMatchObject({
      id: eventId, event_type: "noop.touch", processed_at: null, payload: { actionId, result: { label: "CRM", revision: 7 } },
    });
    expect(BigInt(ev.seq)).toBeGreaterThan(0n);

    cmd = { ...cmd, target: { ...cmd.target, id: await mkRow() }, idempotencyKey: randomUUID(),
      approvalReference: { tenantId: ctx.tenantId, id: randomUUID() }, payload: { a: 1, b: { x: 2, y: 3 } } };
    appr = { ...appr, target: cmd.target, approvalReference: cmd.approvalReference, payload: cmd.payload };
    const first = await disp(ctx, cmd), up = (s: string) => s.toUpperCase(), rCmd = structuredClone(cmd);
    rCmd.target = { ...rCmd.target, tenantId: up(rCmd.target.tenantId), id: up(rCmd.target.id) };
    rCmd.approvalReference = { tenantId: up(ctx.tenantId), id: up(cmd.approvalReference!.id) };
    expect(await disp(ctx, structuredClone(cmd))).toEqual(first);
    expect(await disp(ctx, { ...cmd, payload: { b: { y: 3, x: 2 }, a: 1 } })).toEqual(first);
    expect(await disp({ ...ctx, tenantId: up(ctx.tenantId), actor: { id: up(ctx.actor.id), tenantId: up(ctx.tenantId) } }, rCmd))
      .toEqual(first);
    const saved = await counts();
    expect([saved.state, saved.actions.length, saved.outbox.length]).toEqual([1, 1, 1]);
    expect(saved.actions[0])
      .toMatchObject({ actor_id: ctx.actor.id, tenant_id: ctx.tenantId, action_type: "noop.touch", created_at: instant });
    expect(saved.outbox[0]).toMatchObject({ action_id: first.actionId, event_type: "test.action.completed", created_at: instant });
    await expect(disp(ctx, { ...cmd, payload: { value: 2 } })).rejects.toBeInstanceOf(IdempotencyConflict);
    await expect(disp(ctx, { ...cmd, actionType: "noop.retouch" })).rejects.toBeInstanceOf(IdempotencyConflict);
    await expect(disp({ ...ctx, actor: { ...ctx.actor, id: randomUUID() } }, cmd)).rejects.toBeInstanceOf(BindingMismatch);
    await expect(disp(ctx, { ...cmd, approvalReference: { tenantId: ctx.tenantId, id: randomUUID() } }))
      .rejects.toBeInstanceOf(BindingMismatch);

    const c2 = { ...cmd, actionType: "noop.json", target: { ...cmd.target, id: await mkRow() },
      idempotencyKey: randomUUID(), approvalReference: { tenantId: ctx.tenantId, id: randomUUID() } };
    appr = { ...appr, actionType: "noop.json", target: c2.target, approvalReference: c2.approvalReference };
    const jd = one({ resolveTarget: pass, handle: async () => ({ result: { value: -0 } }) }, "noop.json");
    expect([(await jd(ctx, c2)).result, (await jd(ctx, c2)).result]).toEqual([{ value: 0 }, { value: 0 }]);

    cmd = { ...cmd, actionType: "noop.touch", idempotencyKey: randomUUID(),
      approvalReference: { tenantId: ctx.tenantId, id: randomUUID() } };
    appr = { ...appr, actionType: "noop.touch", target: cmd.target, approvalReference: cmd.approvalReference };
    expect(new Set((await Promise.all(Array.from({ length: 5 }, () => disp(ctx, cmd)))).map((r) => r.actionId)).size).toBe(1);
    expect(await counts()).toMatchObject({ state: 2, outbox: [expect.anything()] });
  });

  it.each([{ code: "23P01", constraint: "test_overlap" }, { code: "23505", constraint: "test_state_pkey" }])(
    "maps handler SQL $code to Conflict and rolls back", async ({ code, constraint }) => {
      if (code === "23P01") {
        await fx.service((tx) => tx.query("INSERT INTO test_constraints VALUES($1,$2,'[1,3)')", [ctx.tenantId, cmd.target.id]));
      }
      const sql = code === "23505" ? "INSERT INTO test_state(tenant_id,id) VALUES($1,$2)"
        : "INSERT INTO test_constraints VALUES($1,$2,'[2,4)')";
      await expect(one({
        resolveTarget: pass, handle: async ({ tx }) => {
          await tx.query("UPDATE test_state SET touches=touches+1 WHERE id=$1", [cmd.target.id]);
          await tx.query(sql, [ctx.tenantId, cmd.target.id]); return { result: {} };
        },
      })(ctx, cmd)).rejects.toMatchObject({ code: "Conflict", details: { constraint, postgresCode: code } });
      expect(await counts()).toMatchObject({ state: 0, actions: [] });
    });

  it("maps errors, validates commands, bounds lock/statement waits and checks bindings", async () => {
    const m = new Conflict("Stage revision changed", { revision: 2 });
    const rm = new Conflict("Target changed", { revision: 3 }), typed = new BindingMismatch("Handler binding changed");
    expect(m).toBeInstanceOf(ActionError);
    await expect(one({ resolveTarget: pass, handle: async () => { throw new Error("d"); }, mapError: () => m })(ctx, cmd))
      .rejects.toBe(m);
    const resErr = one({ resolveTarget: async () => { throw new Error("r"); }, handle: async () => ({ result: {} }), mapError: () => rm });
    await expect(resErr(ctx, cmd)).rejects.toBe(rm);
    await expect(one({ resolveTarget: pass, handle: async () => { throw typed; }, mapError: () => rm })(ctx, cmd))
      .rejects.toBe(typed);
    await expect(disp({ ...ctx, generateId: () => "invalid" }, cmd)).rejects.toBeInstanceOf(ValidationFailed);
    await expect(disp(ctx, { ...cmd, approvalReference: null })).rejects.toBeInstanceOf(ValidationFailed);
    await expect(disp(ctx, { ...cmd, idempotencyKey: "" })).rejects.toBeInstanceOf(ValidationFailed);
    await expect(disp(ctx, { ...cmd, actionType: "missing" })).rejects.toBeInstanceOf(NotImplemented);
    for (const bad of ["\u0000", "\ud800"]) {
      await expect(disp(ctx, { ...cmd, idempotencyKey: bad })).rejects.toBeInstanceOf(ValidationFailed);
      await expect(disp(ctx, { ...cmd, payload: { note: bad } })).rejects.toBeInstanceOf(ValidationFailed);
    }
    const holder = await db.pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`${ctx.tenantId}:${cmd.idempotencyKey}`]);
      const fb = setTimeout(() => { void holder.query("ROLLBACK"); }, 100);
      try {
        await expect(disp({ ...ctx, db: createScopedDatabase(db.runtimePool, { lockTimeoutMs: 20, statementTimeoutMs: 1000 }) }, cmd))
          .rejects.toMatchObject({ name: "DatabaseUnavailable", reason: "in_progress" });
      } finally { clearTimeout(fb); }
    } finally { await holder.query("ROLLBACK"); holder.release(); }
    cmd.actionType = "noop.slow"; appr = { ...appr, actionType: "noop.slow" };
    const slow = one({ resolveTarget: pass, handle: async ({ tx }) => {
      await tx.query("SELECT pg_sleep(0.1)"); return { result: {} };
    } }, "noop.slow");
    await expect(slow({ ...ctx, db: createScopedDatabase(db.runtimePool, { statementTimeoutMs: 20 }) }, cmd))
      .rejects.toBeInstanceOf(Conflict);
    await clean();
  });

  it.each(["actorId", "target", "payload", "approvalReference"] as const)("rejects mismatched approved %s", async (f) => {
    appr = structuredClone(appr);
    if (f === "actorId") appr.actorId = randomUUID();
    if (f === "target") appr.target.id = randomUUID();
    if (f === "payload") appr.payload = { different: true };
    if (f === "approvalReference") appr.approvalReference = { tenantId: ctx.tenantId, id: randomUUID() };
    await expect(disp(ctx, cmd)).rejects.toBeInstanceOf(BindingMismatch); await clean();
  });

  it("denies cross-tenant inputs, rolls back failures/switches/spoofs, and isolates pooled sessions", async () => {
    const bId = await mkRow(fx.b.tenantId);
    for (const [c, x] of [
      [{ ...cmd, target: { ...cmd.target, tenantId: fx.b.tenantId } }, ctx],
      [{ ...cmd, target: { ...cmd.target, id: bId } }, ctx],
      [{ ...cmd, approvalReference: { tenantId: fx.b.tenantId, id: randomUUID() } }, ctx],
      [cmd, { ...ctx, actor: { ...ctx.actor, tenantId: fx.b.tenantId } }],
    ] as const) await expect(disp(x, c)).rejects.toBeInstanceOf(TenantDenied);

    fail = true; await expect(disp(ctx, cmd)).rejects.toThrow("after state write"); await clean();
    fail = false; await expect(disp({ ...ctx, config: { outboxEventType: "" } }, cmd)).rejects.toThrow(); await clean();
    await db.pool.query(
      "CREATE FUNCTION public.reject_test_event() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN"
      + " IF NEW.event_type='reject.test' THEN RAISE EXCEPTION 'outbox write failed'; END IF; RETURN NEW; END $$;"
      + "CREATE TRIGGER reject_test_event BEFORE INSERT ON outbox FOR EACH ROW EXECUTE FUNCTION public.reject_test_event();");
    try { await expect(disp({ ...ctx, config: { outboxEventType: "reject.test" } }, cmd)).rejects.toThrow("outbox write failed"); }
    finally { await db.pool.query("DROP TRIGGER reject_test_event ON outbox; DROP FUNCTION public.reject_test_event()"); }
    await clean();

    for (const next of [fx.b.tenantId, ""]) {
      await expect(one({ resolveTarget: pass, handle: async ({ tx }) => {
        await tx.query("UPDATE test_state SET touches=touches+1 WHERE id=$1", [cmd.target.id]);
        await tx.query("SELECT set_config('app.tenant_id',$1,true)", [next]); return { result: {} };
      } })(ctx, cmd)).rejects.toBeInstanceOf(TenantDenied);
      await clean();
    }
    for (const schema of ["pg_temp", "zs_shadow"] as const) {
      if (schema === "zs_shadow") {
        await db.pool.query("CREATE SCHEMA zs_shadow; GRANT USAGE ON SCHEMA zs_shadow TO authenticated;"
          + `CREATE FUNCTION zs_shadow.current_setting(text,boolean) RETURNS text LANGUAGE sql AS $$ SELECT '${fx.a.tenantId}' $$;`);
      }
      try {
        await expect(one({ resolveTarget: pass, handle: async ({ tx }) => {
          await tx.query("SELECT set_config('app.tenant_id',$1,true)", [fx.b.tenantId]);
          await tx.query(`SELECT set_config('search_path','${schema}, pg_catalog',true)`);
          if (schema === "pg_temp") {
            await tx.query("CREATE FUNCTION pg_temp.current_setting(text,boolean) RETURNS text"
              + ` LANGUAGE sql AS $$ SELECT '${fx.a.tenantId}' $$`);
          }
          expect((await tx.query("SELECT current_setting('app.tenant_id',true) AS t")).rows[0].t)
            .toBe(schema === "pg_temp" ? fx.b.tenantId : fx.a.tenantId);
          return { result: {} };
        } })(ctx, cmd)).rejects.toBeInstanceOf(TenantDenied);
        await clean();
      } finally { await db.pool.query("DROP SCHEMA IF EXISTS zs_shadow CASCADE"); }
    }
    let pid = 0;
    await one({ resolveTarget: pass, handle: async ({ tx, binding }) => {
      await tx.query("SELECT set_config('app.tenant_id',$1,false)", [binding.tenantId]);
      await tx.query("CREATE TEMP TABLE zs_leak_probe(x int)");
      pid = (await tx.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid; return { result: {} };
    } })(ctx, cmd);
    const nxt = await db.runtimePool.connect();
    try {
      const q = "SELECT pg_backend_pid() AS pid,current_setting('app.tenant_id',true) AS tenant,"
        + "to_regclass('pg_temp.zs_leak_probe')::text AS probe";
      expect((await nxt.query(q)).rows[0]).toEqual({ pid, tenant: "", probe: null });
    } finally { nxt.release(); }
  });
});
