// B05: GET /v1/actions and GET /v1/actions/:id — owners only, one tenant's rows, redacted.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { actionLogEntrySchema, actionLogPageSchema } from "@zs/contracts";
import { api, expectErr } from "./api-test-kit.js";
import { createApiHarness, signedInMember, type ApiHarness } from "./helpers.js";
let h: ApiHarness;
beforeAll(async () => { h = await createApiHarness(); });
afterAll(async () => { await h?.close(); });

describe("GET /v1/actions", () => {
  it("lists own tenant actions redacted, opens receipt, isolates tenant B, refuses staff", async () => {
    const email = "linnea.halden@haldenrowe.example";
    const [a, b] = [api(h.app, h.a.token), api(h.app, h.b.token)];
    expect((await a.post("/v1/crm/contacts", { displayName: "Linnea Halden", email })).status).toBe(201);
    const list = await a.get("/v1/actions?limit=10");
    const item = actionLogPageSchema.parse(list.body).items[0]!;
    expect([list.status, JSON.stringify(list.body).includes(email), JSON.stringify(list.body).includes("Linnea")])
      .toEqual([200, false, false]);
    expect(item).toMatchObject({ actor: { kind: "person", memberId: h.a.memberId, role: "owner" }, target: { type: "contact" } });
    expect(actionLogEntrySchema.parse((await a.get(`/v1/actions/${item.id}`)).body)).toEqual(item);
    expect([actionLogPageSchema.parse((await b.get("/v1/actions")).body).items.some((i) => i.id === item.id),
      (await b.get(`/v1/actions/${item.id}`)).status]).toEqual([false, 404]);
    const staff = api(h.app, (await signedInMember(h.database, h.fixture, h.a.tenantId, "staff")).token);
    for (const p of ["/v1/actions", "/v1/actions?limit=9999", `/v1/actions/${randomUUID()}`])
      expectErr(await staff.get(p), 403, "Forbidden");
  });
});
