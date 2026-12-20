// business-profile.md BP-4..BP-19: business profile rules in the demo adapter.
import { describe, expect, it } from "vitest";
import { businessProfileSchema } from "@zs/contracts";
import { DEMO_BUSINESS } from "../src/lib/api/demo/seed";
import { demoKit, expectFails } from "./dashboard-kit";

const NOW = new Date("2026-10-23T10:00:00.000Z");

describe("demo adapter: business profile", () => {
  it("tracks defaults, fact marks, partial updates, clearing, staff 403, idempotency, CAS, and validation", async () => {
    const { api, key } = demoKit(NOW);
    expect(businessProfileSchema.parse(await api.getBusiness())).toEqual({
      displayName: DEMO_BUSINESS, legalName: null, phoneE164: null, timeZone: null, currency: "USD", postalAddress: null,
      description: null, services: [], hours: null, tone: null, policies: [], factMarks: {}, revision: 1, updatedAt: NOW.toISOString(),
    });
    const hours = { mon: { open: "09:00", close: "17:00" }, tue: null, wed: null, thu: null, fri: null, sat: null, sun: null };
    const first = businessProfileSchema.parse(await api.updateBusiness({ expectedRevision: 1,
      changes: { hours, tone: "Warm and plain.", policies: [{ title: "Cancellation", text: "24 hours' notice." }] } }, key()));
    const mark = { setBy: expect.any(String), setAt: NOW.toISOString(), revision: 2 }, later = { ...mark, revision: 3 };
    const second = businessProfileSchema.parse(await api.updateBusiness({ expectedRevision: 2, changes: {
      tone: null, policies: [{ title: "Cancellation", text: "24 hours' notice." }, { title: "Deposits", text: "Half up front." }],
    } }, key()));
    expect([first.factMarks, first.policies, second.factMarks, second.policies[0], second.policies[1]]).toEqual([
      { hours: mark, tone: mark, policies: mark }, [{ title: "Cancellation", text: "24 hours' notice.", ...mark }],
      { hours: mark, tone: later, policies: later }, first.policies[0], expect.objectContaining({ title: "Deposits", revision: 3 })]);

    const d = demoKit(NOW);
    const saved = await d.api.updateBusiness({ expectedRevision: 1, changes: { legalName: "Halden & Rowe Ltd", timeZone: "Europe/London",
      currency: "EUR", phoneE164: "+442079460000", description: "Fine jewelry.", services: ["Repairs", "Resizing"] } }, d.key());
    expect([await d.api.getBusiness(), saved.displayName, saved.revision]).toEqual([saved, DEMO_BUSINESS, 2]);
    expect(await d.api.updateBusiness({ expectedRevision: 2, changes: { phoneE164: null, description: null } }, d.key())).toMatchObject({
      phoneE164: null, description: null, legalName: "Halden & Rowe Ltd", services: ["Repairs", "Resizing"], revision: 3,
    });
    expect([(await d.api.updateBusiness({ expectedRevision: 3, changes: { services: [] } }, d.key())).services,
      (await demoKit(NOW).api.getBusiness()).displayName]).toEqual([[], DEMO_BUSINESS]);

    const g = demoKit(NOW), opts = g.key(), req = { expectedRevision: 1, changes: { currency: "EUR" } };
    const f1 = await g.api.updateBusiness(req, opts);
    expect([await g.api.updateBusiness(req, opts), (await g.api.getBusiness()).revision]).toEqual([f1, 2]);
    const fresh = demoKit(NOW); fresh.api.editBusinessElsewhere();
    const bad = demoKit(NOW);
    g.api.actAs("staff");
    await expectFails([
      [g.api.updateBusiness({ expectedRevision: 1, changes: { currency: "GBP" } }, opts), { kind: "forbidden", status: 403 }],
      [g.api.updateBusiness(req, opts), { kind: "forbidden", status: 403 }],
      [g.api.updateBusiness({ expectedRevision: 2, changes: { currency: "GBP" } }, g.key()), { kind: "forbidden", status: 403 }],
      [fresh.api.updateBusiness({ expectedRevision: 1, changes: { currency: "GBP" } }, key()),
        { kind: "conflict", reason: "stale_revision", details: { currentRevision: 2 } }],
      ...[{ services: ["Repairs", "repairs"] }, { services: Array.from({ length: 21 }, (_, i) => `S${i}`) },
        { description: "x".repeat(2001) }].map((c): [Promise<unknown>, Record<string, unknown>] =>
        [bad.api.updateBusiness({ expectedRevision: 1, changes: c }, key()), { kind: "validation" }]),
      ...([[{ currency: "CUC" }, "changes.currency"], [{ timeZone: "Mars/Base" }, "changes.timeZone"],
        [{ currency: "XXZ" }, "changes.currency"], [{ phoneE164: "020 7946 0000" }, "changes.phoneE164"]] as const)
        .map(([c, path]): [Promise<unknown>, Record<string, unknown>] =>
          [bad.api.updateBusiness({ expectedRevision: 1, changes: c } as never, key()),
            { kind: "validation", details: { issues: [{ path }] } }]),
    ]);
    g.api.actAs("owner");
    await expectFails([[g.api.updateBusiness({ expectedRevision: 1, changes: { currency: "GBP" } }, opts),
      { reason: "idempotency_key_reused" }]]);
    expect([(await g.api.getBusiness()).revision, (await fresh.api.getBusiness()).currency, (await bad.api.getBusiness()).revision])
      .toEqual([2, "USD", 1]);
  });
});
