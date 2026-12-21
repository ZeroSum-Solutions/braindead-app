// transcription.md X-3, X-4, X-8 at the database, as the runtime role.
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { expectCode, makeRole, useTwoTenantDb, type DbRole } from "./helpers.js";

const AT = "2026-10-19T08:00:00.000Z";
const t = useTwoTenantDb();
const job = (r: DbRole, tid = r.id, k = "media_upload", sid: string | null = null, id = randomUUID()) =>
  r.exec("INSERT INTO transcription_jobs (tenant_id,id,source_kind,source_id,declared_bytes,next_attempt_at,created_at,updated_at)"
    + " VALUES ($1,$2,$3,$4,$5,$6,$6,$6)", [tid, id, k, sid, k === "media_upload" && !sid ? 10 : null, AT]).then(() => id);
const txIns = (r: DbRole, tid: string, jobId: string, ms = 1000) => r.exec(
  "INSERT INTO transcripts (tenant_id,id,job_id,source_kind,attempt,language,duration_ms,created_at,expires_at)"
  + " VALUES ($1,$2,$3,'media_upload',1,'en',$4,$5,$5)", [tid, randomUUID(), jobId, ms, AT]);

it("isolates tenants, scopes platform claims, and enforces transcript/voicemail/field rules", async () => {
  const j1 = await job(t.a); await txIns(t.a, t.a.id, j1); await job(t.b);
  expect((await t.b.rows<{ id: string }>("SELECT id FROM transcription_jobs")).map((r) => r.id)).not.toContain(j1);
  expect([await t.b.count("SELECT id FROM transcripts"), await t.a.count("SELECT id FROM transcripts")]).toEqual([0, 1]);
  expect(await t.b.count("UPDATE transcription_jobs SET status='dead_letter' WHERE id=$1", [j1])).toBe(0);
  await expectCode(t.b.exec("DELETE FROM transcription_jobs WHERE id=$1", [j1]), "42501");
  await expectCode(job(t.b, t.a.id), "42501");
  await expectCode(txIns(t.b, t.b.id, j1, 1), "23503");
  expect(await t.s.rows("SELECT status FROM transcription_jobs WHERE id=$1", [j1])).toEqual([{ status: "queued" }]);

  const [a, b] = [await job(t.a), await job(t.b)], pf = makeRole("", (w) => t.db.db.platform!(w));
  expect(await t.db.db.withoutTenant(async (tx) => (await tx.query("SELECT id FROM transcription_jobs")).rows)).toEqual([]);
  expect((await pf.rows<{ id: string }>("SELECT id FROM transcription_jobs")).map((r) => r.id)).toEqual(expect.arrayContaining([a, b]));
  expect(await pf.count("UPDATE transcription_jobs SET status='running', attempts=1, lease_token=$2 WHERE id=$1",
    [a, randomUUID()])).toBe(1);
  await expectCode(job(pf, t.a.id), "42501");
  await expectCode(pf.exec("DELETE FROM transcription_jobs WHERE id=$1", [a]), "42501");
  expect(await pf.rows("SELECT id FROM transcripts")).toEqual([]);

  const j2 = await job(t.a); await txIns(t.a, t.a.id, j2); await expectCode(txIns(t.a, t.a.id, j2), "23505");
  const vm = randomUUID(); await job(t.a, t.a.id, "voicemail", vm);
  for (const [k, sid, code] of [["voicemail", vm, "23505"], ["voicemail", null, "23514"], ["media_upload", randomUUID(), "23514"]] as const)
    await expectCode(job(t.a, t.a.id, k, sid), code);
  for (const [col, val, code] of [["attempts", 4, "23514"], ["declared_bytes", 104857601, "23514"],
    ["last_error_code", "Bad Code", "23514"], ["status", "lost", "22P02"]] as const)
    await expectCode(t.s.exec(`UPDATE transcription_jobs SET ${col}=$1 WHERE id=$2`, [val, j2]), code);
});
