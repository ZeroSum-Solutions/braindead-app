// public-intake.md P-24: runtime may change a booking page's title and description only, on its own pages.
import { randomUUID } from "node:crypto";
import { beforeAll, expect, it } from "vitest";
import { expectCode, seedPage, useTwoTenantDb } from "./helpers.js";

const t = useTwoTenantDb();
const pages = new Map<string, string>();
beforeAll(async () => {
  for (const tid of [t.a.id, t.b.id]) pages.set(tid, await seedPage(t.s, tid, randomUUID(), "Original"));
});
const pageOf = (tid: string) => t.s.one(
  "SELECT title, description, published, disclosure_text, disclosure_version FROM booking_pages WHERE id=$1", [pages.get(tid)]);

it("edits own title/description within length limits and blocks tenant B, tenant moves, and closed columns (P-24)", async () => {
  const [aId, bId] = [pages.get(t.a.id)!, pages.get(t.b.id)!];
  expect((await pageOf(t.a.id)).description).toBeNull();
  expect(await t.a.rows("UPDATE booking_pages SET title='Book a visit', description='Pick a time.' WHERE id=$1"
    + " RETURNING title, description", [aId])).toEqual([{ title: "Book a visit", description: "Pick a time." }]);
  await t.a.exec("UPDATE booking_pages SET description=NULL WHERE id=$1", [aId]);
  expect((await pageOf(t.a.id)).description).toBeNull();
  const set = (col: string, val: string) => t.a.exec(`UPDATE booking_pages SET ${col}=$1 WHERE id=$2`, [val, aId]);
  for (const [col, val] of [["title", ""], ["title", "t".repeat(201)], ["description", ""], ["description", "d".repeat(2001)]] as const)
    await expectCode(set(col, val), "23514", undefined, `${col} ${val.length}`);
  await set("title", "t".repeat(200)); await set("description", "d".repeat(2000));
  const before = await pageOf(t.b.id);
  expect(await t.a.count("UPDATE booking_pages SET title='Hijacked', description='Hijacked' WHERE id=$1", [bId])).toBe(0);
  expect(await pageOf(t.b.id)).toEqual(before);
  expect(await t.a.count("SELECT 1 FROM booking_pages WHERE id=$1", [bId])).toBe(0);
  await expectCode(t.a.exec("UPDATE booking_pages SET tenant_id=$1 WHERE id=$2", [t.b.id, aId]), "42501");
  for (const expr of ["created_at='2000-01-01'", "disclosure_text='Changed'", "disclosure_version='9999-01'", `id='${randomUUID()}'`])
    await expectCode(t.a.exec(`UPDATE booking_pages SET ${expr} WHERE id=$1`, [aId]), "42501", undefined, expr);
});
