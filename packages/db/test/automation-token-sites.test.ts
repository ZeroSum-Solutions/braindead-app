// hub-access.md H-14, H-13: automation token site allowlists.
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { denySql, expectCode, useTwoTenantDb, type DbRole } from "./helpers.js";

const NOW = "2026-11-11T12:00:00.000Z";
const t = useTwoTenantDb();
const site = async (r: DbRole) => {
  const id = randomUUID();
  await r.exec("INSERT INTO sites (tenant_id,id,name,created_at,updated_at) VALUES ($1,$2,'Site',$3,$3)", [r.id, id, NOW]); return id;
};
const TOK_SQL = "INSERT INTO automation_tokens (tenant_id,id,name,scopes,created_by,created_at,expires_at)"
  + " VALUES ($1,$2,'T',$3::automation_token_scope[],$4,$5,$6)";
const createToken = async (r: DbRole, scopes: string[], siteIds: string[], expires?: string | null) => {
  const id = randomUUID(), exp = expires === undefined ? (scopes.includes("sites:publish") ? "2026-12-11T12:00:00.000Z" : null) : expires;
  await r.run(async (tx) => {
    await tx.query(TOK_SQL, [r.id, id, scopes, randomUUID(), NOW, exp]);
    for (const sid of siteIds)
      await tx.query("INSERT INTO automation_token_sites (tenant_id,token_id,site_id) VALUES ($1,$2,$3)", [r.id, id, sid]);
  });
  return id;
};
const sitesOf = async (r: DbRole, id: string) => (await r.rows<{ site_id: string }>(
  "SELECT site_id FROM automation_token_sites WHERE tenant_id=$1 AND token_id=$2", [r.id, id])).map((x) => x.site_id);

it("enforces 1..10 sites, RLS, expiry, immutability, single revoke, and uncommitted-token refusal (H-14, H-13)", async () => {
  const sites = await Promise.all(Array.from({ length: 11 }, () => site(t.a)));
  const id = await createToken(t.a, ["sites:publish"], sites.slice(0, 2));
  expect([(await sitesOf(t.a, id)).sort(), await sitesOf(t.b, id)]).toEqual([sites.slice(0, 2).sort(), []]);
  for (const [scopes, list] of [[["sites:publish"], []], [["contacts:propose"], [sites[0]!]], [["sites:publish"], sites]])
    await expectCode(createToken(t.a, scopes!, list!), "23514");
  await expect(createToken(t.a, ["sites:publish"], sites.slice(0, 10))).resolves.toBeTruthy();
  await expectCode(createToken(t.a, ["sites:publish"], [await site(t.b)]), "23503");
  for (const exp of [null, "2026-11-11T20:00:00.000Z", "2028-01-01T00:00:00.000Z"])
    await expectCode(createToken(t.a, ["sites:publish"], [sites[0]!], exp), "23514");
  await expect(createToken(t.a, ["sites:publish"], [sites[0]!], "2026-12-11T12:00:00.000Z")).resolves.toBeTruthy();

  const [one, extra] = sites.slice(0, 2) as [string, string], tok = await createToken(t.a, ["sites:publish"], [one]);
  const add = "INSERT INTO automation_token_sites (tenant_id,token_id,site_id) VALUES ($1,$2,$3)";
  await denySql(t.a, "42501", [[add, [t.a.id, tok, extra]],
    ["UPDATE automation_token_sites SET site_id=$3 WHERE tenant_id=$1 AND token_id=$2", [t.a.id, tok, extra]],
    ["DELETE FROM automation_token_sites WHERE tenant_id=$1 AND token_id=$2", [t.a.id, tok]]]);
  await expectCode(t.s.exec(add, [t.a.id, tok, extra]), "42501");
  const uTok = (set: string) => `UPDATE automation_tokens SET ${set} WHERE tenant_id=$1 AND id=$2`;
  for (const set of ["revoked_at=revoked_at", `revoked_at='${NOW}', revoked_by='${randomUUID()}'`])
    await expectCode(t.a.run(async (tx) => {
      await tx.query(uTok(set), [t.a.id, tok]); await tx.query(add, [t.a.id, tok, extra]);
    }), "42501");
  expect(await sitesOf(t.a, tok)).toEqual([one]);
  const rev = () => t.a.exec(uTok("revoked_at=$3, revoked_by=$4"), [t.a.id, tok, NOW, randomUUID()]);
  await rev(); await expectCode(rev(), "42501");
  await expectCode(t.a.exec(uTok("revoked_at=NULL, revoked_by=NULL"), [t.a.id, tok]), "42501");
  const open = randomUUID();
  await t.admin(async (c) => {
    await c.query(TOK_SQL, [t.a.id, open, ["sites:publish"], randomUUID(), NOW, "2026-12-11T12:00:00.000Z"]);
    await expect(t.a.exec(add, [t.a.id, open, one])).rejects.toBeDefined();
  }, true);
});
