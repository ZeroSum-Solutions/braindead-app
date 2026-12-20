import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { expectAll, match, openTwoTenant, rejection, staleErr, uid } from "./edge-helpers.js";

const START = Date.parse("2026-10-23T09:00:00.000Z");
let env: Awaited<ReturnType<typeof openTwoTenant>>, owner: string, staff: string, ownerB: string;
const get = (a = owner, t = env.a) => env.session(a, t).getBusiness();
const upd = (a: string, rev: number, changes: Record<string, unknown>, k = uid(), t = env.a) =>
  env.session(a, t).updateBusiness({ expectedRevision: rev, changes } as never, k);
const tName = async (t: string) => (await env.one<{ name: string }>("SELECT name FROM tenants WHERE tenant_id=$1", [t])).name;

beforeAll(async () => {
  env = await openTwoTenant(START);
  const m = await env.members(); owner = m.owner.userId; staff = m.staff.userId; ownerB = m.ownerB.userId;
});
afterAll(() => env?.close());

describe("business profile (BP-1, BP-5..BP-9, BP-12..BP-14)", () => {
  it("reads default, saves subsets with factMarks, replays, clears, renames tenant and handles services", async () => {
    const def = { displayName: "Tenant A", legalName: null, phoneE164: null, timeZone: null, currency: "USD",
      postalAddress: null, description: null, services: [], revision: 1 };
    await match(get(), def); await match(get(staff), def);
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
    const bp = await env.one<{ updated_by: string }>("SELECT updated_by FROM business_profiles WHERE tenant_id=$1", [env.a]);
    expect([await get(staff), bp.updated_by]).toEqual([saved.result, owner]);
    const k1 = uid(), f1 = await upd(owner, 2, { legalName: "Halden Rowe Limited" }, k1);
    expect([await upd(owner, 2, { legalName: "Halden Rowe Limited" }, k1), f1.result.revision, (await get()).revision]).toEqual([f1, 3, 3]);
    await staleErr(upd(owner, 1, { currency: "GBP" }), 3);
    await match(get(), { currency: "EUR", revision: 3 });
    expect((await upd(owner, 3, { legalName: null, phoneE164: null, timeZone: null, postalAddress: null })).result)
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
    const k2 = uid(), f2 = await upd(owner, 7, { description: "Second wording." }, k2);
    const evQ = "SELECT count(*) AS n FROM outbox o JOIN actions a ON a.tenant_id=o.tenant_id AND a.id=o.action_id"
      + " WHERE o.tenant_id=$1 AND a.idempotency_key=$2";
    expect([await env.count(evQ, [env.a, k2]), await upd(owner, 7, { description: "Second wording." }, k2),
      await env.count(evQ, [env.a, k2])]).toEqual([1, f2, 1]);
    const k3 = uid(), old = await upd(owner, 8, { legalName: "Old Wording Ltd" }, k3);
    await env.service((tx) => tx.query(
      "UPDATE actions SET result=result-'description'-'services' WHERE tenant_id=$1 AND idempotency_key=$2", [env.a, k3]));
    const rp = await upd(owner, 8, { legalName: "Old Wording Ltd" }, k3);
    expect([rp.actionId, rp.result]).toEqual([old.actionId, expect.objectContaining({ description: null, services: [] })]);
    expect((await upd(owner, 9, { description: null })).result).toMatchObject({ description: null, services: ds.result.services });
    expect((await upd(owner, 10, { services: [] })).result).toMatchObject({ description: null, services: [] });
  });

  it.each([
    ["null displayName", { displayName: null }, undefined], ["null currency", { currency: null }, undefined],
    ["invalid timeZone", { timeZone: "Mars/Base" }, "changes.timeZone"], ["invalid currency", { currency: "XXZ" }, "changes.currency"],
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
    await expectAll([() => upd(staff, a.revision, { currency: "GBP" }), () => upd(staff, a.revision, { description: "Hijacked" }),
      () => get(owner, env.b), () => upd(owner, 1, { currency: "GBP" }, uid(), env.b)], "TenantDenied");
    expect((await upd(ownerB, 1, { description: "Tenant B only.", services: ["Only B"] }, uid(), env.b)).result)
      .toMatchObject({ description: "Tenant B only.", services: ["Only B"] });
    expect([await get(staff), await get(),
      await env.cnt("actions", "tenant_id=$1 AND action_type='business.profile.update'", [env.b])]).toEqual([a, a, 1]);
  });
});
