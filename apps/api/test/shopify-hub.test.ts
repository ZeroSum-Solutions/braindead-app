import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { asService } from "@zs/db";
import { createShopifyHub } from "../src/connections/shopify-hub.js";
import { createSupabaseAuthAdmin, type SupabaseAuthAdmin } from "../src/supabase-auth-admin.js";
import { tenantIdForKey } from "../src/tenant-create.js";
import { FAKE_REF, FAKE_SERVICE_KEY, fakeGoTrue } from "./fake-gotrue.js";
import { clock, oc, useDb } from "./setup/t11-helpers.js";

const getDb = useDb(undefined, 60_000);
type Counted = "findUser" | "createUser" | "setTenantClaim";
function harness(failAt: number | null) {
  const [gotrue, calls, steps] = [fakeGoTrue(), [] as Counted[], [] as string[]];
  const real = createSupabaseAuthAdmin({ projectRef: FAKE_REF, serviceKey: FAKE_SERVICE_KEY, fetch: gotrue.fetch });
  const step = <A extends unknown[], R>(name: Counted, fn: (...a: A) => Promise<R>) => async (...a: A): Promise<R> => {
    calls.push(name);
    if (calls.length === failAt) throw new Error(`injected failure at call ${calls.length} (${name})`);
    return fn(...a);
  };
  const auth: SupabaseAuthAdmin = {
    ...real, findUser: step("findUser", real.findUser.bind(real)),
    createUser: step("createUser", real.createUser.bind(real)), setTenantClaim: step("setTenantClaim", real.setTenantClaim.bind(real)),
  };
  const hub = createShopifyHub({
    pool: getDb().servicePool, auth, clock, signInUrl: "https://hub.example.test/auth/confirm",
    generateId: randomUUID, report: (ev) => steps.push(ev.step),
  });
  return { gotrue, calls, hub, steps };
}
const stateOf = (key: string) => asService(getDb().servicePool, async (tx) => ({
  tenants: (await tx.query("SELECT name FROM tenants WHERE tenant_id=$1", [tenantIdForKey(key)])).rowCount,
  members: (await tx.query<{ email: string; role: string }>("SELECT email, role::text AS role FROM tenant_members WHERE tenant_id=$1",
    [tenantIdForKey(key)])).rows,
}));
const input = (key: string) => ({ key, name: "Halden Rowe", ownerEmail: `Owner@${key}.example.test` });

describe("createHub failure injection (C-21, C-27)", () => {
  it("creates idempotently on free tier, retries every auth failure, and refuses email_has_hub", async () => {
    const [key, { gotrue, hub, calls }] = ["shopify-1000", harness(null)];
    const ok = { kind: "ok", tenantId: tenantIdForKey(key), name: "Halden Rowe" };
    expect(await hub.createHub(input(key))).toMatchObject(ok);
    const before = calls.length;
    const plan = await asService(getDb().servicePool, (tx) =>
      tx.query("SELECT free_tier FROM tenant_plans WHERE tenant_id=$1", [tenantIdForKey(key)]));
    expect([calls.filter((c) => c === "createUser").length, await hub.createHub(input(key)), calls.slice(before).includes("createUser"),
      [...gotrue.users.values()].length, await stateOf(key), plan.rows]).toEqual([
      1, oc(ok), false, 1, { tenants: 1, members: [{ email: `owner@${key}.example.test`, role: "owner" }] }, [{ free_tier: true }]]);

    const total = harness(null);
    await total.hub.createHub(input("shopify-2000"));
    expect(total.calls.length).toBeGreaterThanOrEqual(4);
    for (let failAt = 1; failAt <= total.calls.length; failAt++) {
      const [k, run] = [`shopify-3${String(failAt).padStart(3, "0")}`, harness(failAt)];
      expect([await run.hub.createHub(input(k)), run.steps.length, await run.hub.createHub(input(k))], `call ${failAt}`)
        .toEqual([{ kind: "failed" }, 1, oc({ kind: "ok", tenantId: tenantIdForKey(k), name: "Halden Rowe" })]);
      const users = [...run.gotrue.users.values()];
      expect([users.length, run.calls.filter((c) => c === "createUser").length, users[0]!.app_metadata.tenant_id, await stateOf(k)])
        .toEqual([1, run.calls[failAt - 1] === "createUser" ? 2 : 1, tenantIdForKey(k),
          { tenants: 1, members: [{ email: `owner@${k}.example.test`, role: "owner" }] }]);
    }

    await harness(null).hub.createHub(input("shopify-4000"));
    const second = harness(null);
    second.gotrue.addUser("owner@shopify-4000.example.test", { tenant_id: tenantIdForKey("shopify-4000") });
    expect([await second.hub.createHub({ key: "shopify-4001", name: "Other", ownerEmail: "owner@shopify-4000.example.test" }),
      second.calls.includes("createUser"), await stateOf("shopify-4001")])
      .toEqual([{ kind: "email_has_hub" }, false, { tenants: 0, members: [] }]);
  });
});
