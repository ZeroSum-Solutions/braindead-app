import { describe, expect, it } from "vitest";
import { ActionError, Conflict, IdempotencyConflict, NotFound, TenantDenied, uuidSchema } from "@zs/contracts";
import { derivedId, mapError } from "../src/index.js";

describe("derivedId & mapError", () => {
  it("derives deterministic distinct UUIDs", () => {
    const id = derivedId("tenant", "key", "booking");
    expect(uuidSchema.parse(id)).toBe(id);
    expect(derivedId("tenant", "key", "booking")).toBe(id);
    expect(derivedId("tenant", "key", "deal")).not.toBe(id);
    expect(derivedId("tenant", "keybooking")).not.toBe(id);
  });

  it("maps statuses, redacts pg text and allowlists conflict reasons", () => {
    const issue = { path: "a", message: "m" }, conflictMsg = "Request conflicts with the current state";
    expect(mapError(new ActionError("ValidationFailed", "Invalid request", { issues: [issue] })))
      .toEqual({ status: 400, body: { error: { code: "ValidationFailed", message: "Invalid request", details: { issues: [issue] } } } });
    expect([mapError(new TenantDenied()).status, mapError(new NotFound()).status]).toEqual([403, 404]);
    expect(mapError(new IdempotencyConflict()).body.error.details).toEqual({ reason: "idempotency_key_reused" });
    expect(mapError(new Conflict("db", { postgresCode: "23P01", constraint: "bookings_resource_occupied_excl" })))
      .toEqual({ status: 409, body: { error: { code: "Conflict", message: conflictMsg, details: { reason: "overlap" } } } });
    expect(mapError(new Conflict("stale", { reason: "stale_revision", currentRevision: 3 })).body.error.details)
      .toEqual({ reason: "stale_revision", currentRevision: 3 });
    expect(mapError(new Error("password=hunter2")))
      .toEqual({ status: 500, body: { error: { code: "Internal", message: "Internal error", details: {} } } });

    const pg = 'duplicate key value violates unique constraint "crm_contacts_pkey" Key (tenant_id, id)=(1a2b, 3c4d) already exists.';
    const errs = [
      new Conflict(pg, { postgresCode: "23505", constraint: "crm_contacts_pkey" }), new Conflict(pg, { reason: "id_in_use" }),
      new ActionError("ValidationFailed", pg), new NotFound(pg), new TenantDenied(pg), new IdempotencyConflict(pg),
    ];
    for (const e of errs) expect(JSON.stringify(mapError(e).body)).not.toMatch(/Key \(|tenant_id|crm_contacts_pkey|23505|duplicate key/);
    expect(mapError(errs[0]).body.error).toEqual({ code: "Conflict", message: conflictMsg, details: { reason: "concurrent_update" } });

    for (const reason of ["slot_unavailable", "overlap", "stale_revision", "id_in_use", "idempotency_key_reused",
      "binding_mismatch", "concurrent_update", "split_identity", "identity_mismatch", "last_owner", "member_exists"]) {
      expect(mapError(new Conflict("x", { reason })).body.error.details).toEqual({ reason });
    }
    for (const reason of ["Key (tenant_id)=(abc) exists", "constraint_crm_deals_pkey"]) {
      expect(mapError(new Conflict("x", { reason })).body.error.details).toEqual({ reason: "conflict" });
    }
  });
});
