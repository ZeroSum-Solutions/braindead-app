// data-export.md over HTTP: POST /v1/exports and its file pages, owners only, never cached.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EXPORT_FILES, exportPageSchema, exportStartOutputSchema } from "@zs/contracts";
import { api, expectErr, tokenOf } from "./api-test-kit.js";
import { createApiHarness, NOW, signedInMember, type ApiHarness } from "./helpers.js";

let h: ApiHarness, now = Date.parse(NOW);
const clock = { now: () => new Date(now) };
beforeAll(async () => { h = await createApiHarness({ clock }); });
afterAll(async () => { await h?.close(); });

describe("/v1/exports", () => {
  it("exports one tenant's records to its owner, uncached, and refuses everyone else", async () => {
    const a = api(h.app, h.a.token), b = api(h.app, h.b.token);
    for (const [who, email] of [[a, "linnea@haldenrowe.example"], [b, "other@example.test"]] as const)
      expect((await who.post("/v1/crm/contacts", { displayName: "Linnea", email })).status).toBe(201);
    const key = randomUUID(), started = await a.post("/v1/exports", undefined, { key }), start = exportStartOutputSchema.parse(started.body);
    expect([started.status, started.headers.get("cache-control"), start.result.rows.contacts]).toEqual([201, "no-store", 1]);
    expect((await a.post("/v1/exports", undefined, { key })).body).toEqual(started.body);
    const path = (file: string, id = start.actionId) => `/v1/exports/${id}/files/${file}`;
    for (const file of EXPORT_FILES) {
      const res = await a.get(path(file)), page = exportPageSchema.parse(res.body);
      expect([res.status, res.headers.get("cache-control"), page.file, page.nextAfter]).toEqual([200, "no-store", file, null]);
      expect(JSON.stringify(page)).not.toContain("other@example.test");
      if (file === "contacts") expect(page.items.map((r) => r.email)).toEqual(["linnea@haldenrowe.example"]);
    }
    expect(exportPageSchema.parse((await a.get(`${path("contacts")}?after=ffffffff-ffff-4fff-bfff-ffffffffffff`)).body).items).toEqual([]);

    const staff = api(h.app, (await signedInMember(h.database, h.fixture, h.a.tenantId, "staff")).token);
    const outsider = api(h.app, (await signedInMember(h.database, h.fixture, h.a.tenantId, "owner", { membership: false })).token);
    for (const who of [staff, outsider]) {
      expectErr(await who.post("/v1/exports"), 403, "Forbidden");
      expectErr(await who.get(path("contacts")), 403, "Forbidden");
    }
    const second = api(h.app, (await signedInMember(h.database, h.fixture, h.a.tenantId, "owner")).token);
    for (const res of [await b.get(path("contacts")), await second.get(path("contacts")), await a.get(path("contacts", randomUUID()))]) {
      expectErr(res, 404, "NotFound"); expect(res.headers.get("cache-control")).toBe("no-store");
    }
    expect((await h.app.request(path("contacts"))).status).toBe(401);
    expectErr(await a.post("/v1/exports", undefined, { key: null }), 400, "ValidationFailed");
    for (const bad of [path("outbox"), path("contacts", "nope"), `${path("contacts")}?after=nope`, `${path("contacts")}?limit=9`])
      expectErr(await a.get(bad), 400, "ValidationFailed");
  });

  it("answers 409 with a reason once the export expired or the day's starts are used up", async () => {
    const b = api(h.app, h.b.token), { actionId } = exportStartOutputSchema.parse((await b.post("/v1/exports")).body);
    for (let i = 0; i < 4; i += 1) expect((await b.post("/v1/exports")).status).toBe(201);
    expectErr(await b.post("/v1/exports"), 409, "Conflict", { reason: "export_limit" });
    now += 3_600_000;
    try {
      const later = api(h.app, await tokenOf(h.b, clock));
      expectErr(await later.get(`/v1/exports/${actionId}/files/deals`), 409, "Conflict", { reason: "export_expired" });
    } finally { now -= 3_600_000; }
  });
});
