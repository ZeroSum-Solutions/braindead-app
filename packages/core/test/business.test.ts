// Business profile (BP-5..BP-9, BP-12..BP-14) under the runtime role.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { expectErr, openTwoTenant, rejection } from "./edge-helpers.js";

const START = Date.parse("2026-10-23T09:00:00.000Z");
let env: Awaited<ReturnType<typeof openTwoTenant>>, owner: string, staff: string, ownerB: string;
const get = (a = owner, t = env.a) => env.session(a, t).getBusiness();
const upd = (a: string, rev: number, changes: Record<string, unknown>, k = randomUUID(), t = env.a) =>
  env.session(a, t).updateBusiness({ expectedRevision: rev, changes } as never, k);
const tName = async (t: string) => (await env.rows<{ name: string }>("SELECT name FROM tenants WHERE tenant_id=$1", [t]))[0]!.name;

beforeAll(async () => {
  env = await openTwoTenant(START);
  owner = (await env.addMember(env.a, "owner")).userId;
  staff = (await env.addMember(env.a, "staff")).userId;
  ownerB = (await env.addMember(env.b, "owner")).userId;
});
afterAll(() => env?.close());

describe("business profile (BP-1, BP-5..BP-9, BP-12..BP-14)", () => {
  it("reads default, saves subsets with factMarks, replays, clears, renames tenant and handles services", async () => {
    const def = { displayName: "Tenant A", legalName: null, phoneE164: null, timeZone: null, currency: "USD",
      postalAddress: null, description: null, services: [], revision: 1 };
    expect(await get()).toMatchObject(def); expect(await get(staff)).toMatchObject(def);
    expect(Object.keys(await get(staff)).sort()).toEqual(["currency", "description", "displayName", "factMarks", "hours",
      "legalName", "phoneE164", "policies", "postalAddress", "revision", "services", "timeZone", "tone", "updatedAt"]);

    env.clk.now = START + 1_000;
    const saved = await upd(owner, 1, {
      legalName: "Halden & Rowe Ltd", timeZone: "Europe/London", currency: "EUR", phoneE164: "+442079460000",
      postalAddress: { line1: "1 High St", city: "London", postalCode: "N1 9GU", country: "GB" },
    });
    expect(saved.result).toEqual({
      displayName: "Tenant A", legalName: "Halden & Rowe Ltd", phoneE164: "+442079460000", timeZone: "Europe/London",
      currency: "EUR", description: null, services: [], hours: null, tone: null, policies: [],
      postalAddress: { line1: "1 High St", city: "London", postalCode: "N1 9GU", country: "GB" },
      factMarks: { timeZone: { setBy: expect.any(String), setAt: new Date(env.clk.now).toISOString(), revision: 2 } },
      revision: 2, updatedAt: new Date(env.clk.now).toISOString(),
    });
    expect(await get(staff)).toEqual(saved.result);
    const [bp] = await env.rows<{ updated_by: string }>("SELECT updated_by FROM business_profiles WHERE tenant_id=$1", [env.a]);
    expect(bp!.updated_by).toBe(owner);

    const k1 = randomUUID(), f1 = await upd(owner, 2, { legalName: "Halden Rowe Limited" }, k1);
    expect(await upd(owner, 2, { legalName: "Halden Rowe Limited" }, k1)).toEqual(f1);
    expect([f1.result.revision, (await get()).revision]).toEqual([3, 3]);
    await expect(upd(owner, 1, { currency: "GBP" }))
      .rejects.toMatchObject({ code: "Conflict", details: { reason: "stale_revision", currentRevision: 3 } });
    expect(await get()).toMatchObject({ currency: "EUR", revision: 3 });

    const clr = await upd(owner, 3, { legalName: null, phoneE164: null, timeZone: null, postalAddress: null });
    expect(clr.result)
      .toMatchObject({ legalName: null, phoneE164: null, timeZone: null, postalAddress: null, currency: "EUR", revision: 4 });
    expect((await upd(owner, 4, { displayName: "  Halden & Rowe  " })).result).toMatchObject({ displayName: "Halden & Rowe", revision: 5 });
    expect([await tName(env.a), (await env.session(owner).me({ profile: true })).businessName, await tName(env.b)])
      .toEqual(["Halden & Rowe", "Halden & Rowe", "Tenant B"]);
    await upd(owner, 5, { currency: "USD" }); expect(await tName(env.a)).toBe("Halden & Rowe");

    const ds = await upd(owner, 6, {
      description: "  Fine jewelry since 1952.  ", services: [" Repairs ", "Resizing", "Bridal consultation"],
    });
    expect(ds.result).toMatchObject({ description: "Fine jewelry since 1952.", services: ["Repairs", "Resizing", "Bridal consultation"] });
    expect(await get(staff)).toEqual(ds.result);
    const k2 = randomUUID(), f2 = await upd(owner, 7, { description: "Second wording." }, k2);
    const evQ = "SELECT count(*) AS n FROM outbox o JOIN actions a ON a.tenant_id=o.tenant_id AND a.id=o.action_id"
      + " WHERE o.tenant_id=$1 AND a.idempotency_key=$2";
    expect(await env.count(evQ, [env.a, k2])).toBe(1);
    expect(await upd(owner, 7, { description: "Second wording." }, k2)).toEqual(f2);
    expect(await env.count(evQ, [env.a, k2])).toBe(1);

    const k3 = randomUUID(), old = await upd(owner, 8, { legalName: "Old Wording Ltd" }, k3);
    await env.service((tx) => tx.query(
      "UPDATE actions SET result=result-'description'-'services' WHERE tenant_id=$1 AND idempotency_key=$2", [env.a, k3]));
    const rp = await upd(owner, 8, { legalName: "Old Wording Ltd" }, k3);
    expect([rp.actionId, rp.result]).toEqual([old.actionId, expect.objectContaining({ description: null, services: [] })]);
    const c1 = await upd(owner, 9, { description: null });
    expect(c1.result).toMatchObject({ description: null, services: ds.result.services });
    expect((await upd(owner, 10, { services: [] })).result).toMatchObject({ description: null, services: [] });
  });

  it.each([
    ["null displayName", { displayName: null }, undefined], ["null currency", { currency: null }, undefined],
    ["invalid timeZone", { timeZone: "Mars/Base" }, "changes.timeZone"],
    ["invalid currency", { currency: "XXZ" }, "changes.currency"],
    ["duplicate service", { services: ["Repairs", "repairs"] }, "changes.services"],
    ["too many services", { services: Array.from({ length: 21 }, (_, i) => `S${i}`) }, undefined],
    ["blank description", { description: "   " }, "changes.description"],
  ])("refuses %s without changing revision", async (_l, changes, path) => {
    const before = await get(), err = await rejection(upd(owner, before.revision, changes));
    expect(err).toMatchObject(path ? { code: "ValidationFailed", details: { issues: [{ path }] } } : { code: "ValidationFailed" });
    expect(await get()).toEqual(before);
  });

  it("refuses staff writes and isolates tenant B from tenant A", async () => {
    const a = await get(), b = await get(ownerB, env.b);
    expect(b).toMatchObject({ displayName: "Tenant B", description: null, services: [], revision: 1 });
    expect(b).not.toEqual(a);
    await expectErr(upd(staff, a.revision, { currency: "GBP" }), "TenantDenied");
    await expectErr(upd(staff, a.revision, { description: "Hijacked" }), "TenantDenied");
    await expectErr(get(owner, env.b), "TenantDenied");
    await expectErr(upd(owner, 1, { currency: "GBP" }, randomUUID(), env.b), "TenantDenied");
    expect((await upd(ownerB, 1, { description: "Tenant B only.", services: ["Only B"] }, randomUUID(), env.b)).result)
      .toMatchObject({ description: "Tenant B only.", services: ["Only B"] });
    expect([await get(staff), await get()]).toEqual([a, a]);
    const q = "SELECT count(*) AS n FROM actions WHERE tenant_id=$1 AND action_type='business.profile.update'";
    expect(await env.count(q, [env.b])).toBe(1);
  });
});
