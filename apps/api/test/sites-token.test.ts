// hub-access.md H-15 over HTTP: `sites:publish` token on its own site, check order, quota, body limit.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  siteOutputSchema, sitePreviewSchema, siteReleaseDetailSchema, siteReleaseListSchema,
  siteReleaseResponseSchema, siteSyncResponseSchema,
} from "@zs/contracts";
import { createMemorySiteStore, plainSiteCompiler } from "@zs/core";
import { appOnDatabase, call, createApiHarness, NOW, type ApiHarness } from "./helpers.js";
import { createSiteOps, expectErr, plainSpec } from "./setup/t11-helpers.js";

const BASE = "/automation/v1/sites";
const memory = createMemorySiteStore();
let h: ApiHarness;
let clockMs = Date.parse(NOW);
const clock = { now: () => new Date(clockMs) };
const { createSite, mint } = createSiteOps(() => h, memory, clock);
beforeAll(async () => { h = await createApiHarness({ clock, activepieces: {}, sites: { store: memory, compiler: plainSiteCompiler } }); });
afterAll(async () => { await h?.close(); });

const spec = (title: string) => plainSpec(title, [{ heading: "Hours", body: "Mon to Fri" }]);
const auth = (s: string) => ({ Authorization: `Bearer ${s}` });
const send = (s: string, method: string, path: string, opts: { body?: unknown; key?: string } = {}) => call(h.app, method, path, {
  headers: auth(s), ...(opts.body === undefined ? {} : { body: opts.body }), ...(opts.key ? { key: opts.key } : {}),
});
const relOf = (res: { body: unknown }) => siteReleaseResponseSchema.parse(res.body).result;

describe("a site token on its own site", () => {
  it("previews, publishes, replays, lists, reads, rolls back and syncs", async () => {
    const site = await createSite(h.a, "A shop");
    const { secret, revoke } = await mint(["sites:publish"], [site.id]);
    const got = await send(secret, "GET", `${BASE}/${site.id}`);
    expect([got.status, got.headers.get("cache-control")]).toEqual([200, "no-store"]);
    expect(siteOutputSchema.shape.result.parse(got.body)).toMatchObject({ id: site.id, currentReleaseId: null });
    const prev = sitePreviewSchema.parse((await send(secret, "POST", `${BASE}/${site.id}/preview`, { body: { spec: spec("One") } })).body);
    expect(prev.entryHtml).toContain("<h1>One</h1>");

    const key = randomUUID();
    const first = await send(secret, "POST", `${BASE}/${site.id}/releases`, { key, body: { spec: spec("One") } });
    expect(first.status).toBe(201);
    const v1 = relOf(first);
    expect(v1.release.digest).toBe(prev.digest);
    const again = await send(secret, "POST", `${BASE}/${site.id}/releases`, { key, body: { spec: spec("One") } });
    expect([again.status, relOf(again).release.id]).toEqual([201, v1.release.id]);
    expectErr(await send(secret, "POST", `${BASE}/${site.id}/releases`, { key, body: { spec: spec("Other") } }),
      409, "Conflict", "idempotency_key_reused");

    const v2 = relOf(await send(secret, "POST", `${BASE}/${site.id}/releases`,
      { key: randomUUID(), body: { spec: spec("Two"), expectedCurrentReleaseId: v1.release.id } }));
    expect(siteReleaseListSchema.parse((await send(secret, "GET", `${BASE}/${site.id}/releases`)).body).items.map((r) => r.id))
      .toEqual([v2.release.id, v1.release.id]);
    expect(siteReleaseDetailSchema.parse((await send(secret, "GET", `${BASE}/${site.id}/releases/${v1.release.id}`)).body).spec)
      .toEqual(spec("One"));
    expect((await send(secret, "POST", `${BASE}/${site.id}/releases/${v1.release.id}/activate`,
      { key: randomUUID(), body: { expectedCurrentReleaseId: v1.release.id } })).status).toBe(409);
    const back = await send(secret, "POST", `${BASE}/${site.id}/releases/${v1.release.id}/activate`,
      { key: randomUUID(), body: { expectedCurrentReleaseId: v2.release.id } });
    expect([back.status, relOf(back).site.currentReleaseId]).toEqual([200, v1.release.id]);
    expect(siteSyncResponseSchema.parse((await send(secret, "POST", `${BASE}/${site.id}/sync`)).body).edge).toBe("synced");
    await revoke();
  });

  it("denies cross-site releases, has no list/create, checks site before body/stream, caps body at 64 KiB", async () => {
    const [one, two, other] = [await createSite(h.a, "A1"), await createSite(h.a, "A2"), await createSite(h.b, "B")];
    const { secret, revoke } = await mint(["sites:publish"], [one.id, two.id]);
    const rel = relOf(await send(secret, "POST", `${BASE}/${two.id}/releases`, { key: randomUUID(), body: { spec: spec("Two") } })).release;
    const wrong = await send(secret, "GET", `${BASE}/${one.id}/releases/${rel.id}`);
    expect([wrong.status, wrong.body]).toEqual([404, (await send(secret, "GET", `${BASE}/${one.id}/releases/${randomUUID()}`)).body]);
    expect((await send(secret, "POST", `${BASE}/${one.id}/releases/${rel.id}/activate`,
      { key: randomUUID(), body: { expectedCurrentReleaseId: null } })).status).toBe(404);
    expect([(await send(secret, "GET", BASE)).status,
      (await send(secret, "POST", BASE, { key: randomUUID(), body: { name: "New" } })).status]).toEqual([404, 404]);

    const raw = (sid: string, body: string, type = "application/json", key: string | null = randomUUID()) =>
      h.app.request(`${BASE}/${sid}/releases`, {
        method: "POST", headers: { ...auth(secret), "Content-Type": type, ...(key ? { "Idempotency-Key": key } : {}) }, body,
      });
    for (const [id, b, type, k, st] of [
      [other.id, "{not json", "application/json", randomUUID(), 404],
      [other.id, JSON.stringify({ spec: { kind: "plain" } }), "application/json", randomUUID(), 404],
      [one.id, "{not json", "application/json", randomUUID(), 400],
      [one.id, JSON.stringify({ spec: spec("x") }), "text/plain", randomUUID(), 400],
      [one.id, JSON.stringify({ spec: spec("x"), extra: 1 }), "application/json", randomUUID(), 400],
      [one.id, JSON.stringify({ spec: spec("x") }), "application/json", null, 400],
    ] as const) expect((await raw(id, b, type, k)).status).toBe(st);
    const broken = (sid: string) => h.app.fetch(new Request(`http://hub.test${BASE}/${sid}/releases`, {
      method: "POST", headers: { ...auth(secret), "Content-Type": "application/json", "Idempotency-Key": randomUUID() },
      body: new ReadableStream<Uint8Array>({ pull(c) { c.error(new Error("connection reset")); } }), duplex: "half",
    } as RequestInit));
    expect([(await broken(other.id)).status, (await broken(one.id)).status]).toEqual([404, 400]);
    const big = JSON.stringify({ spec: spec("x"), pad: "a".repeat(70 * 1024) });
    expect((await raw(one.id, big)).status).toBe(413);
    await revoke();
    expect((await raw(one.id, big)).status).toBe(413);
  });

  it("enforces 30/min and 300/hr across two instances, actor-scoped keys, strict bodies, and MCP isolation", async () => {
    const [site, foreign] = [await createSite(h.a, "A shop"), await createSite(h.b, "B shop")];
    const [busy, calm] = [await mint(["sites:publish"], [site.id]), await mint(["sites:publish"], [site.id])];
    const second = appOnDatabase(h.database.db, { clock, sites: { store: memory, compiler: plainSiteCompiler } });
    const start = clockMs;
    try {
      for (let m = 0; m < 10; m += 1) {
        for (let n = 0; n < 30; n += 1) expect((await send(busy.secret, "GET", `${BASE}/${site.id}`)).status).toBe(200);
        expectErr(await call(second, "GET", `${BASE}/${site.id}`, { headers: auth(busy.secret) }), 429, "RateLimited");
        if (m === 0) expect((await send(calm.secret, "GET", `${BASE}/${site.id}`)).status).toBe(200);
        clockMs += 61_000;
      }
      const hourly = await send(busy.secret, "GET", `${BASE}/${site.id}`);
      expect([hourly.status, Number(hourly.headers.get("retry-after")) > 60]).toEqual([429, true]);
    } finally { clockMs = start; await busy.revoke(); }

    const key = randomUUID();
    const [first, body] = [await mint(["sites:publish"], [site.id]), { spec: spec("Same key") }];
    const r = [await send(first.secret, "POST", `${BASE}/${site.id}/releases`, { key, body }),
      await send(calm.secret, "POST", `${BASE}/${site.id}/releases`, { key, body }),
      await call(h.app, "POST", `/v1/sites/${site.id}/releases`, { token: h.a.token, key, body })];
    const ids = r.map((x) => relOf(x).release.id);
    expect([r.map((x) => x.status), new Set(ids).size]).toEqual([[201, 201, 201], 3]);
    expect(relOf(await send(first.secret, "POST", `${BASE}/${site.id}/releases`, { key, body })).release.id).toBe(ids[0]);
    expect((await send(first.secret, "POST", `${BASE}/${site.id}/preview`,
      { body: { spec: spec("x"), expectedCurrentReleaseId: null } })).status).toBe(400);
    expect((await send(first.secret, "POST", `${BASE}/${site.id}/preview`, { body: { spec: spec("x") } })).status).toBe(200);
    const bad = (id: string) => send(first.secret, "POST", `${BASE}/${site.id}/releases/${id}/activate`,
      { key: randomUUID(), body: { expectedCurrentReleaseId: ids[0], extra: true } });
    const ans = [await bad(ids[0]!), await bad(randomUUID()), await bad(foreign.id)];
    expect([ans.map((a) => a.status), new Set(ans.map((a) => JSON.stringify(a.body))).size]).toEqual([[400, 400, 400], 1]);

    const rpc = async (msg: unknown) => (await h.app.request("/mcp", {
      method: "POST",
      headers: { ...auth(first.secret), "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify(msg),
    })).json() as Promise<{ result: { tools?: { name: string }[]; content?: { text: string }[] } }>;
    expect((await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" })).result.tools!.map((t) => t.name).sort())
      .toEqual(["get_proposal", "whoami"]);
    const who = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "whoami", arguments: {} } });
    expect(JSON.parse(who.result.content![0]!.text))
      .toMatchObject({ tenantId: h.a.tenantId, siteIds: [site.id], scopes: ["sites:publish"] });
    await first.revoke();
    expect((await send(first.secret, "POST", `${BASE}/${site.id}/releases`, { key, body })).status).toBe(401);
    await calm.revoke();
  });
});
