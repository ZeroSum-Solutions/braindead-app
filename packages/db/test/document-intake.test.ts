// document-intake.md DL-1, DL-2, DL-4, DL-5, DL-12 at the database, as the runtime role.
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { expectCode, makeRole, useTwoTenantDb, type DbRole } from "./helpers.js";

const AT = "2026-10-24T08:00:00.000Z", SHA = "c".repeat(64);
const t = useTwoTenantDb();
const addJob = (r: DbRole, tid = r.id, id = randomUUID()) => r.exec(
  "INSERT INTO document_intake_jobs (tenant_id,id,filename,file_sha256,byte_length,status,created_by,created_at)"
  + " VALUES ($1,$2,'list.pdf',$3,100,'queued',$4,$5)", [tid, id, SHA, randomUUID(), AT]).then(() => id);
const jobUpd = (r: DbRole, id: string, set: string, p: unknown[] = []) =>
  r.exec(`UPDATE document_intake_jobs SET ${set} WHERE id=$1`, [id, ...p]);
const toReview = async (r: DbRole, id: string, pages = 2) => {
  await jobUpd(r, id, "status='claimed', attempts=1, lease_token=$2, lease_expires_at=$3", [randomUUID(), AT]);
  await jobUpd(r, id, "status='review', page_count=$2, parser_version='fake-1', diff_digest=$3", [pages, SHA]);
};
const addRow = (r: DbRole, jobId: string, o: { pageNo?: number; bbox?: string; index?: number } = {}) => {
  const id = randomUUID();
  return r.exec("INSERT INTO document_intake_rows (tenant_id,id,job_id,row_index,diff_op,page_no,bbox,source_snippet)"
    + " VALUES ($1,$2,$3,$4,'insert',$5,$6::jsonb,'row')",
  [r.id, id, jobId, o.index ?? 1, o.pageNo ?? 1, o.bbox ?? "[0.1,0.1,0.9,0.2]"]).then(() => id);
};
const addItem = (r: DbRole, sku: string, rev = 1, attrs = "{}") => {
  const id = randomUUID();
  return r.exec("INSERT INTO catalog_items (tenant_id,id,sku,title,price_minor,revision,attributes,created_at,updated_at)"
    + " VALUES ($1,$2,$3,'Linen shirt',4500,$4,$5::jsonb,$6,$6)", [r.id, id, sku, rev, attrs, AT]).then(() => id);
};

it("isolates tenants and enforces catalog, job state, lease, platform claim, and row provenance rules", async () => {
  const job = await addJob(t.a); await toReview(t.a, job);
  const row = await addRow(t.a, job), item = await addItem(t.a, "HR-100"); await addItem(t.b, "HR-100");
  for (const [tb, id] of [["document_intake_jobs", job], ["document_intake_rows", row], ["catalog_items", item]] as const)
    expect([await t.b.count(`SELECT id FROM ${tb} WHERE id=$1`, [id]), await t.a.count(`SELECT id FROM ${tb} WHERE id=$1`, [id])], tb)
      .toEqual([0, 1]);
  expect([await t.b.count("UPDATE catalog_items SET title='x', revision=2 WHERE id=$1", [item]),
    await t.b.count("UPDATE document_intake_rows SET included=false WHERE id=$1", [row])]).toEqual([0, 0]);
  await expect(addRow(t.b, job, { index: 9 })).rejects.toBeTruthy();
  await expectCode(addJob(t.b, t.a.id), "42501");

  const del = await addItem(t.a, "DEL-1");
  await expectCode(t.a.exec("DELETE FROM catalog_items WHERE id=$1", [del]), "42501");
  await expectCode(t.a.exec("DELETE FROM knowledge_entries"), "42501");
  expect(await t.s.count("SELECT id FROM catalog_items WHERE id=$1", [del])).toBe(1);
  const rev = await addItem(t.a, "REV-1"); await expectCode(addItem(t.a, "REV-1"), "23505"); await addItem(t.b, "REV-1");
  await expectCode(t.a.exec("UPDATE catalog_items SET title='Two', updated_at=$2 WHERE id=$1", [rev, AT]), "23514");
  await t.a.exec("UPDATE catalog_items SET title='Two', revision=2, updated_at=$2 WHERE id=$1", [rev, AT]);
  await expectCode(t.a.exec("UPDATE catalog_items SET revision=4 WHERE id=$1", [rev]), "23514");
  await expectCode(t.a.exec("UPDATE catalog_items SET sku='OTHER' WHERE id=$1", [rev]), "42501");
  await expectCode(addItem(t.a, "REV-9", 3), "23514");
  await expectCode(addItem(t.a, "ATTR-1", 1, JSON.stringify(Object.fromEntries(Array.from({ length: 31 }, (_, i) => [`k${i}`, "v"])))),
    "23514");

  const j = await addJob(t.a), pf = makeRole("", (w) => t.db.db.platform!(w)), tok = randomUUID();
  const move = (to: string) => jobUpd(t.a, j, "status=$2::intake_job_status,"
    + " finished_at=CASE WHEN $2::text IN ('failed','applied','discarded') THEN $3::timestamptz END,"
    + " failure_reason=CASE WHEN $2::text='failed' THEN 'worker_error' END", [to, AT]);
  for (const to of ["review", "applied"]) await expectCode(move(to), "23514");
  await expectCode(jobUpd(t.a, j, "lease_token=$2", [randomUUID()]), "23514");
  await expectCode(jobUpd(t.a, j, "status='claimed'"), "23514");
  await jobUpd(t.a, j, "status='claimed', attempts=1, lease_token=$2, lease_expires_at=$3", [tok, AT]);
  expect(await pf.rows("SELECT tenant_id FROM document_intake_jobs WHERE id=$1 AND lease_token=$2", [j, tok]))
    .toEqual([{ tenant_id: t.a.id }]);
  await jobUpd(t.a, j, "status='queued', lease_token=NULL, lease_expires_at=NULL"); await toReview(t.a, j);
  for (const to of ["queued", "failed"]) await expectCode(move(to), "23514");
  await move("discarded"); for (const to of ["review", "applied"]) await expectCode(move(to), "23514");

  const [a, b] = [await addJob(t.a), await addJob(t.b)];
  expect(await t.db.db.withoutTenant(async (tx) => (await tx.query("SELECT id FROM document_intake_jobs")).rows)).toEqual([]);
  expect((await pf.rows<{ id: string }>("SELECT id FROM document_intake_jobs")).map((r) => r.id)).toEqual(expect.arrayContaining([a, b]));
  expect(await pf.count("UPDATE document_intake_jobs SET status='claimed', attempts=1, lease_token=$2, lease_expires_at=$3 WHERE id=$1",
    [a, randomUUID(), AT])).toBe(1);
  await expectCode(pf.exec("DELETE FROM document_intake_jobs WHERE id=$1", [a]), "42501");
  await toReview(t.b, b); await addRow(t.b, b); expect(await pf.count("SELECT id FROM document_intake_rows")).toBe(0);

  await expectCode(addRow(t.a, await addJob(t.a)), "23514");
  const jr = await addJob(t.a); await toReview(t.a, jr, 2); await addRow(t.a, jr, { pageNo: 2, index: 1 });
  for (const pageNo of [3, 0]) await expectCode(addRow(t.a, jr, { pageNo, index: 2 }), "23514");
  for (const [n, bbox] of ["[0.1,0.1,1.2,0.5]", "[0.5,0.1,0.4,0.5]", "[0.1,0.1,0.5]", "[0.1,0.1,0.5,\"x\"]", "{}",
    "[-0.1,0.1,0.5,0.5]", "[0.1,0.5,0.5,0.5]"].entries())
    await expect(addRow(t.a, jr, { index: 10 + n, bbox }), bbox).rejects.toMatchObject({ code: expect.stringMatching(/^2(2|3)/) });
  await expectCode(addRow(t.a, jr, { pageNo: 1, index: 1 }), "23505");
  const j2 = await addJob(t.a); await toReview(t.a, j2);
  const ins = (cols: string, vals: unknown[], i: number) => t.a.exec(
    `INSERT INTO document_intake_rows (tenant_id,id,job_id,row_index,${cols}) VALUES ($1,$2,$3,${i},`
    + `${vals.map((_, k) => `$${k + 4}`).join(",")})`, [t.a.id, randomUUID(), j2, ...vals]);
  for (const [cols, vals, i] of [["diff_op", ["invalid"], 1], ["diff_op,invalid_reason", ["insert", "bad_price"], 2],
    ["diff_op", ["update"], 3]] as const) await expectCode(ins(cols, [...vals], i), "23514");
  await expect(ins("diff_op,included", ["invalid", true], 4)).rejects.toBeTruthy();
  await ins("diff_op,invalid_reason", ["invalid", "bad_price"], 5);
  await ins("diff_op,existing_target_id,existing_revision,included", ["update", randomUUID(), 1, true], 6);
});
