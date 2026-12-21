// image-port.md IM-1, IM-2, IM-15, IM-23: media_assets & image_variants state machine, provenance, and tenant wall.
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { denySql, expectCode, useTwoTenantDb } from "./helpers.js";

const t = useTwoTenantDb(), SHA = (d: string) => d.repeat(64);
const T0 = "2026-10-23T09:00:00Z", T1 = "2026-10-23T09:05:00Z", T14 = "2026-11-06T09:05:00Z";
const STAGE = `status='staged', sha256='${SHA("b")}', staged_at='${T1}', expires_at='${T14}',`
  + " adapter='fake', model_id='fake-matte-v1', model_license='apache-2.0', workflow_hash='w1'";
const assetSql = "INSERT INTO media_assets (tenant_id,id,sha256,content_type,byte_length,width,height,origin,created_by,created_at)"
  + " VALUES ($1,$2,$3,'image/png',100,24,24,'upload',$4,$5)";
const varSql = "INSERT INTO image_variants (tenant_id,id,source_asset_id,source_sha256,preset,params,price_minor,currency,"
  + "created_by,created_at) VALUES ($1,$2,$3,$4,'background_remove','{}',20,'usd',$5,$6)";
const asset = (tid: string, sha = randomUUID().replaceAll("-", "").repeat(2), id = randomUUID()) =>
  t.s.exec(assetSql, [tid, id, sha, randomUUID(), T0]).then(() => ({ id, sha }));
const variant = (tid: string, src: { id: string; sha: string }, id = randomUUID()) =>
  t.s.exec(varSql, [tid, id, src.id, src.sha, randomUUID(), T0]).then(() => id);
const patch = (id: string, set: string) => t.s.exec(`UPDATE image_variants SET ${set} WHERE tenant_id=$1 AND id=$2`, [t.a.id, id]);
const denySets = (id: string, sets: string[]) => denySql(t.s, "23514",
  sets.map((s) => [`UPDATE image_variants SET ${s} WHERE tenant_id=$1 AND id=$2`, [t.a.id, id]] as const));
const staged = async (sha?: string) => {
  const id = await variant(t.a.id, await asset(t.a.id, sha));
  await patch(id, "status='running'"); await patch(id, STAGE); return id;
};

it("checks media_assets shapes/uniqueness/grants, variant state machine, provenance, rejection, and tenant wall", async () => {
  const a = t.a.id, sha = SHA("c"), id = randomUUID();
  for (const set of ["sha256='XYZ'", "content_type='image/svg+xml'", "byte_length=10485761",
    "width=8193", "width=8000, height=6000", `variant_id='${randomUUID()}'`])
    await expectCode(t.db.pool.query(`UPDATE media_assets SET ${set} WHERE id=$1`, [(await asset(a)).id]), "23514", undefined, set);
  await asset(a, sha); await expectCode(asset(a, sha), "23505"); await expect(asset(t.b.id, sha)).resolves.toBeTruthy();
  await t.a.exec(assetSql, [a, id, SHA("e"), randomUUID(), T0]);
  expect(await t.a.count("SELECT id FROM media_assets WHERE id=$1", [id])).toBe(1);
  await denySql(t.a, "42501", [["UPDATE media_assets SET width=1 WHERE id=$1", [id]], ["DELETE FROM media_assets WHERE id=$1", [id]]]);

  const v = await variant(a, await asset(a, SHA("f")));
  expect(await t.s.rows("SELECT status FROM image_variants WHERE id=$1", [v])).toEqual([{ status: "queued" }]);
  await denySets(v, ["status='staged'", `status='approved', approved_at='${T1}'`]);
  await patch(v, "status='running'"); await denySets(v, ["status='staged'"]);
  await patch(v, STAGE); await patch(v, `status='approved', approved_at='${T1}'`);
  await patch(v, `status='promoted', promoted_at='${T1}'`);

  const fail = await variant(a, await asset(a, SHA("3")));
  await denySets(fail, ["status='failed'", "failure_reason='adapter_error'"]);
  await patch(fail, "status='failed', failure_reason='adapter_error'"); await denySets(fail, ["status='running'"]);
  const exp = await staged(SHA("5")); await patch(exp, "status='expired'");
  await denySets(exp, [`status='approved', approved_at='${T1}'`, "price_minor=1"]);

  const pin = await staged(SHA("6"));
  await denySets(pin, ["price_minor=1", "preset='upscale_2k'", "params='{\"a\":1}'", `source_sha256='${SHA("9")}'`,
    `sha256='${SHA("9")}'`, "model_id='other'", "model_license='mit'", "adapter='kie'", "workflow_hash='w2'", `staged_at='${T0}'`]);
  await patch(pin, "model_id='fake-matte-v1'");

  const rej = await staged(SHA("a"));
  await denySets(rej, ["status='rejected'", `rejected_at='${T1}'`]);
  await patch(rej, `status='rejected', rejected_at='${T1}'`);
  await denySets(rej, [`status='approved', approved_at='${T1}'`, "status='expired'", `rejected_at='${T14}'`, "rejected_at=NULL"]);
  await denySets(await variant(a, await asset(a)), [`status='rejected', rejected_at='${T1}'`]);
  const app = await staged(); await patch(app, `status='approved', approved_at='${T1}'`);
  await denySets(app, [`status='rejected', rejected_at='${T1}'`]);

  const rt = await staged(SHA("7"));
  await t.a.exec("UPDATE image_variants SET status='approved', approved_at=$2 WHERE id=$1", [rt, T1]);
  await denySql(t.a, "42501", [["UPDATE image_variants SET price_minor=1 WHERE id=$1", [rt]],
    ["DELETE FROM image_variants WHERE id=$1", [rt]]]);
  const rj2 = await staged(), upd = "UPDATE image_variants SET status='rejected', rejected_at=$2 WHERE id=$1";
  expect([await t.b.count(upd, [rj2, T1]), await t.a.count(upd, [rj2, T1]),
    await t.b.count("SELECT id FROM image_variants WHERE id=$1 AND status='rejected'", [rj2])]).toEqual([0, 1, 0]);
  await expectCode(variant(a, await asset(t.b.id, SHA("8"))), "23503");
  const src = await asset(a, SHA("0")), vId = await variant(a, src);
  expect([await t.b.count("SELECT id FROM image_variants WHERE id=$1", [vId]),
    await t.b.count("SELECT id FROM media_assets WHERE id=$1", [src.id]),
    await t.a.count("SELECT id FROM image_variants WHERE id=$1", [vId])]).toEqual([0, 0, 1]);
  await expectCode(t.b.exec(varSql, [a, randomUUID(), src.id, src.sha, randomUUID(), T0]), "42501");
});
