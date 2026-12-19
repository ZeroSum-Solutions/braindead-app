// Creator identity X-8..X-15, X-35, H-13..H-15: `sites:publish` tokens act only on named sites.
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import {
  automationTokenWithSecretSchema, automationWhoAmISchema, siteOutputSchema, siteReleaseListSchema,
  siteReleaseResponseSchema, type AutomationScope, type SiteObjectStore,
} from "@zs/contracts";
import { createMemorySiteStore, plainSiteCompiler } from "@zs/core";
import type { ScopedDatabase, Transaction } from "@zs/db";
import { appOnDatabase, call, NOW, type MemberSetup, type TenantSetup } from "./helpers.js";
import { errOf, useApi } from "./helpers-t09.js";
const [BASE, ME, memory] = ["/automation/v1/sites", "/integrations/activepieces/v1/me", createMemorySiteStore()];
const store: SiteObjectStore = memory; let clockMs = Date.parse(NOW);
const clock = { now: () => new Date(clockMs) };
const api = useApi({ clock, activepieces: {}, sites: { store, compiler: plainSiteCompiler } });
const minted: { owner: MemberSetup; id: string }[] = [];
const revoke = (owner: MemberSetup, id: string) =>
  call(api.h.app, "POST", `/v1/integrations/activepieces/tokens/${id}/revoke`, { token: owner.token, key: randomUUID(), body: {} });
afterEach(async () => { clockMs = Date.parse(NOW); for (const { owner, id } of minted.splice(0)) await revoke(owner, id); });
const spec = (title: string) => ({ kind: "plain", title, sections: [{ heading: "Hours", body: "Mon to Fri" }] });
const mkSite = async (t: TenantSetup, name: string) => {
  const r = await call(api.h.app, "POST", "/v1/sites", { token: t.token, key: randomUUID(), body: { name } });
  expect(r.status).toBe(201); return siteOutputSchema.parse(r.body).result;
};
const ownerPub = async (t: TenantSetup, sid: string, title: string) => {
  const r = await call(api.h.app, "POST", `/v1/sites/${sid}/releases`, { token: t.token, key: randomUUID(), body: { spec: spec(title) } });
  expect(r.status).toBe(201); return siteReleaseResponseSchema.parse(r.body).result.release;
};
async function mint(owner: MemberSetup, scopes: AutomationScope[], siteIds: string[] = [], extra: { expiresInDays?: number } = {}) {
  const r = await call(api.h.app, "POST", "/v1/integrations/activepieces/tokens", { token: owner.token, key: randomUUID(),
    body: { name: "Site agent", scopes, ...(siteIds.length ? { siteIds } : {}), ...extra } });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  const c = automationTokenWithSecretSchema.parse(r.body); minted.push({ owner, id: c.token.id }); return c;
}
const tok = (secret: string, m: string, p: string, body?: unknown, key?: string, app = api.h.app) => call(app, m, p, {
  headers: { Authorization: `Bearer ${secret}` }, ...(body === undefined ? {} : { body }), ...(key ? { key } : {}) });
const pub = (secret: string, sid: string, title: string, extra: Record<string, unknown> = {}) =>
  tok(secret, "POST", `${BASE}/${sid}/releases`, { spec: spec(title), ...extra }, randomUUID());
const rels = async (t: TenantSetup, sid: string) =>
  siteReleaseListSchema.parse((await call(api.h.app, "GET", `/v1/sites/${sid}/releases`, { token: t.token })).body).items;
const site = async (t: TenantSetup, sid: string) =>
  siteOutputSchema.shape.result.parse((await call(api.h.app, "GET", `/v1/sites/${sid}`, { token: t.token })).body);
const keys = (t: TenantSetup) => memory.keys().filter((k) => k.startsWith(`t/${t.tenantId}/`)).sort();
const rec = () => {
  const sqls: string[] = [];
  const wrap = (tx: Transaction): Transaction => ({
    query: ((sql: string, p?: unknown[]) => { sqls.push(sql); return tx.query(sql as never, p as never); }) as Transaction["query"] });
  const db: ScopedDatabase = { ...api.h.database.db,
    tenant: (id, w, o) => api.h.database.db.tenant(id, (tx) => w(wrap(tx)), o),
    withoutTenant: (w, o) => api.h.database.db.withoutTenant((tx) => w(wrap(tx)), o) };
  return { sqls, app: appOnDatabase(db, { clock, sites: { store, compiler: plainSiteCompiler } }) };
};
describe("site token boundary (X-8..X-15, X-35, H-13)", () => {
  it("X-8..X-12: blocks foreign/unnamed sites and hostile spec overrides", async () => {
    const { a: ha, b: hb } = api.h;
    const [a, b, biz] = await Promise.all([mkSite(ha, "A shop"), mkSite(hb, "B shop"), mkSite(ha, "A biz")]);
    const [cur, relB, live] = await Promise.all([ownerPub(ha, a.id, "A live"), ownerPub(hb, b.id, "B live"), ownerPub(ha, biz.id, "Live")]);
    const { secret } = await mint(ha, ["sites:publish"], [a.id]);
    const [kb, rb, sb, ka, sbiz] = [keys(hb), await rels(hb, b.id), await site(hb, b.id), keys(ha), await site(ha, biz.id)];
    const [fg, unk] = [await tok(secret, "GET", `${BASE}/${b.id}`), await tok(secret, "GET", `${BASE}/${randomUUID()}`)];
    expect([fg.status, unk.status, fg.body, (await tok(secret, "GET", `${BASE}/${a.id}`)).status]).toEqual([404, 404, unk.body, 200]);
    for (const p of [`${BASE}/${b.id}/releases`, `${BASE}/${b.id}/releases/${randomUUID()}`])
      expect((await tok(secret, "GET", p)).body).toEqual(unk.body);
    expect([(await pub(secret, b.id, "Stolen")).status, (await pub(secret, b.id, "Stolen")).body, keys(hb),
      await rels(hb, b.id), await site(hb, b.id)]).toEqual([404, (await pub(secret, randomUUID(), "Stolen")).body, kb, rb, sb]);
    const act = (rid: string, exp: string | null) =>
      tok(secret, "POST", `${BASE}/${a.id}/releases/${rid}/activate`, { expectedCurrentReleaseId: exp }, randomUUID());
    const [af, au, st] = [await act(relB.id, cur.id), await act(randomUUID(), cur.id), await act(relB.id, null)];
    expect([af.status, au.status, af.body, st.status, st.body]).toEqual([404, 404, au.body, 409, (await act(randomUUID(), null)).body]);
    expect([await site(ha, a.id), await site(hb, b.id)]).toMatchObject([{ currentReleaseId: cur.id }, { currentReleaseId: relB.id }]);
    const ans = await Promise.all([pub(secret, biz.id, "X"),
      tok(secret, "POST", `${BASE}/${biz.id}/releases/${live.id}/activate`, { expectedCurrentReleaseId: live.id }, randomUUID()),
      tok(secret, "POST", `${BASE}/${biz.id}/preview`, { spec: spec("X") }), tok(secret, "POST", `${BASE}/${biz.id}/sync`),
      tok(secret, "GET", `${BASE}/${biz.id}`), tok(secret, "GET", `${BASE}/${biz.id}/releases`)]);
    expect([ans.map((r) => r.status), ans[3]!.body, await site(ha, biz.id), (await rels(ha, biz.id)).length, keys(ha)])
      .toEqual([[404, 404, 404, 404, 404, 404], (await tok(secret, "POST", `${BASE}/${randomUUID()}/sync`)).body, sbiz, 1, ka]);
    const [hostB, fresh] = ["https://b-shop.example.com", await mkSite(ha, "A clean")];
    const { secret: s2 } = await mint(ha, ["sites:publish"], [fresh.id]);
    for (const extra of [{ tenantId: hb.tenantId }, { origin: hostB }, { trackBase: hostB }, { signup: `${hostB}/join` }]) {
      const r = await tok(s2, "POST", `${BASE}/${fresh.id}/releases`, { spec: { ...spec("Bad"), ...extra } }, randomUUID());
      const pv = await tok(s2, "POST", `${BASE}/${fresh.id}/preview`, { spec: { ...spec("Bad"), ...extra } });
      expect([r.status, errOf(r).code, pv.status]).toEqual([400, "ValidationFailed", 400]);
    }
    expect([(await pub(s2, fresh.id, "Bad", { tenantId: hb.tenantId })).status, await rels(ha, fresh.id), keys(ha),
      (await site(ha, fresh.id)).currentReleaseId, (await pub(s2, fresh.id, "Clean")).status]).toEqual([400, [], ka, null, 201]);
  });
  it("X-13..X-15, X-35, H-13: revoked/expired/unscoped/tampered tokens, /v1 denial, and /me", async () => {
    const { a: ha, b: hb } = api.h;
    const [a, a2, b] = await Promise.all([mkSite(ha, "A1"), mkSite(ha, "A2"), mkSite(hb, "B")]);
    const [rev, exp, other, reader] = await Promise.all([
      mint(ha, ["sites:publish"], [a.id, a2.id]), mint(ha, ["sites:publish"], [a.id], { expiresInDays: 1 }),
      mint(hb, ["sites:publish"], [b.id], { expiresInDays: 365 }), mint(ha, ["contacts:read"])]);
    expect([(await tok(rev.secret, "GET", `${BASE}/${a.id}`)).status, (await revoke(ha, rev.token.id)).status]).toEqual([200, 200]);
    const rRev = await tok(rev.secret, "GET", `${BASE}/${a.id}`);
    expect([rRev.status, (await pub(rev.secret, a.id, "R")).status, (await tok(other.secret, "GET", `${BASE}/${b.id}`)).status])
      .toEqual([401, 401, 200]);
    expect((await tok(exp.secret, "GET", `${BASE}/${a.id}`)).status).toBe(200);
    clockMs += 2 * 24 * 3600_000;
    const rExp = await tok(exp.secret, "GET", `${BASE}/${a.id}`);
    expect([rExp.status, rExp.body, (await pub(exp.secret, a.id, "E")).status, (await tok(other.secret, "GET", `${BASE}/${b.id}`)).status])
      .toEqual([401, rRev.body, 401, 200]);
    clockMs = Date.parse(NOW);
    for (const [m, p, body] of [["GET", `/v1/sites/${a.id}`], ["GET", "/v1/sites"],
      ["POST", `/v1/sites/${a.id}/releases`, { spec: spec("S") }]] as const)
      expect((await tok(exp.secret, m, p, body, m === "POST" ? randomUUID() : undefined)).status).toBe(401);
    const [s1, rel, bodies] = [rec(), randomUUID(), [] as string[]];
    for (const sid of [a.id, b.id, randomUUID(), "not-a-uuid"]) {
      for (const [m, p, body] of [["GET", `${BASE}/${sid}`], ["POST", `${BASE}/${sid}/preview`, { spec: spec("x") }],
        ["GET", `${BASE}/${sid}/releases`], ["POST", `${BASE}/${sid}/releases`, { spec: spec("x") }],
        ["GET", `${BASE}/${sid}/releases/${rel}`], ["POST", `${BASE}/${sid}/sync`],
        ["POST", `${BASE}/${sid}/releases/${rel}/activate`, { expectedCurrentReleaseId: null }]] as const) {
        const r = await tok(reader.secret, m, p, body, m === "POST" && body ? randomUUID() : undefined, s1.app);
        expect([r.status, errOf(r).code], `${m} ${p}`).toEqual([403, "Forbidden"]); bodies.push(JSON.stringify(r.body));
      }
    }
    expect([new Set(bodies).size, s1.sqls.filter((s) => /\b(sites|site_releases|site_pointers|site_hosts)\b/i.test(s)),
      s1.sqls.some((s) => /automation_tokens/i.test(s))]).toEqual([1, [], true]);
    const bytes = Buffer.from(exp.secret.slice("zsap1_".length), "base64url");
    Buffer.from(hb.tenantId.replaceAll("-", ""), "hex").copy(bytes, 0);
    const [tampered, s2] = [`zsap1_${bytes.toString("base64url")}`, rec()];
    for (const [m, p, body] of [["GET", `${BASE}/${a.id}`], ["POST", `${BASE}/${a.id}/releases`, { spec: spec("x") }],
      ["POST", `${BASE}/${a.id}/sync`]] as const) expect((await tok(tampered, m, p, body, undefined, s2.app)).status).toBe(401);
    expect([tampered !== exp.secret, (await call(s2.app, "GET", `${BASE}/${a.id}`)).status, s2.sqls, await rels(ha, a.id)])
      .toEqual([true, 401, [], []]);
    const pub2 = await mint(ha, ["sites:publish"], [a.id, a2.id]);
    const me = automationWhoAmISchema.parse((await tok(pub2.secret, "GET", ME)).body);
    expect([me, [...me.siteIds].sort(), JSON.stringify(me).includes(b.id), JSON.stringify(me).includes(hb.tenantId),
      automationWhoAmISchema.parse((await tok(reader.secret, "GET", ME)).body),
      automationWhoAmISchema.parse((await tok(other.secret, "GET", ME)).body)]).toMatchObject([
      { tenantId: ha.tenantId, tokenId: pub2.token.id, scopes: ["sites:publish"] }, [a.id, a2.id].sort(), false, false,
      { tenantId: ha.tenantId, siteIds: [] }, { tenantId: hb.tenantId, siteIds: [b.id] },
    ]);
  });
});
