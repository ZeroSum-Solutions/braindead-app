// business-profile.md BP-5..BP-7, BP-9, BP-12..BP-14 over HTTP as zs_runtime.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { businessProfileOutputSchema, businessProfileSchema } from "@zs/contracts";
import { api, expectErr, tokenOf } from "./api-test-kit.js";
import { call, createApiHarness, NOW, signedInMember, type ApiHarness, type MemberSetup } from "./helpers.js";
let h: ApiHarness; let staff: MemberSetup;
beforeAll(async () => { h = await createApiHarness(); staff = await signedInMember(h.database, h.fixture, h.a.tenantId, "staff"); });
afterAll(async () => { await h?.close(); });
const clock = { now: () => new Date(NOW) };
const client = async (m: MemberSetup) => api(h.app, await tokenOf(m, clock));

describe("/v1/business", () => {
  it("supports reads, CAS updates, replay, validation paths, /v1/me sync, staff 403, tenant B isolation", async () => {
    const [a, s, b] = await Promise.all([client(h.a), client(staff), client(h.b)]);
    for (const c of [a, s]) expect(businessProfileSchema.parse((await c.get("/v1/business")).body)).toMatchObject({
      displayName: "Tenant A", legalName: null, phoneE164: null, timeZone: null, currency: "USD", postalAddress: null, revision: 1,});
    const saved = businessProfileOutputSchema.parse((await a.put("/v1/business", {
      expectedRevision: 1, changes: { legalName: "Halden & Rowe Ltd", timeZone: "Europe/London", currency: "EUR" },})).body).result;
    expect(saved)
      .toMatchObject({ legalName: "Halden & Rowe Ltd", timeZone: "Europe/London", currency: "EUR", revision: 2, updatedAt: NOW });
    expect(businessProfileSchema.parse((await s.get("/v1/business")).body))
      .toMatchObject({ legalName: "Halden & Rowe Ltd", timeZone: "Europe/London", currency: "EUR", revision: 2 });
    expectErr(await a.put("/v1/business", { expectedRevision: 1, changes: { currency: "GBP" } }),
      409, "Conflict", { reason: "stale_revision", currentRevision: 2 });
    const phone = { expectedRevision: 2, changes: { phoneE164: "+442079460000" } };
    const p1 = await a.put("/v1/business", phone, { key: "k-phone" });
    expect(await a.put("/v1/business", phone, { key: "k-phone" })).toMatchObject({ status: 200, body: p1.body });
    expect(businessProfileSchema.parse((await a.get("/v1/business")).body)).toMatchObject({ phoneE164: "+442079460000", revision: 3 });
    expectErr(await s.put("/v1/business", { expectedRevision: 3, changes: { currency: "GBP" } }), 403, "Forbidden");
    for (const [changes, path] of [[{ timeZone: "Mars/Base" }, "changes.timeZone"], [{ currency: "XXZ" }, "changes.currency"],
    ] as const) expectErr(await a.put("/v1/business", { expectedRevision: 3, changes }), 400, "ValidationFailed", { issues: [{ path }] });
    expect([(await a.put("/v1/business", { expectedRevision: 3, changes: {} })).status,
      (await a.put("/v1/business", { expectedRevision: 3, changes: { currency: "GBP" } }, { key: null })).status]).toEqual([400, 400]);
    expect((await a.put("/v1/business", { expectedRevision: 3, changes: { displayName: "Halden & Rowe" } })).status).toBe(200);
    expect((await a.get("/v1/me?include=profile")).body).toMatchObject({ businessName: "Halden & Rowe" });
    const start = businessProfileSchema.parse((await a.get("/v1/business")).body);
    expect(start).toMatchObject({ description: null, services: [] });
    const descBody = {
      expectedRevision: start.revision, changes: { description: "Family studio since 1998.", services: ["Cuts", "Colour", "Styling"] },};
    const d1 = await a.put("/v1/business", descBody, { key: "k-desc" });
    expect(businessProfileOutputSchema.parse(d1.body).result).toMatchObject({
      description: "Family studio since 1998.", services: ["Cuts", "Colour", "Styling"], revision: start.revision + 1,});
    expect(await a.put("/v1/business", descBody, { key: "k-desc" })).toMatchObject({ status: 200, body: d1.body });
    expect(businessProfileSchema.parse((await s.get("/v1/business")).body))
      .toMatchObject({ description: "Family studio since 1998.", services: ["Cuts", "Colour", "Styling"], revision: start.revision + 1 });
    expect((await a.put("/v1/business", { expectedRevision: start.revision + 1, changes: { description: null, services: [] } })).status)
      .toBe(200);
    const cur = businessProfileSchema.parse((await a.get("/v1/business")).body);
    expect(cur).toMatchObject({ description: null, services: [] });
    for (const [changes, path] of [
      [{ description: "x".repeat(2001) }, "changes.description"], [{ description: "   " }, "changes.description"],
      [{ services: ["Cuts", "cuts"] }, "changes.services"],
      [{ services: Array.from({ length: 21 }, (_, i) => `Service ${i}`) }, "changes.services"],
    ] as const) expectErr(await a.put("/v1/business", { expectedRevision: cur.revision, changes }),
      400, "ValidationFailed", { issues: [{ path: expect.stringContaining(path) }] });
    expect((await s.put("/v1/business", { expectedRevision: cur.revision, changes: { description: "Nope." } })).status).toBe(403);
    expect(businessProfileSchema.parse((await b.get("/v1/business")).body))
      .toMatchObject({ displayName: "Tenant B", currency: "USD", description: null, services: [], revision: 1 });
    expect((await b.put("/v1/business", { expectedRevision: 1, changes: { currency: "CAD" } })).status).toBe(200);
    expect(businessProfileSchema.parse((await a.get("/v1/business")).body)).toEqual(cur);
    expect((await call(h.app, "GET", "/v1/business")).status).toBe(401);
  });
});
