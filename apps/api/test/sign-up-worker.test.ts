// The sign-up worker (sign-up.md SU-1, SU-3..SU-7, SU-10): env, both operations, isolation and signed routes.
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { type AddressInfo, connect, createServer } from "node:net";
import { inspect } from "node:util";
import { Pool, type PoolClient } from "pg";
import { describe, expect, it } from "vitest";
import { createHttpSignUpPort, signConnectorRequest } from "@zs/core";
import { asService } from "@zs/db";
import { parseSignUpWorkerEnv } from "../src/sign-up/config.js";
import { signUpInternalRoutes } from "../src/sign-up/internal.js";
import { startSignUpWorker } from "../src/sign-up/start.js";
import { createSignUpWorker, SIGN_UP_MAX_CREATIONS, signUpTenantKey, type SignUpWorker } from "../src/sign-up/worker.js";
import { createSupabaseAuthAdmin, type SupabaseAuthAdmin } from "../src/supabase-auth-admin.js";
import { createTenant, tenantIdForKey, withSessionLocks } from "../src/tenant-create.js";
import { CA_CERT, checkBadEnv, checkMissing, DB_PW, LOCAL_SVC, REMOTE_SVC } from "./api-test-kit.js";
import { FAKE_REF, FAKE_SERVICE_KEY, fakeGoTrue } from "./fake-gotrue.js";
import { clock, oc, useDb } from "./setup/t11-helpers.js";

const getDb = useDb(undefined, 60_000);
const SECRET = ["test", "sign-up", "a".repeat(32)].join("-"), PREVIOUS = ["test", "sign-up", "p".repeat(32)].join("-");
const sql = <T extends object>(text: string, params: unknown[] = []) =>
  asService(getDb().servicePool, async (tx) => (await tx.query<T>(text, params)).rows);

type AuthCall = "findUser" | "createUser" | "setTenantClaim";
interface HarnessOptions {
  gotrue?: ReturnType<typeof fakeGoTrue>; failAt?: number; lost?: boolean; atClaim?: (tenantId: string) => Promise<void>;
  holdAt?: { call: number; until: Promise<void>; reached: () => void };
}
/** A worker over the fake Auth API. `failAt` breaks that call, before (or, `lost`, after) Auth has done the work;
 *  `holdAt` keeps back that call's answer. */
function harness(options: HarnessOptions = {}) {
  const gotrue = options.gotrue ?? fakeGoTrue(), calls: AuthCall[] = [];
  const real = createSupabaseAuthAdmin({ projectRef: FAKE_REF, serviceKey: FAKE_SERVICE_KEY, fetch: gotrue.fetch });
  const step = <A extends unknown[], R>(name: AuthCall, fn: (...a: A) => Promise<R>) => async (...a: A): Promise<R> => {
    calls.push(name);
    const broken = calls.length === options.failAt;
    if (broken && !options.lost) throw new Error(`injected ${JSON.stringify(a)}`);
    const held = calls.length === options.holdAt?.call, out = await fn(...a);
    if (held) { options.holdAt!.reached(); await options.holdAt!.until; }
    if (broken) throw new Error(`injected, answer lost ${JSON.stringify(a)}`);
    return out;
  };
  const auth: Pick<SupabaseAuthAdmin, AuthCall> = {
    findUser: step("findUser", real.findUser.bind(real)), createUser: step("createUser", real.createUser.bind(real)),
    setTenantClaim: step("setTenantClaim", async (userId: string, tenantId: string) => {
      await options.atClaim?.(tenantId);
      return real.setTenantClaim(userId, tenantId);
    }),
  };
  return { gotrue, calls, auth, worker: createSignUpWorker({ pool: getDb().servicePool, auth, clock }) };
}
/** The fourth lookup of a creation: the tenant is in, its owner is not, and both of the run's connections are out. */
const MID_CREATION = 4;
function gate() {
  let open!: () => void;
  const until = new Promise<void>((resolve) => { open = resolve; });
  return { until, open };
}
const newEmail = () => `owner-${randomUUID().slice(0, 8)}@sign-up.example`;
// The key is spelled out: another one would cut half-made tenants off from the user who has to finish them.
const ownTenant = (userId: string) => tenantIdForKey(`su-${userId}`);
const stateOf = async (tenantId: string) => ({
  tenants: await sql("SELECT name FROM tenants WHERE tenant_id=$1", [tenantId]),
  plans: await sql("SELECT free_tier, granted_plan FROM tenant_plans WHERE tenant_id=$1", [tenantId]),
  profiles: await sql("SELECT display_name, time_zone, revision FROM business_profiles WHERE tenant_id=$1", [tenantId]),
  members: await sql("SELECT email, user_id, role::text AS role FROM tenant_members WHERE tenant_id=$1", [tenantId]),
});
const NOTHING = { tenants: [], plans: [], profiles: [], members: [] };
const FREE = [{ free_tier: true, granted_plan: null }];
const whole = (email: string, userId: string) => ({
  tenants: [{ name: "My business" }], plans: FREE,
  profiles: [{ display_name: "My business", time_zone: null, revision: 1 }], members: [{ email, user_id: userId, role: "owner" }],
});
async function signedUp(h = harness()) {
  const email = newEmail(), userId = h.gotrue.addUser(email);
  expect(await h.worker.complete({ userId, email })).toEqual({ outcome: "created" });
  return { h, email, userId, tenantId: ownTenant(userId) };
}

describe("sign-up worker environment (SU-1)", () => {
  const ENV = {
    SIGN_UP_WORKER: "on", SIGN_UP_ENV: "preview", SIGN_UP_INTERNAL_SECRET: SECRET, SIGN_UP_DATABASE_URL: LOCAL_SVC,
    ZS_TARGET_REF: FAKE_REF, SUPABASE_SERVICE_ROLE_KEY: FAKE_SERVICE_KEY,
  };
  it("is off unless switched on, and then refuses every missing or unsafe value by name", () => {
    for (const env of [{}, { SIGN_UP_WORKER: "" }, { ...ENV, SIGN_UP_WORKER: "off" }, { ...ENV, SIGN_UP_WORKER: undefined },
      { ...ENV, VERCEL_ENV: "production" }, { SIGN_UP_WORKER: "yes", VERCEL_ENV: "production" }])
      expect(parseSignUpWorkerEnv(env)).toBeNull();
    const on = { env: "preview", internalSecrets: { current: SECRET }, serviceDatabaseUrl: LOCAL_SVC, databaseCaCert: undefined,
      projectRef: FAKE_REF, serviceKey: FAKE_SERVICE_KEY };
    expect([parseSignUpWorkerEnv({ ...ENV, VERCEL_ENV: "preview" }), parseSignUpWorkerEnv({ ...ENV, SIGN_UP_INTERNAL_PREVIOUS_SECRET: PREVIOUS,
      SIGN_UP_DATABASE_URL: REMOTE_SVC, DATABASE_CA_CERT: CA_CERT })]).toEqual([on, { ...on,
      internalSecrets: { current: SECRET, previous: PREVIOUS }, serviceDatabaseUrl: REMOTE_SVC, databaseCaCert: CA_CERT }]);
    const secrets = [SECRET, FAKE_SERVICE_KEY, DB_PW];
    checkMissing(parseSignUpWorkerEnv, ENV, Object.keys(ENV).filter((k) => k !== "SIGN_UP_WORKER"), secrets);
    checkBadEnv(parseSignUpWorkerEnv, ENV, [
      [{ SIGN_UP_WORKER: "yes" }, "SIGN_UP_WORKER"], [{ SIGN_UP_ENV: "production" }, /SIGN_UP_ENV: must be preview/],
      [{ SIGN_UP_INTERNAL_SECRET: "short" }, "SIGN_UP_INTERNAL_SECRET"],
      [{ SIGN_UP_INTERNAL_PREVIOUS_SECRET: SECRET }, "SIGN_UP_INTERNAL_PREVIOUS_SECRET must differ"],
      [{ SIGN_UP_DATABASE_URL: REMOTE_SVC }, "DATABASE_CA_CERT"],
      [{ SIGN_UP_DATABASE_URL: REMOTE_SVC.replace(":5432", ":6543"), DATABASE_CA_CERT: CA_CERT }, /session pooler/],
      [{ ZS_TARGET_REF: "nope" }, "ZS_TARGET_REF"], [{ SUPABASE_SERVICE_ROLE_KEY: "anon" }, "SUPABASE_SERVICE_ROLE_KEY"],
    ], secrets);
  });
});

describe("start (SU-2, SU-4)", () => {
  it("creates one user without a tenant for a new address, changes nothing for a known one, and answers alike", async () => {
    const { gotrue, worker } = harness(), [email, invited, member] = [newEmail(), newEmail(), newEmail()];
    gotrue.addUser(invited); gotrue.addUser(member, { tenant_id: randomUUID() });
    const before = structuredClone([...gotrue.users.values()]);
    const answers = await Promise.all([email, invited, member].map((e) => worker.start({ email: e })));
    expect([answers, [...gotrue.users.values()].slice(0, 2)]).toEqual([Array(3).fill({ accepted: true }), before]);
    const created = [...gotrue.users.values()].slice(2);
    expect(created.map((u) => [u.email, u.app_metadata])).toEqual([[email, { provider: "email", origin: "sign_up" }]]);
    expect(await stateOf(ownTenant(created[0]!.id))).toEqual(NOTHING);
    await worker.start({ email: newEmail() });
    const posts = gotrue.requests.filter((r) => r.method === "POST").map((r) => r.body as { email_confirm: boolean; password: string });
    expect(posts.map((p) => [p.email_confirm, p.password.length])).toEqual(Array(2).fill([true, 43]));
    expect(posts[0]!.password).not.toBe(posts[1]!.password);
  });

  it("leaves one user when two requests race or the answer is lost, and hides why it failed", async () => {
    const race = harness(), email = newEmail();
    expect(await Promise.all([race.worker.start({ email }), race.worker.start({ email })])).toEqual(Array(2).fill({ accepted: true }));
    expect([race.calls.filter((c) => c === "createUser").length, race.gotrue.users.size]).toEqual([2, 1]);
    const lost = harness({ failAt: 2, lost: true });
    expect([await lost.worker.start({ email }), lost.gotrue.users.size]).toEqual([{ accepted: true }, 1]);
    const broken = harness({ failAt: 2 });
    const error = await broken.worker.start({ email }).catch((e: unknown) => e);
    expect([String(error), inspect(error).includes(email), broken.gotrue.users.size])
      .toEqual(["SignUpFailed: Sign-up failed at create_user", false, 0]);
    const down = harness(); down.gotrue.failAll(503);
    await expect(down.worker.start({ email })).rejects.toThrow(/^Sign-up failed at find_user: .*HTTP 503/);
  });
});

describe("complete (SU-5..SU-7)", () => {
  it("creates a free tenant with its owner, profile and claim, once", async () => {
    let atClaim: unknown;
    const { h, email, userId, tenantId } = await signedUp(harness({ atClaim: async (id) => { atClaim = await stateOf(id); } }));
    const made = await stateOf(tenantId);
    // Other connections see the whole tenant before the claim is set, so a claim never comes without its member row.
    expect(atClaim).toEqual(made);
    expect([made, h.gotrue.claimOf(userId), h.calls.includes("createUser")]).toEqual([whole(email, userId), tenantId, false]);
    await getDb().db.tenant(tenantId, (tx) =>
      tx.query("UPDATE business_profiles SET display_name='Rowe Studio', revision=2 WHERE tenant_id=$1", [tenantId]));
    expect(await h.worker.complete({ userId, email })).toEqual({ outcome: "exists" });
    expect(await stateOf(tenantId)).toEqual({ ...made, tenants: [{ name: "Rowe Studio" }],
      profiles: [{ display_name: "Rowe Studio", time_zone: null, revision: 2 }] });
    // A claim that went missing is put back.
    delete h.gotrue.users.get(userId)!.app_metadata.tenant_id;
    expect([await h.worker.complete({ userId, email }), h.gotrue.claimOf(userId)]).toEqual([{ outcome: "created" }, tenantId]);
  });

  it("writes nothing for a user or an address that already belongs to a tenant, or for another user", async () => {
    const h = harness(), other = randomUUID();
    await sql("INSERT INTO tenants (tenant_id,name) VALUES ($1,'Elsewhere')", [other]);
    const invite = (email: string, userId: string | null) => sql(
      "INSERT INTO tenant_members (tenant_id,id,email,user_id,role,created_at,updated_at) VALUES ($1,$2,$3,$4,'staff',now(),now())",
      [other, randomUUID(), email, userId]);
    const [claimed, invited, bound, reused] = [newEmail(), newEmail(), newEmail(), newEmail()];
    const ids = [h.gotrue.addUser(claimed, { tenant_id: other }), h.gotrue.addUser(invited), h.gotrue.addUser(bound), h.gotrue.addUser(reused)] as const;
    // Invited; a member under another address; and an address that an earlier, deleted user joined with.
    await invite(invited, null); await invite(newEmail(), ids[2]); await invite(reused, randomUUID());
    const outcomes: string[] = [];
    for (const [i, email] of [claimed, invited, bound, reused].entries()) outcomes.push((await h.worker.complete({ userId: ids[i]!, email })).outcome);
    expect(outcomes).toEqual(["exists", "email_in_use", "email_in_use", "email_in_use"]);
    const [stranger, twice] = [randomUUID(), newEmail()], twins = [h.gotrue.addUser(twice), h.gotrue.addUser(twice)];
    for (const call of [h.worker.start({ email: twice }), ...twins.map((userId) => h.worker.complete({ userId, email: twice }))])
      await expect(call).rejects.toThrow(/^Sign-up failed at find_user: .*more than one user/);
    for (const email of [bound, newEmail()])
      await expect(h.worker.complete({ userId: stranger, email })).rejects.toThrow("Sign-up failed at user_changed");
    for (const id of [...ids, ...twins, stranger]) expect(await stateOf(ownTenant(id))).toEqual(NOTHING);
    expect([h.calls.includes("setTenantClaim"), h.gotrue.claimOf(ids[0])]).toEqual([false, other]);
    // An owner who is invited elsewhere later still has their own tenant.
    const own = await signedUp(h);
    await invite(own.email, null);
    expect(await h.worker.complete({ userId: own.userId, email: own.email })).toEqual({ outcome: "exists" });
  });

  it("finishes after a failure at any Auth call, never leaving a tenant without its free mark", async () => {
    const total = (await signedUp()).h.calls.length;
    expect(total).toBeGreaterThanOrEqual(4);
    for (const lost of [false, true]) for (let failAt = 1; failAt <= total; failAt += 1) {
      const h = harness({ failAt, lost }), email = newEmail(), userId = h.gotrue.addUser(email), tenantId = ownTenant(userId);
      const label = `call ${failAt}, ${lost ? "after" : "before"}`;
      const error = await h.worker.complete({ userId, email }).catch((e: unknown) => e);
      // What the function logs is the inspected error, so a cause would show here.
      expect([String(error).startsWith("SignUpFailed"), inspect(error).includes(email)], label).toEqual([true, false]);
      const half = await stateOf(tenantId);
      expect(half.plans, label).toEqual(half.tenants.length === 0 ? [] : FREE);
      // Only a lost last answer leaves a claim, and then nothing is missing.
      const claimed = lost && failAt === total;
      expect([h.gotrue.claimOf(userId), claimed ? half : null], label).toEqual(claimed ? [tenantId, whole(email, userId)] : [undefined, null]);
      expect(await h.worker.complete({ userId, email }), label).toEqual({ outcome: claimed ? "exists" : "created" });
      expect([await stateOf(tenantId), h.gotrue.claimOf(userId)], label).toEqual([whole(email, userId), tenantId]);
    }
  });

  it("binds nobody but the verified user when the address changes hands at any later lookup", async () => {
    const lookups = (await signedUp()).h.calls.filter((c) => c === "findUser").length;
    for (let call = 1; call < lookups; call += 1) {
      const gotrue = fakeGoTrue(), email = newEmail(), userId = gotrue.addUser(email);
      let next = "";
      const swap = () => { gotrue.users.delete(userId); next = gotrue.addUser(email); };
      const h = harness({ gotrue, holdAt: { call, until: Promise.resolve(), reached: swap } });
      await expect(h.worker.complete({ userId, email }), `after lookup ${call}`).rejects.toThrow("Sign-up failed at user_changed");
      const { members } = await stateOf(ownTenant(userId));
      expect([gotrue.claimOf(next), (members as { user_id: string }[]).some((m) => m.user_id !== userId)], `after lookup ${call}`)
        .toEqual([undefined, false]);
    }
  });

  it("frees its slots after failures, and finishes a half-made tenant under the name it has by then", async () => {
    const h = harness(), email = newEmail(), userId = h.gotrue.addUser(email), tenantId = ownTenant(userId), find = h.auth.findUser;
    for (let i = 0; i <= SIGN_UP_MAX_CREATIONS; i += 1) {
      let left = 2;
      h.auth.findUser = async (address) => { if (left === 0) throw new Error("down"); left -= 1; return find(address); };
      await expect(h.worker.complete({ userId, email })).rejects.toThrow("Sign-up failed at find_user");
    }
    h.auth.findUser = find;
    await sql("UPDATE tenants SET name='Renamed' WHERE tenant_id=$1", [tenantId]);
    expect(await h.worker.complete({ userId, email })).toEqual({ outcome: "created" });
    expect((await stateOf(tenantId)).tenants).toEqual([{ name: "Renamed" }]);
  });

  it("rolls the tenant back when the free mark fails, and leaves an existing mark alone on a retry", async () => {
    const h = harness({ failAt: 5 }), email = newEmail(), userId = h.gotrue.addUser(email), tenantId = ownTenant(userId);
    const deps = { service: getDb().servicePool, clock, generateId: randomUUID, auth: h.auth };
    const input = { key: signUpTenantKey(userId), name: "My business", ownerEmail: email, dryRun: false };
    await expect(createTenant(deps, input, { onCreated: async () => { throw new Error("mark failed"); } })).rejects.toThrow("mark failed");
    expect(await stateOf(tenantId)).toEqual(NOTHING);
    // The next run inserts the tenant, then loses Auth. An operator then lifts the limits by hand.
    await expect(h.worker.complete({ userId, email })).rejects.toThrow("Sign-up failed at find_user");
    expect(await stateOf(tenantId)).toEqual({ ...whole(email, userId), members: [] });
    await sql("UPDATE tenant_plans SET free_tier=false WHERE tenant_id=$1", [tenantId]);
    expect(await h.worker.complete({ userId, email })).toEqual({ outcome: "created" });
    expect((await stateOf(tenantId)).plans).toEqual([oc({ free_tier: false })]);
  });

  it("makes one tenant when completions race, bounds how many run, and shares the operator's rules", async () => {
    const h = harness(), email = newEmail(), userId = h.gotrue.addUser(email);
    const both = await Promise.all([1, 2].map(() => h.worker.complete({ userId, email })));
    expect(both).toContainEqual({ outcome: "created" });
    expect(await stateOf(ownTenant(userId))).toEqual(whole(email, userId));
    const people = [1, 2, 3].map(() => { const e = newEmail(); return { email: e, userId: h.gotrue.addUser(e) }; });
    const settled = await Promise.allSettled(people.map((p) => h.worker.complete(p)));
    expect(settled.map((s) => (s.status === "fulfilled" ? s.value.outcome : String(s.reason))).sort())
      .toEqual(["SignUpFailed: Sign-up failed at busy", "created", "created"]);
    for (const p of people) await h.worker.complete(p);
    for (const p of people) expect(await stateOf(ownTenant(p.userId))).toEqual(whole(p.email, p.userId));
    const operator = { service: getDb().servicePool, clock, generateId: randomUUID, auth: h.auth };
    const run = (ownerEmail: string) =>
      createTenant(operator, { key: `op-${randomUUID().slice(0, 8)}`, name: "Operated", ownerEmail, dryRun: false });
    await expect(run(email)).rejects.toThrow(/already holds the tenant claim/);
    const operated = newEmail(), operatedId = h.gotrue.addUser(operated), made = await run(operated);
    expect([(await stateOf(made.tenantId)).plans, await h.worker.complete({ userId: operatedId, email: operated })])
      .toEqual([[], { outcome: "exists" }]);
  });
});

describe("what goes wrong in the middle of a creation (SU-7)", () => {
  const midway = (gotrue = fakeGoTrue(), call = MID_CREATION) => {
    const [reached, release] = [gate(), gate()];
    const h = harness({ gotrue, holdAt: { call, until: release.until, reached: reached.open } });
    return { h, reached: reached.until, release: release.open };
  };
  /** Ends the connection that holds the locks of the one run that is going on. */
  const loseLocks = async () => expect((await getDb().pool.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity
    WHERE datname=current_database() AND state='idle' AND pid IN (SELECT pid FROM pg_locks WHERE locktype='advisory' AND granted)`)).rowCount).toBe(1);

  it("stops one run before its next write, and not the process, when its lock connection is lost", async () => {
    // The first lookup under the locks, and the first after the tenant is in.
    for (const [call, half] of [[2, NOTHING], [MID_CREATION, { ...whole("", ""), members: [] }]] as const) {
      const { h, reached, release } = midway(undefined, call), email = newEmail(), userId = h.gotrue.addUser(email);
      const run = h.worker.complete({ userId, email }).catch((e: unknown) => e);
      await reached;
      await loseLocks();
      release();
      expect(String(await run)).toBe("SignUpFailed: Sign-up failed at create_tenant: 57P01");
      expect([await stateOf(ownTenant(userId)), h.gotrue.claimOf(userId), h.calls.includes("setTenantClaim")]).toEqual([half, undefined, false]);
      expect(await h.worker.complete({ userId, email })).toEqual({ outcome: "created" });
      expect(await stateOf(ownTenant(userId))).toEqual(whole(email, userId));
    }
  });

  it("writes no member row and no claim without the locks, also where the creation sets the claim itself", async () => {
    const create = (auth: ReturnType<typeof harness>["auth"], ownerEmail: string, key: string) =>
      createTenant({ service: getDb().servicePool, clock, generateId: randomUUID, auth }, { key, name: "Made", ownerEmail, dryRun: false });
    const newKey = () => `op-${randomUUID().slice(0, 8)}`, lostLocks = oc({ code: "57P01" });
    // An owner who has no user yet gets a member row and no claim. The second lookup is the last one before it.
    const pending = midway(undefined, 2), key = newKey(), run = create(pending.h.auth, newEmail(), key).catch((e: unknown) => e);
    await pending.reached;
    await loseLocks();
    pending.release();
    expect([await run, (await stateOf(tenantIdForKey(key))).members]).toEqual([lostLocks, []]);

    // Here the locks go while the member row is being written, right before the claim.
    const h = harness(), email = newEmail(), userId = h.gotrue.addUser(email), other = newKey(), blocker = await getDb().pool.connect();
    try {
      await blocker.query("BEGIN; LOCK TABLE tenant_members IN SHARE MODE");
      const late = create(h.auth, email, other).catch((e: unknown) => e);
      while ((await getDb().pool.query("SELECT 1 FROM pg_locks WHERE relation='tenant_members'::regclass AND NOT granted")).rowCount === 0) {
        await new Promise((resolve) => { setTimeout(resolve, 10); });
      }
      await loseLocks();
      await blocker.query("COMMIT");
      expect([await late, (await stateOf(tenantIdForKey(other))).members]).toEqual([lostLocks, []]);
    } finally { blocker.release(true); }
    expect([h.calls.includes("setTenantClaim"), h.gotrue.claimOf(userId)]).toEqual([false, undefined]);
    await create(h.auth, email, other);
    expect(h.gotrue.claimOf(userId)).toBe(tenantIdForKey(other));
  });

  it("takes a silent lock connection for a lost one, and reports a loss that no check saw", async () => {
    // Behind this proxy a connection can go silent: it is dead, and neither end is told.
    const proxied = async (work: (pool: Pool, silence: () => void) => Promise<void>) => {
      const url = new URL(getDb().url), target = { host: url.hostname, port: Number(url.port) };
      let silent = false;
      const proxy = createServer((near) => {
        const far = connect(target);
        for (const [from, to] of [[near, far], [far, near]] as const)
          from.on("data", (bytes) => { if (!silent) to.write(bytes); }).on("error", () => undefined).on("close", () => to.destroy());
      }).listen(0, "127.0.0.1");
      await once(proxy, "listening");
      url.port = String((proxy.address() as AddressInfo).port);
      const pool = new Pool({ connectionString: url.href });
      try { await work(pool, () => { silent = true; }); } finally { await pool.end(); proxy.close(); }
    };
    const names = () => [`test:${randomUUID()}`];
    await Promise.all([
      proxied(async (pool, silence) => {
        let wrote = false;
        await expect(withSessionLocks(pool, names(), async (checkLocks) => {
          await checkLocks();
          silence();
          await checkLocks();
          wrote = true;
        })).rejects.toThrow("The lock connection does not answer");
        expect([wrote, pool.totalCount]).toEqual([false, 0]);
      }),
      // Every write was checked, so a silent end only costs the connection.
      proxied(async (pool, silence) => {
        expect([await withSessionLocks(pool, names(), async () => { silence(); return "done"; }), pool.totalCount]).toEqual(["done", 0]);
      }),
      proxied(async (pool) => {
        let locks!: PoolClient;
        pool.once("connect", (client) => { locks = client; });
        await expect(withSessionLocks(pool, names(), async () => {
          const heard = new Promise((resolve) => { locks.once("error", resolve); });
          const { rows } = await locks.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
          await getDb().pool.query("SELECT pg_terminate_backend($1)", [rows[0]!.pid]);
          await heard;
        })).rejects.toMatchObject({ code: "57P01" });
      }),
    ]);
  });

  it("gives no second tenant to an address for which another run started one", async () => {
    const start = (tenantId: string, email: string) =>
      sql("INSERT INTO tenants (tenant_id,name,provisioning_owner_email) VALUES ($1,'Started',$2)", [tenantId, email]);
    const h = harness(), email = newEmail(), userId = h.gotrue.addUser(email), started = randomUUID();
    await start(started, email);
    expect([await h.worker.complete({ userId, email }), await stateOf(ownTenant(userId))]).toEqual([{ outcome: "email_in_use" }, NOTHING]);
    // Once that tenant has its people, only they count: this address is not one of them.
    await sql("INSERT INTO tenant_members (tenant_id,id,email,role,created_at,updated_at) VALUES ($1,$2,$3,'owner',now(),now())",
      [started, randomUUID(), newEmail()]);
    expect(await h.worker.complete({ userId, email })).toEqual({ outcome: "created" });

    // The other run starts after this one has looked, and stops before this one gets the lock.
    const late = midway(undefined, 2), address = newEmail(), id = late.h.gotrue.addUser(address);
    const run = late.h.worker.complete({ userId: id, email: address }).catch((e: unknown) => e);
    await late.reached;
    await start(randomUUID(), address);
    late.release();
    expect([String(await run), await stateOf(ownTenant(id))]).toEqual(["SignUpFailed: Sign-up failed at email_in_use", NOTHING]);
    expect(await late.h.worker.complete({ userId: id, email: address })).toEqual({ outcome: "email_in_use" });
  });

  it("never gives one address to two users, even when the second replaces the first halfway", async () => {
    const { h, reached, release } = midway(), email = newEmail(), first = h.gotrue.addUser(email);
    const run = h.worker.complete({ userId: first, email }).catch((e: unknown) => e);
    await reached;
    h.gotrue.users.delete(first);
    const second = h.gotrue.addUser(email);
    expect(await harness({ gotrue: h.gotrue }).worker.complete({ userId: second, email })).toEqual({ outcome: "email_in_use" });
    release();
    expect(String(await run)).toBe("SignUpFailed: Sign-up failed at user_changed");
    expect(await sql("SELECT tenant_id, user_id FROM tenant_members WHERE email=$1", [email])).toEqual([{ tenant_id: ownTenant(first), user_id: first }]);
    expect([h.gotrue.claimOf(second), await stateOf(ownTenant(second))]).toEqual([undefined, NOTHING]);
  });

  it("still answers on its own pool while as many creations as it allows are held", async () => {
    const gotrue = fakeGoTrue(), held = gate(), lookups = new Map<string, number>();
    let waiting = 0;
    const fetch = (async (url: string, init: RequestInit) => {
      const address = init.method === undefined || init.method === "GET" ? new URL(url).searchParams.get("filter") : null;
      const nth = address === null ? 0 : (lookups.get(address) ?? 0) + 1;
      if (address !== null) lookups.set(address, nth);
      const answer = await gotrue.fetch(url, init);
      if (nth === MID_CREATION) { waiting += 1; await held.until; }
      return answer;
    }) as unknown as typeof globalThis.fetch;
    const { worker, pool } = startSignUpWorker({ env: "preview", internalSecrets: { current: SECRET }, databaseCaCert: undefined,
      serviceDatabaseUrl: getDb().servicePool.options.connectionString!, projectRef: FAKE_REF, serviceKey: FAKE_SERVICE_KEY }, { clock, fetch });
    try {
      const people = [1, 2, 3].map(() => { const email = newEmail(); return { email, userId: gotrue.addUser(email) }; });
      const running = people.slice(0, 2).map((p) => worker.complete(p));
      while (waiting < 2) await new Promise((resolve) => { setTimeout(resolve, 10); });
      expect(await worker.start({ email: newEmail() })).toEqual({ accepted: true });
      expect(await worker.takeNonce(randomUUID(), new Date(clock.now().getTime() - 1))).toBe(true);
      await expect(worker.complete(people[2]!)).rejects.toThrow("Sign-up failed at busy");
      held.open();
      expect(await Promise.all(running)).toEqual(Array(2).fill({ outcome: "created" }));
    } finally { held.open(); await pool.end(); }
  });
});

describe("two signed-up tenants under the runtime role (SU-3)", () => {
  it("keeps each tenant to itself, and the runtime role can neither create a tenant, bind an owner nor write the mark", async () => {
    const [a, b] = [await signedUp(), await signedUp()], { db } = getDb();
    const as = (tenantId: string, text: string, params: unknown[] = []) =>
      db.tenant(tenantId, (tx) => tx.query<Record<string, unknown>>(text, params));
    const before = await stateOf(b.tenantId);
    expect((await as(a.tenantId, "SELECT session_user::text AS login, pg_has_role(session_user,'service_role','member') AS service")).rows)
      .toEqual([{ login: "zs_runtime", service: false }]);
    for (const table of ["tenants", "tenant_members", "business_profiles", "tenant_plans"]) {
      expect((await as(a.tenantId, `SELECT DISTINCT tenant_id FROM ${table}`)).rows, table).toEqual([{ tenant_id: a.tenantId }]);
      expect((await as(a.tenantId, `SELECT 1 FROM ${table} WHERE tenant_id=$1`, [b.tenantId])).rows, table).toEqual([]);
    }
    for (const text of ["UPDATE business_profiles SET display_name='Taken', revision=revision+1 WHERE tenant_id=$1",
      "UPDATE tenant_members SET role='staff' WHERE tenant_id=$1", "DELETE FROM tenant_members WHERE tenant_id=$1"])
      expect((await as(a.tenantId, text, [b.tenantId])).rowCount, text).toBe(0);
    const fresh = randomUUID(), member = "INSERT INTO tenant_members (tenant_id,id,email,role,created_at,updated_at";
    const denied: [string, string, unknown[]][] = [
      [fresh, "INSERT INTO tenants (tenant_id,name) VALUES ($1,'Mine')", [fresh]],
      [a.tenantId, "INSERT INTO tenant_plans (tenant_id,free_tier,created_at,updated_at) VALUES ($1,false,now(),now())", [a.tenantId]],
      [a.tenantId, "UPDATE tenant_plans SET free_tier=false WHERE tenant_id=$1", [a.tenantId]],
      [a.tenantId, `${member},user_id) VALUES ($1,$2,'x@sign-up.example','owner',now(),now(),$3)`, [a.tenantId, randomUUID(), randomUUID()]],
      [a.tenantId, `${member}) VALUES ($1,$2,'x@sign-up.example','owner',now(),now())`, [b.tenantId, randomUUID()]],
      [a.tenantId, "INSERT INTO connector_request_nonces (jti,expires_at) VALUES ('0123456789abcdef',now())", []],
    ];
    for (const [tenantId, text, params] of denied) await expect(as(tenantId, text, params), text).rejects.toMatchObject({ code: "42501" });
    expect(await stateOf(b.tenantId)).toEqual(before);
  });
});

describe("signed routes and the API's port (SU-3, SU-10)", () => {
  const HOST = "worker.sign-up.example", START = "/internal/sign-up/start", COMPLETE = "/internal/sign-up/complete", NOW = clock.now();
  const routes = (worker: SignUpWorker | null, seen: string[] = [], previous?: string) => signUpInternalRoutes({
    worker, env: "preview", secrets: { current: SECRET, ...(previous ? { previous } : {}) }, clock,
    onRefused: (op, reason) => { seen.push(`${op}:${reason}`); }, onError: (e) => { seen.push(String(e)); },
  });
  type Signed = Partial<Parameters<typeof signConnectorRequest>[0]>;
  const send = (app: ReturnType<typeof routes>, body: string, signed: Signed | null = {}, path = START) =>
    app.request(`https://${HOST}${path}`, { method: "POST", body, headers: signed === null ? {}
      : signConnectorRequest({ secret: SECRET, env: "preview", host: HOST, path, body, now: NOW, ...signed }) });

  it("answers only a fresh request signed with its own secret, once, and is a 404 when off", async () => {
    const h = harness(), seen: string[] = [], app = routes(h.worker, seen), body = JSON.stringify({ email: newEmail() });
    const refused: [Signed | null, string][] = [
      [null, "unsigned"], [{ secret: "x".repeat(40) }, "bad_signature"], [{ secret: PREVIOUS }, "bad_signature"],
      [{ path: COMPLETE }, "bad_signature"], [{ body: "{}" }, "bad_signature"], [{ host: "other.example" }, "bad_signature"],
      [{ env: "production" }, "wrong_env"], [{ now: new Date(NOW.getTime() - 61_000) }, "stale"],
    ];
    for (const [signed] of refused) expect((await send(app, body, signed)).status).toBe(401);
    expect([seen, h.calls]).toEqual([refused.map(([, reason]) => `sign-up:start:${reason}`), []]);
    const jti = randomUUID().replaceAll("-", "");
    await sql("INSERT INTO connector_request_nonces (jti,expires_at) VALUES ('expired-nonce-00001',$1)", [new Date(NOW.getTime() - 1)]);
    const first = await send(app, body, { jti });
    expect([first.status, first.headers.get("cache-control"), await first.json()]).toEqual([200, "no-store", { accepted: true }]);
    expect([(await send(app, body, { jti })).status, seen.at(-1), h.gotrue.users.size]).toEqual([401, "sign-up:start:replayed", 1]);
    expect(await sql("SELECT jti FROM connector_request_nonces")).toEqual([{ jti }]);
    expect((await send(routes(h.worker, [], PREVIOUS), body, { secret: PREVIOUS })).status).toBe(200);
    // The Kelvin sign folds to an ASCII k, so it must be refused and never looked up.
    for (const bad of ["", "{}", "[]", ...[{ email: "no" }, { email: "\u212Aay@k.example" }, { email: newEmail(), tenantId: randomUUID() }]
      .map((v) => JSON.stringify(v))]) expect((await send(app, bad)).status, bad).toBe(400);
    for (const path of ["/internal/sign-up/other", "/internal/sign-up/", `${START}/x`, "/"])
      expect((await send(app, body, {}, path)).status, path).toBe(404);
    const complete = (sent: unknown) => send(app, JSON.stringify(sent), {}, COMPLETE), userId = randomUUID();
    for (const bad of [{ userId }, { userId: "me", email: newEmail() }, { userId, email: "no" }, { userId, email: newEmail(), tenantId: userId }])
      expect((await complete(bad)).status, JSON.stringify(bad)).toBe(400);
    // Both operations fold the address first, so the same person cannot be looked up as somebody else.
    const typed = newEmail(), known = h.gotrue.addUser(typed), users = h.gotrue.users.size;
    expect([(await send(app, JSON.stringify({ email: `  ${typed.toUpperCase()} ` }))).status, h.gotrue.users.size]).toEqual([200, users]);
    expect(await (await complete({ userId: known, email: ` ${typed.toUpperCase()}` })).json()).toEqual({ outcome: "created" });
    expect([(await send(routes(null), body)).status, (await app.request(`https://${HOST}${START}`)).status]).toEqual([404, 404]);
  });

  it("carries both operations over the port, and a failure is a bare 503", async () => {
    const h = harness(), seen: string[] = [], app = routes(h.worker, seen), email = newEmail();
    const port = createHttpSignUpPort({ workerUrl: `https://${HOST}`, env: "preview", secrets: { current: SECRET }, clock,
      fetch: (async (url: string, init: RequestInit) => app.request(url, init)) as unknown as typeof fetch });
    expect(await port.start({ email })).toEqual({ accepted: true });
    const userId = [...h.gotrue.users.keys()][0]!;
    expect([await port.complete({ userId, email }), await port.complete({ userId, email }), h.gotrue.claimOf(userId)])
      .toEqual([{ outcome: "created" }, { outcome: "exists" }, ownTenant(userId)]);
    const stranger = { userId: randomUUID(), email };
    await expect(port.complete(stranger)).rejects.toMatchObject({ name: "ConnectorUnavailable" });
    const res = await send(app, JSON.stringify(stranger), {}, COMPLETE);
    expect([res.status, await res.json(), seen]).toEqual([503,
      { error: { code: "Unavailable", message: "Sign-up is unavailable", details: {} } },
      Array(2).fill("SignUpFailed: Sign-up failed at user_changed")]);
  });
});
