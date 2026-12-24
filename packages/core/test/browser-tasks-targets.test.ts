import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ActionError, Conflict, TenantDenied } from "@zs/contracts";
import { createTestDatabase } from "@zs/db/testing";
import { browserConfig, createBrowserSession, createMemoryArtifactStore, createRequestPolicy, FAKE_MODEL_PRICES } from "../src/index.js";
import { ATTEST, expectAll, openBase, rejection, uid } from "./edge-helpers.js";

const config = browserConfig({ stepPrice: 10, modelPrices: FAKE_MODEL_PRICES, stepMaxRequestBytes: 32_000, stepMaxOutputTokens: 300, allowLoopback: false });
const artifacts = createMemoryArtifactStore();
let base: ReturnType<typeof openBase>;

beforeAll(async () => { base = openBase(await createTestDatabase(), "2026-10-20T12:00:00.000Z"); });
afterAll(() => base?.close());

async function tenant() {
  const tenantId = uid();
  await base.service((tx) => tx.query("INSERT INTO tenants (tenant_id,name) VALUES ($1,'Clinic')", [tenantId]));
  const owner = (await base.addMember(tenantId, "owner")).userId, staff = (await base.addMember(tenantId, "staff")).userId;
  const sessionFor = (actorId: string) => createBrowserSession(base.deps(), { tenantId, actorId }, { config, artifacts });
  const secretRef = `browser/${tenantId}/supplier`;
  const target = { name: "Supplier portal", taskKind: "supplier_invoice_download" as const,
    allowedOrigins: ["https://portal.example"], allowedPaths: ["/invoices"], signInPath: "/login", enabled: true, attestation: ATTEST };
  const saved = await sessionFor(owner).saveTarget({ expectedRevision: 0, ...target, secretRef }, uid());
  const edit = (extra: Record<string, unknown>) => ({
    targetId: saved.result.id, expectedRevision: saved.result.revision, ...target, ...extra,
  });
  return { tenantId, owner, staff, o: sessionFor(owner), s: sessionFor(staff), secretRef, targetId: saved.result.id, edit };
}
const creds = (tenantId: string) => base.rows<{ target_id: string; secret_ref: string }>(
  "SELECT target_id, secret_ref FROM browser_credentials WHERE tenant_id=$1", [tenantId]);

describe("credential references on target save (BT-8)", () => {
  it("clears own credential and enforces revision, role and tenant isolation", async () => {
    const a = await tenant(), b = await tenant();
    expect(await creds(a.tenantId)).toHaveLength(1);
    await expectAll([
      () => a.o.saveTarget(a.edit({ expectedRevision: 0, secretRef: null }), uid()),
      () => a.o.saveTarget(a.edit({ expectedRevision: 7, secretRef: `browser/${a.tenantId}/other` }), uid()),
      () => b.o.saveTarget(a.edit({ secretRef: null }), uid()),
    ], Conflict);
    expect(await rejection(a.s.saveTarget(a.edit({ secretRef: null }), uid()))).toBeInstanceOf(TenantDenied);
    await expectAll([
      () => b.o.saveTarget(b.edit({ secretRef: a.secretRef }), uid()),
      () => createBrowserSession(base.deps(), { tenantId: a.tenantId, actorId: b.owner }, { config, artifacts })
        .saveTarget(a.edit({ secretRef: null }), uid()),
    ], ActionError);
    expect(await creds(a.tenantId)).toEqual([{ target_id: a.targetId, secret_ref: a.secretRef }]);
    expect((await a.o.saveTarget(a.edit({ secretRef: null }), uid())).result).toMatchObject({ hasCredentials: false, revision: 2 });
    expect(await creds(a.tenantId)).toEqual([]);
  });

  it("lets the runtime role delete only its own tenant's credential rows", async () => {
    const a = await tenant(), b = await tenant();
    const del = (t: string, victim: string) => base.database.db.tenant(t, async (tx) =>
      (await tx.query("DELETE FROM browser_credentials WHERE tenant_id=$1", [victim])).rowCount);
    expect([await del(b.tenantId, a.tenantId), (await creds(a.tenantId)).length,
      await del(a.tenantId, a.tenantId), await creds(a.tenantId)]).toEqual([0, 1, 1, []]);
  });
});

describe("canonical origins (BT-3)", () => {
  it("stores canonical origins and refuses duplicates differing only in form", async () => {
    const a = await tenant();
    const saved = await a.o.saveTarget(a.edit({ allowedOrigins: ["HTTPS://Portal.Example:443", "https://cdn.example:8443"] }), uid());
    expect(saved.result.allowedOrigins).toEqual(["https://portal.example", "https://cdn.example:8443"]);
    expect(await rejection(a.o.saveTarget(
      a.edit({ expectedRevision: 2, allowedOrigins: ["https://portal.example", "https://portal.example:443"] }), uid())))
      .toBeInstanceOf(ActionError);
  });

  const policy = createRequestPolicy({
    allowedOrigins: ["https://x.example:443", "HTTPS://Y.EXAMPLE"], allowedPaths: ["/invoices"], assetPaths: [], signInPath: "/login",
  });
  it.each([
    ["https://x.example/invoices", { allow: true }], ["https://x.example:443/invoices", { allow: true }],
    ["https://y.example/invoices", { allow: true }], ["https://x.example:8443/invoices", { allow: false, reason: "origin_denied" }],
    ["http://x.example/invoices", { allow: false, reason: "origin_denied" }],
  ])("policy check %s", (url, expected) => expect(policy.check({ method: "GET", url, resourceType: "document" })).toMatchObject(expected));

  it("drops unparseable origins instead of matching them loosely", () => {
    const bad = createRequestPolicy({
      allowedOrigins: ["not a url", "https://x.example/path"], allowedPaths: ["/"], assetPaths: [], signInPath: "/login",
    });
    expect(bad.check({ method: "GET", url: "https://x.example/", resourceType: "document" }))
      .toMatchObject({ allow: false, reason: "origin_denied" });
  });
});
