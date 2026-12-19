import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  apiErrorBodySchema, meResponseSchema, memberListSchema, memberOutputSchema,
  permissionSchema, removeMemberOutputSchema, roleCan,
} from "@zs/contracts";
import { endAuthSession, startAuthSession } from "@zs/db/testing";
import { call, createApiHarness, signedInMember, tokenFor, type ApiHarness } from "./helpers.js";

let h: ApiHarness;
beforeAll(async () => { h = await createApiHarness(); });
afterAll(async () => { await h?.close(); });

const staffOf = (tId: string) => signedInMember(h.database, h.fixture, tId, "staff");
const newTenant = (name: string) => h.fixture.service(async (tx) => {
  const id = randomUUID(); await tx.query("INSERT INTO tenants (tenant_id,name) VALUES ($1,$2)", [id, name]); return id;
});
const errOf = (r: { body: unknown }) => apiErrorBodySchema.parse(r.body).error;
const get = (p: string, tok: string) => call(h.app, "GET", p, { token: tok });
const invite = (tok: string, email: string, role: "owner" | "staff" = "staff", key = randomUUID()) =>
  call(h.app, "POST", "/v1/members", { token: tok, key, body: { email, role } });
const setRole = (tok: string, id: string, role: "owner" | "staff") =>
  call(h.app, "POST", `/v1/members/${id}/role`, { token: tok, key: randomUUID(), body: { role } });
const del = (tok: string, id: string) => call(h.app, "DELETE", `/v1/members/${id}`, { token: tok, key: randomUUID() });
const mkContact = (tok: string, email: string, key: string = randomUUID()) =>
  call(h.app, "POST", "/v1/crm/contacts", { token: tok, key, body: { displayName: "Ada", email } });
const listOf = async (tok: string) => memberListSchema.parse((await get("/v1/members", tok)).body).items;
const expect403 = (r: { status: number; body: unknown }) => expect([r.status, errOf(r).code]).toEqual([403, "Forbidden"]);
const expectEnded = (r: { status: number; body: unknown }) => {
  expect(r.status).toBe(401); expect(errOf(r)).toMatchObject({ code: "Unauthorized", message: "Session has ended" });
};

describe("role permissions", () => {
  it("gives owners all permissions, staff subset, and serves /v1/me shapes per tenant", async () => {
    expect(permissionSchema.options.filter((p) => roleCan("staff", p))).toEqual(["calendar", "customers", "inbox.drafts"]);
    for (const p of permissionSchema.options) expect(roleCan("owner", p)).toBe(true);
    const staff = await staffOf(h.a.tenantId);
    expect(Object.keys((await get("/v1/me", h.a.token)).body as object).sort())
      .toEqual(["memberId", "permissions", "role", "tenantId", "userId"]);
    expect(meResponseSchema.parse((await get("/v1/me?include=profile", h.a.token)).body)).toEqual({
      tenantId: h.a.tenantId, userId: h.a.actorId, memberId: h.a.memberId, role: "owner",
      permissions: [
        "calendar", "customers", "inbox.drafts", "members", "billing", "plan", "publish",
        "intake", "approve", "reports", "integrations", "agents", "business", "enrich", "outreach",
      ],
      businessName: "Tenant A", email: h.a.email,
    });
    expect(meResponseSchema.parse((await get("/v1/me?include=profile", staff.token)).body)).toMatchObject({
      memberId: staff.memberId, role: "staff", permissions: ["calendar", "customers", "inbox.drafts"],
      businessName: "Tenant A", email: staff.email,
    });
    expect(meResponseSchema.parse((await get("/v1/me?include=profile", h.b.token)).body))
      .toMatchObject({ tenantId: h.b.tenantId, businessName: "Tenant B", email: h.b.email });
  });

  it("lets staff work CRM and calendar while refusing all member ops and escalations", async () => {
    const staff = await staffOf(h.a.tenantId);
    for (const p of ["/v1/crm/contacts", "/v1/crm/deals", "/v1/crm/pipelines", "/v1/booking/bookings", "/v1/booking/resources"])
      expect((await get(p, staff.token)).status, p).toBe(200);
    expect((await mkContact(staff.token, `${randomUUID()}@example.com`)).status).toBe(201);
    expect((await call(h.app, "POST", "/v1/booking/bookings", {
      token: staff.token, key: randomUUID(), body: { resourceId: h.a.resourceId, startsAt: "2026-10-19T14:00:00.000Z" },
    })).status).toBe(201);
    for (const r of [
      await get("/v1/members", staff.token), await invite(staff.token, `${randomUUID()}@example.com`),
      await invite(staff.token, `${randomUUID()}@example.com`, "owner"),
      await setRole(staff.token, staff.memberId, "owner"), await setRole(staff.token, h.a.memberId, "staff"),
      await del(staff.token, h.a.memberId), await del(staff.token, staff.memberId),
    ]) expect403(r);
    const items = await listOf(h.a.token);
    expect(items.find((m) => m.id === staff.memberId)).toMatchObject({ role: "staff", status: "active" });
    expect(items.find((m) => m.id === h.a.memberId)).toMatchObject({ role: "owner", status: "active" });
    const acts = await h.database.pool.query(
      "SELECT 1 FROM actions WHERE tenant_id=$1 AND actor_id=$2 AND action_type LIKE 'member.%'", [h.a.tenantId, staff.actorId]);
    expect(acts.rowCount).toBe(0);
  });
});

describe("owner member management", () => {
  it("invites, replays, rejects duplicate, lists, promotes, removes, and isolates tenants", async () => {
    const email = `New.Hire+${randomUUID().slice(0, 6)}@Example.com`, key = randomUUID();
    const inv = await invite(h.a.token, email, "staff", key);
    expect(inv.status).toBe(201);
    const out = memberOutputSchema.parse(inv.body), rec = out.result;
    expect(rec).toMatchObject({ tenantId: h.a.tenantId, email: email.toLowerCase(), role: "staff", status: "invited", userId: null });
    const rep = await invite(h.a.token, email, "staff", key);
    expect([rep.status, memberOutputSchema.parse(rep.body)]).toEqual([201, out]);
    const dup = await invite(h.a.token, email.toUpperCase());
    expect([dup.status, errOf(dup).details]).toEqual([409, { reason: "member_exists" }]);

    const list = await listOf(h.a.token);
    expect([list.map((m) => m.id).includes(rec.id), list.every((m) => m.tenantId === h.a.tenantId)]).toEqual([true, true]);
    expect(memberOutputSchema.parse((await setRole(h.a.token, rec.id, "owner")).body).result)
      .toMatchObject({ id: rec.id, role: "owner" });
    expect(removeMemberOutputSchema.parse((await del(h.a.token, rec.id)).body).result).toEqual({ id: rec.id, removed: true });
    expect((await listOf(h.a.token)).map((m) => m.id)).not.toContain(rec.id);

    const staffB = await staffOf(h.b.tenantId);
    for (const r of [
      await setRole(h.a.token, staffB.memberId, "owner"), await del(h.a.token, staffB.memberId),
      await setRole(h.a.token, randomUUID(), "owner"),
    ]) expect403(r);
    expect((await listOf(h.a.token)).map((m) => m.id)).not.toContain(staffB.memberId);
    expect((await listOf(h.b.token)).map((m) => m.id).sort()).toEqual([h.b.memberId, staffB.memberId].sort());
  });

  it("protects last active owner and serializes concurrent demotions and 'members' key locks", async () => {
    const soloId = await newTenant("Solo"), owner = await signedInMember(h.database, h.fixture, soloId, "owner");
    expect((await invite(owner.token, `${randomUUID()}@example.com`, "owner")).status).toBe(201);
    for (const r of [await setRole(owner.token, owner.memberId, "staff"), await del(owner.token, owner.memberId)])
      expect([r.status, errOf(r).details]).toEqual([409, { reason: "last_owner" }]);
    const second = await signedInMember(h.database, h.fixture, soloId, "owner");
    expect((await setRole(owner.token, owner.memberId, "staff")).status).toBe(200);
    expect403(await get("/v1/members", owner.token));
    expect403(await invite(owner.token, `${randomUUID()}@example.com`));
    expect((await get("/v1/crm/contacts", owner.token)).status).toBe(200);
    expect((await del(second.token, owner.memberId)).status).toBe(200);

    const pairId = await newTenant("Pair");
    const [o1, o2] = await Promise.all([
      signedInMember(h.database, h.fixture, pairId, "owner"),
      signedInMember(h.database, h.fixture, pairId, "owner"),
    ]);
    const res = await Promise.all([setRole(o1.token, o2.memberId, "staff"), setRole(o2.token, o1.memberId, "staff")]);
    expect(res.map((r) => r.status).sort()).toEqual([200, 403]);
    expect((await h.database.pool.query("SELECT 1 FROM tenant_members WHERE tenant_id=$1 AND role='owner'", [pairId])).rowCount).toBe(1);

    for (let round = 0; round < 5; round += 1) {
      const kOwner = await signedInMember(h.database, h.fixture, await newTenant("Keys"), "owner");
      const rs = await Promise.all([0, 1, 2].map(() => mkContact(kOwner.token, "keys@example.com", "members")));
      expect(rs.map((r) => r.status), `round ${round}`).toEqual([201, 201, 201]);
    }
  });
});

describe("membership and session checks on every request", () => {
  it("refuses removed members (incl. replay), unjoined/invited users, wrong tenant claims, and dead sessions", async () => {
    const staff = await staffOf(h.a.tenantId), key = randomUUID(), email = `${randomUUID()}@example.com`;
    expect((await mkContact(staff.token, email, key)).status).toBe(201);
    expect((await del(h.a.token, staff.memberId)).status).toBe(200);
    for (const r of [
      await get("/v1/crm/contacts", staff.token), await get("/v1/me", staff.token), await mkContact(staff.token, email, key),
    ])
      expect403(r);

    const stranger = await signedInMember(h.database, h.fixture, h.a.tenantId, "staff", { membership: false });
    expect403(await get("/v1/crm/contacts", stranger.token));
    expect((await invite(h.a.token, stranger.email)).status).toBe(201);
    expect403(await get("/v1/crm/contacts", stranger.token));

    const wrong = await tokenFor({ ...h.a, tenantId: h.b.tenantId });
    expect403(await get("/v1/crm/contacts", wrong)); expect403(await get("/v1/me", wrong));

    const s = await staffOf(h.a.tenantId), other = await staffOf(h.a.tenantId);
    const laptop = await tokenFor({ ...s, sessionId: await startAuthSession(h.database.pool, s.actorId) });
    expect((await get("/v1/crm/contacts", s.token)).status).toBe(200);
    await endAuthSession(h.database.pool, s.sessionId);
    expectEnded(await get("/v1/crm/contacts", s.token));
    expectEnded(await mkContact(s.token, `${randomUUID()}@example.com`));
    expect((await get("/v1/me", laptop)).status).toBe(200);
    expect((await mkContact(laptop, `${randomUUID()}@example.com`)).status).toBe(201);
    const fresh = await tokenFor({ ...s, sessionId: await startAuthSession(h.database.pool, s.actorId) });
    expect((await get("/v1/crm/contacts", fresh)).status).toBe(200);
    expectEnded(await get("/v1/crm/contacts", s.token));

    const expired = await startAuthSession(h.database.pool, s.actorId, { notAfter: new Date("2026-10-19T07:59:59.000Z") });
    const later = await startAuthSession(h.database.pool, s.actorId, { notAfter: new Date("2026-10-19T08:00:01.000Z") });
    expect((await get("/v1/me", await tokenFor({ ...s, sessionId: later }))).status).toBe(200);
    for (const sid of [expired, randomUUID(), other.sessionId]) expectEnded(await get("/v1/me", await tokenFor({ ...s, sessionId: sid })));
    for (const [col, val] of [["banned_until", "2026-10-20T00:00:00Z"], ["deleted_at", "2026-10-19T07:00:00Z"]] as const) {
      const u = await staffOf(h.a.tenantId);
      await h.database.pool.query(`UPDATE auth.users SET ${col} = $2 WHERE id = $1`, [u.actorId, val]);
      expectEnded(await get("/v1/me", u.token));
    }
  });
});
