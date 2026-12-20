import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  siteOutputSchema, sitePreviewSchema, siteReleaseDetailSchema, siteReleaseListSchema,
  siteReleaseResponseSchema, siteSyncResponseSchema,
} from "@zs/contracts";
import { createMemorySiteStore, plainSiteCompiler } from "@zs/core";
import {
  appOnDatabase, authHdr, call, createSiteOps, expectErr, manualClock, NOW, oc, plainSpec, useHarness,
} from "./setup/t11-helpers.js";

const [BASE, memory, mc] = ["/automation/v1/sites", createMemorySiteStore(), manualClock(NOW)];
const getH = useHarness({ clock: mc.clock, activepieces: {}, sites: { store: memory, compiler: plainSiteCompiler } });
const { createSite, mint } = createSiteOps(getH, memory, mc.clock);
const spec = (title: string) => plainSpec(title, [{ heading: "Hours", body: "Mon to Fri" }]);
const send = (s: string, method: string, path: string, opts: { body?: unknown; key?: string } = {}) =>
  call(getH().app, method, path, {
    headers: authHdr(s), ...(opts.body === undefined ? {} : { body: opts.body }), ...(opts.key ? { key: opts.key } : {}),
  });
const relOf = (res: { body: unknown }) => siteReleaseResponseSchema.parse(res.body).result;

describe("sites:publish token (H-15)", () => {
  it("previews, publishes, replays, lists, reads, rolls back, syncs, denies cross-site & checks body/stream/64KiB", async () => {
    const h = getH();
    const [site, two, other] = [await createSite(h.a, "A shop"), await createSite(h.a, "A2"), await createSite(h.b, "B")];
    const { secret, revoke } = await mint(["sites:publish"], [site.id, two.id]);
    const got = await send(secret, "GET", `${BASE}/${site.id}`);
    const prev = sitePreviewSchema.parse((await send(secret, "POST", `${BASE}/${site.id}/preview`, { body: { spec: spec("One") } })).body);
    expect([got.status, got.headers.get("cache-control"), siteOutputSchema.shape.result.parse(got.body),
      prev.entryHtml!.includes("<h1>One</h1>")]).toEqual([200, "no-store", oc({ id: site.id, currentReleaseId: null }), true]);

    const [key, pRel] = [randomUUID(), `${BASE}/${site.id}/releases`];
    const first = await send(secret, "POST", pRel, { key, body: { spec: spec("One") } });
    const [v1, again] = [relOf(first), await send(secret, "POST", pRel, { key, body: { spec: spec("One") } })];
    expect([first.status, v1.release.digest, again.status, relOf(again).release.id]).toEqual([201, prev.digest, 201, v1.release.id]);
    expectErr(await send(secret, "POST", pRel, { key, body: { spec: spec("Other") } }), 409, "Conflict", "idempotency_key_reused");

    const v2 = relOf(await send(secret, "POST", pRel,
      { key: randomUUID(), body: { spec: spec("Two"), expectedCurrentReleaseId: v1.release.id } }));
    const stale = await send(secret, "POST", `${pRel}/${v1.release.id}/activate`,
      { key: randomUUID(), body: { expectedCurrentReleaseId: v1.release.id } });
    const back = await send(secret, "POST", `${pRel}/${v1.release.id}/activate`,
      { key: randomUUID(), body: { expectedCurrentReleaseId: v2.release.id } });
    expect([siteReleaseListSchema.parse((await send(secret, "GET", pRel)).body).items.map((r) => r.id),
      siteReleaseDetailSchema.parse((await send(secret, "GET", `${pRel}/${v1.release.id}`)).body).spec,
      stale.status, back.status, relOf(back).site.currentReleaseId,
      siteSyncResponseSchema.parse((await send(secret, "POST", `${BASE}/${site.id}/sync`)).body).edge])
      .toEqual([[v2.release.id, v1.release.id], spec("One"), 409, 200, v1.release.id, "synced"]);

    const rel = relOf(await send(secret, "POST", `${BASE}/${two.id}/releases`, { key: randomUUID(), body: { spec: spec("Two") } })).release;
    const wrong = await send(secret, "GET", `${pRel}/${rel.id}`);
    expect([wrong.status, wrong.body,
      (await send(secret, "POST", `${pRel}/${rel.id}/activate`,
        { key: randomUUID(), body: { expectedCurrentReleaseId: v1.release.id } })).status,
      (await send(secret, "GET", BASE)).status, (await send(secret, "POST", BASE, { key: randomUUID(), body: { name: "New" } })).status])
      .toEqual([404, (await send(secret, "GET", `${pRel}/${randomUUID()}`)).body, 404, 404, 404]);

    const raw = (sid: string, body: string, type = "application/json", k: string | null = randomUUID()) =>
      h.app.request(`${BASE}/${sid}/releases`, { method: "POST",
        headers: { ...authHdr(secret), "Content-Type": type, ...(k ? { "Idempotency-Key": k } : {}) }, body });
    for (const [id, b, type, k, st] of [
      [other.id, "{not json", "application/json", randomUUID(), 404],
      [other.id, JSON.stringify({ spec: { kind: "plain" } }), "application/json", randomUUID(), 404],
      [site.id, "{not json", "application/json", randomUUID(), 400],
      [site.id, JSON.stringify({ spec: spec("x") }), "text/plain", randomUUID(), 400],
      [site.id, JSON.stringify({ spec: spec("x"), extra: 1 }), "application/json", randomUUID(), 400],
      [site.id, JSON.stringify({ spec: spec("x") }), "application/json", null, 400],
    ] as const) expect((await raw(id, b, type, k)).status).toBe(st);
    const broken = (sid: string) => h.app.fetch(new Request(`http://hub.test${BASE}/${sid}/releases`, {
      method: "POST", headers: { ...authHdr(secret), "Content-Type": "application/json", "Idempotency-Key": randomUUID() },
      body: new ReadableStream<Uint8Array>({ pull(c) { c.error(new Error("connection reset")); } }), duplex: "half",
    } as RequestInit));
    const big = JSON.stringify({ spec: spec("x"), pad: "a".repeat(70 * 1024) });
    expect([(await broken(other.id)).status, (await broken(site.id)).status, (await raw(site.id, big)).status]).toEqual([404, 400, 413]);
    await revoke();
    expect((await raw(site.id, big)).status).toBe(413);
  });

  it("enforces 30/min and 300/hr across two instances, actor-scoped keys, strict bodies, and MCP isolation", async () => {
    const h = getH();
    const [site, foreign] = [await createSite(h.a, "A shop"), await createSite(h.b, "B shop")];
    const [busy, calm, second, start] = [await mint(["sites:publish"], [site.id]), await mint(["sites:publish"], [site.id]),
      appOnDatabase(h.database.db, { clock: mc.clock, sites: { store: memory, compiler: plainSiteCompiler } }), mc.now()];
    try {
      for (let m = 0; m < 10; m += 1) {
        for (let n = 0; n < 30; n += 1) expect((await send(busy.secret, "GET", `${BASE}/${site.id}`)).status).toBe(200);
        expectErr(await call(second, "GET", `${BASE}/${site.id}`, { headers: authHdr(busy.secret) }), 429, "RateLimited");
        if (m === 0) expect((await send(calm.secret, "GET", `${BASE}/${site.id}`)).status).toBe(200);
        mc.advance(61_000);
      }
      const hourly = await send(busy.secret, "GET", `${BASE}/${site.id}`);
      expect([hourly.status, Number(hourly.headers.get("retry-after")) > 60]).toEqual([429, true]);
    } finally { mc.set(start); await busy.revoke(); }

    const [key, first, body, pRel] = [randomUUID(), await mint(["sites:publish"], [site.id]),
      { spec: spec("Same key") }, `${BASE}/${site.id}/releases`];
    const r = [await send(first.secret, "POST", pRel, { key, body }), await send(calm.secret, "POST", pRel, { key, body }),
      await call(h.app, "POST", `/v1/sites/${site.id}/releases`, { token: h.a.token, key, body })];
    const ids = r.map((x) => relOf(x).release.id);
    const bad = (id: string) => send(first.secret, "POST", `${pRel}/${id}/activate`,
      { key: randomUUID(), body: { expectedCurrentReleaseId: ids[0], extra: true } });
    const ans = [await bad(ids[0]!), await bad(randomUUID()), await bad(foreign.id)];
    expect([r.map((x) => x.status), new Set(ids).size, relOf(await send(first.secret, "POST", pRel, { key, body })).release.id,
      (await send(first.secret, "POST", `${BASE}/${site.id}/preview`,
        { body: { spec: spec("x"), expectedCurrentReleaseId: null } })).status,
      (await send(first.secret, "POST", `${BASE}/${site.id}/preview`, { body: { spec: spec("x") } })).status,
      ans.map((a) => a.status), new Set(ans.map((a) => JSON.stringify(a.body))).size])
      .toEqual([[201, 201, 201], 3, ids[0], 400, 200, [400, 400, 400], 1]);

    const rpc = async (msg: unknown) => (await h.app.request("/mcp", {
      method: "POST", body: JSON.stringify(msg),
      headers: { ...authHdr(first.secret), "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    })).json() as Promise<{ result: { tools?: { name: string }[]; content?: { text: string }[] } }>;
    const who = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "whoami", arguments: {} } });
    expect([(await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" })).result.tools!.map((t) => t.name).sort(),
      JSON.parse(who.result.content![0]!.text)]).toEqual([["get_proposal", "whoami"],
      oc({ tenantId: h.a.tenantId, siteIds: [site.id], scopes: ["sites:publish"] })]);
    await first.revoke();
    expect((await send(first.secret, "POST", pRel, { key, body })).status).toBe(401);
    await calm.revoke();
  });
});
