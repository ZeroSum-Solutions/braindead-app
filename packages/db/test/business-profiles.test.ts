// business-profile.md BP-1..BP-4, BP-9, BP-12..BP-14, BP-16..BP-20 at the database, as the runtime role.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { migrate } from "../src/migrate.js";
import { denySql, expectCode, seedMember, useTwoTenantDb, withStagedDb, withTx } from "./helpers.js";

const t = useTwoTenantDb(), j = JSON.stringify;
const prof = (id: string) => t.s.one("SELECT * FROM business_profiles WHERE tenant_id=$1", [id]);
const tName = async (id: string) => (await t.s.one<{ name: string }>("SELECT name FROM tenants WHERE tenant_id=$1", [id])).name;
const bp = (r: typeof t.a, set: string, tid = r.id, vals: unknown[] = [], ret = "") =>
  r.exec(`UPDATE business_profiles SET ${set} WHERE tenant_id=$1${ret ? ` RETURNING ${ret}` : ""}`, [tid, ...vals]);
const setCol = (col: string, val: unknown, cast = "") => bp(t.s, `${col}=$2${cast}`, t.b.id, [val]);
const ADDRESS = { line1: "1 High St", city: "London", country: "GB" };
const HOURS = { mon: { open: "09:00", close: "17:00" }, tue: null, wed: null, thu: null, fri: null, sat: null, sun: null };
const mk = (setBy: string, revision: number) => ({ setBy, setAt: "2026-11-22T10:00:00.000Z", revision });

describe("business_profiles (BP-1..BP-4, BP-9, BP-12..BP-14, BP-16..BP-20)", () => {
  it("seeds defaults, trims/cuts/falls back names, and backfills pre-migration tenants", async () => {
    expect(await prof(t.a.id)).toMatchObject({
      tenant_id: t.a.id, display_name: "Tenant A", legal_name: null, phone_e164: null, time_zone: null,
      currency: "USD", postal_address: null, revision: 1, updated_by: null, description: null, services: [],
    });
    expect((await prof(t.b.id)).display_name).toBe("Tenant B");
    const [long, pad, blank] = [randomUUID(), randomUUID(), randomUUID()];
    await t.s.exec("INSERT INTO tenants (tenant_id,name) VALUES ($1,$2),($3,$4),($5,$6)",
      [long, "L".repeat(200), pad, "   Padded & Co   ", blank, "   "]);
    for (const [id, w] of [[long, "L".repeat(120)], [pad, "Padded & Co"], [blank, "Business"]] as const)
      expect([(await prof(id)).display_name, await tName(id)]).toEqual([w, w]);
    await withStagedDb((n) => n < "20261023100000_business_profiles.sql", async ({ db, s }) => {
      const [f, sc, e, later] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
      await s.exec("INSERT INTO tenants (tenant_id,name) VALUES ($1,'Halden & Rowe'),($2,$3),($4,' ')", [f, sc, "N".repeat(150), e]);
      expect((await db.pool.query("SELECT to_regclass('public.business_profiles') AS t")).rows[0].t).toBeNull();
      await migrate(db.pool);
      expect(await s.rows("SELECT tenant_id, display_name, currency, revision, legal_name, time_zone"
        + " FROM business_profiles ORDER BY display_name")).toEqual(
        [[e, "Business"], [f, "Halden & Rowe"], [sc, "N".repeat(120)]].map(([tenant_id, display_name]) => (
          { tenant_id, display_name, currency: "USD", revision: 1, legal_name: null, time_zone: null })));
      expect(await s.rows("SELECT t.name=p.display_name AS same FROM tenants t JOIN business_profiles p USING (tenant_id)"
        + " WHERE t.tenant_id=ANY($1)", [[f, sc, e]])).toEqual([{ same: true }, { same: true }, { same: true }]);
      expect((await db.pool.query("SELECT relname, relrowsecurity AS r, relforcerowsecurity AS f FROM pg_class"
        + " WHERE relname IN ('tenants','business_profiles') ORDER BY 1")).rows)
        .toEqual(["business_profiles", "tenants"].map((relname) => ({ relname, r: true, f: true })));
      await s.exec("INSERT INTO tenants (tenant_id,name) VALUES ($1,'Later')", [later]);
      expect(await s.rows("SELECT display_name FROM business_profiles WHERE tenant_id=$1", [later])).toEqual([{ display_name: "Later" }]);
    });
  }, 60_000);

  it.each([
    ["legal_name", ""], ["legal_name", "l".repeat(201)], ["phone_e164", "4155550123"], ["phone_e164", "+1415555"],
    ["phone_e164", "+1234567890123456"], ["phone_e164", "+1 415 555 0123"], ["currency", "XXZ"], ["currency", "usd"],
    ["currency", "XAU"], ["currency", "CUC"], ["currency", "HRK"], ["currency", "SLL"], ["currency", "ZWL"], ["revision", 0],
    ["description", ""], ["description", "   "], ["description", "d".repeat(2001)], ["services", j({ a: 1 })], ["services", j("Repairs")],
    ["services", j(Array.from({ length: 21 }, (_, i) => `Service ${i}`))], ["services", j(["Repairs", 7])],
    ["services", j([["Repairs"]])], ["services", j(["Resizing", ["Repairs"]])], ["services", j([""])],
    ["services", j([" Repairs"])], ["services", j(["s".repeat(81)])],
  ])("refuses %s = %j", (c, v) => expectCode(setCol(c, v, c === "services" ? "::jsonb" : ""), "23514"));

  it.each([
    ["full", { ...ADDRESS, line2: "Floor 2", region: "Greater London", postalCode: "N1 9GU" }, true], ["minimal", ADDRESS, true],
    ["no city", { line1: "1 High St", country: "GB" }, false], ["no line1", { city: "London", country: "GB" }, false],
    ["no country", { line1: "1 High St", city: "London" }, false], ["lowercase", { ...ADDRESS, country: "gb" }, false],
    ["3-letter", { ...ADDRESS, country: "GBR" }, false], ["ZZ", { ...ADDRESS, country: "ZZ" }, false],
    ["ZW", { ...ADDRESS, country: "ZW" }, true], ["empty line", { ...ADDRESS, line1: "" }, false],
    ["121-char", { ...ADDRESS, line2: "x".repeat(121) }, false], ["null line2", { ...ADDRESS, line2: null }, false],
    ["number line", { ...ADDRESS, line1: 12 }, false], ["extra key", { ...ADDRESS, county: "Kent" }, false],
    ["array", [ADDRESS], false], ["string", "1 High St", false],
  ] as const)("address: %s", async (_, a, ok) => {
    const w = setCol("postal_address", j(a));
    if (ok) await w; else await expectCode(w, "23514");
    await setCol("postal_address", null);
  });

  it("checks nulls, shape edges, time zones, tenant isolation, rename sync, and owner marks", async () => {
    const rn = (n: string | null) => t.b.exec("UPDATE business_profiles SET display_name=$1", [n]);
    for (const bad of ["", "   ", "n".repeat(121)]) await expectCode(rn(bad), "23514");
    for (const p of [() => rn(null), () => setCol("currency", null), () => setCol("services", null, "::jsonb")])
      await expectCode(p, "23502");
    for (const [c, v, cast] of [["legal_name", "l".repeat(200), ""], ["phone_e164", "+12345678", ""],
      ["phone_e164", "+123456789012345", ""], ["phone_e164", null, ""], ["currency", "EUR", ""], ["currency", "ZWG", ""],
      ["legal_name", null, ""], ["currency", "USD", ""], ["description", "d".repeat(2000), ""],
      ["services", j(Array.from({ length: 20 }, (_, i) => `${i}`)), "::jsonb"],
      ["services", j(["s".repeat(80), "a", "Bridal consultation"]), "::jsonb"], ["services", "[]", "::jsonb"],
      ["description", null, ""]] as const) await setCol(c, v, cast);
    await rn("n".repeat(120)); await rn("Tenant B"); expect(await prof(t.b.id)).toMatchObject({ description: null, services: [] });
    await expectCode(setCol("time_zone", "Mars/Base"), "23514", "business_profiles_time_zone_known");
    const zt = randomUUID(); await t.s.exec("INSERT INTO tenants (tenant_id,name) VALUES ($1,'Zone')", [zt]);
    await expectCode(bp(t.s, "time_zone='Foo/Bar'", zt), "23514", "business_profiles_time_zone_known");
    for (const z of ["UTC", "Europe/London", "america/new_york", null]) {
      await setCol("time_zone", z); expect((await prof(t.b.id)).time_zone).toBe(z);
    }

    const bRows = (await t.a.rows("SELECT tenant_id FROM business_profiles"));
    expect([bRows, await t.a.count("SELECT 1 FROM business_profiles WHERE tenant_id=$1", [t.b.id])]).toEqual([[{ tenant_id: t.a.id }], 0]);
    const befB = await prof(t.b.id);
    expect((await bp(t.a, "legal_name='Hijacked', revision=revision+1", t.b.id)).rowCount).toBe(0);
    expect(await prof(t.b.id)).toEqual(befB);
    await expectCode(bp(t.a, "tenant_id=$2", t.a.id, [t.b.id]), "42501");
    for (const tid of [t.a.id, t.b.id])
      await denySql(t.a, "42501", [[`INSERT INTO business_profiles (tenant_id, display_name) VALUES ($1,'Forged')`, [tid]],
        [`DELETE FROM business_profiles WHERE tenant_id=$1`, [tid]]]);
    const { a, b } = { a: t.a.id, b: t.b.id };
    expect((await bp(t.a, "legal_name='Halden & Rowe LLC', phone_e164='+14155550123', time_zone='Europe/London', currency='EUR',"
      + " postal_address=$2::jsonb, revision=revision+1, updated_by=$3, updated_at=now()",
    a, [j(ADDRESS), randomUUID()], "revision")).rows).toEqual([{ revision: 2 }]);
    expect([await prof(a), await prof(b)]).toMatchObject([{ legal_name: "Halden & Rowe LLC", currency: "EUR", time_zone: "Europe/London" },
      { legal_name: null, currency: "USD", revision: 1 }]);
    expect((await bp(t.a, "description=$2, services=$3::jsonb",
      t.a.id, ["Fine jewelry since 1952.", j(["Repairs", "Resizing"])], "description, services")).rows)
      .toEqual([{ description: "Fine jewelry since 1952.", services: ["Repairs", "Resizing"] }]);
    expect((await bp(t.a, "description='Hijacked', services='[\"Hijacked\"]'::jsonb", t.b.id)).rowCount).toBe(0);
    expect(await t.a.count("SELECT description FROM business_profiles WHERE tenant_id=$1", [t.b.id])).toBe(0);
    await bp(t.a, "display_name='Halden & Rowe Fine Jewelry'");
    expect([await tName(t.a.id), await tName(t.b.id)]).toEqual(["Halden & Rowe Fine Jewelry", "Tenant B"]);
    await expect(t.a.run(async (tx) => {
      await tx.query("UPDATE business_profiles SET display_name='Rolled back' WHERE tenant_id=$1", [t.a.id]); throw new Error("abort");
    })).rejects.toThrow("abort");
    expect([await tName(t.a.id), (await prof(t.a.id)).display_name])
      .toEqual(["Halden & Rowe Fine Jewelry", "Halden & Rowe Fine Jewelry"]);
    await expectCode(t.a.exec("UPDATE tenants SET name='forged'"), "42501");
    expect(await t.a.rows("SELECT tenant_id FROM tenants")).toEqual([{ tenant_id: t.a.id }]);
    await expectCode(bp(t.s, "display_name='Out of context'", t.b.id), "42501");
    expect([(await prof(t.b.id)).display_name, await tName(t.b.id)]).toEqual(["Tenant B", "Tenant B"]);
    expect(await withTx(t.db.runtimePool, async (c) => (await c.query("SELECT 1 FROM business_profiles")).rowCount,
      { rollback: true })).toBe(0);
    const m = mk(randomUUID(), 2);
    const v = async (fn: string, val: unknown) => (await t.a.one<{ ok: boolean }>(`SELECT public.${fn}($1::jsonb) AS ok`, [j(val)])).ok;
    for (const [fn, goods, bads] of [
      ["business_hours_valid", [HOURS, { ...HOURS, mon: { open: "18:00", close: "24:00" } }],
        [{ ...HOURS, mon: { open: "17:00", close: "09:00" } }, { ...HOURS, mon: null },
          { ...HOURS, mon: { open: "9:00", close: "17:00" } }, { mon: HOURS.mon }, { ...HOURS, hol: null }]],
      ["business_fact_marks_valid", [{ tone: m, policies: m }],
        [{ colour: m }, { tone: { ...m, setAt: "x" } }, { tone: { ...m, setAt: "2026-02-30T10:00:00.000Z" } },
          { tone: { ...m, setAt: "2026-11-22T24:00:00.000Z" } }, { tone: { ...m, revision: 2.5 } },
          { tone: { ...m, revision: 2_147_483_648 } }, { tone: { ...m, revision: 1 } }, { tone: { ...m, setBy: "not-a-uuid" } }, []]],
      ["business_policies_valid", [[{ title: "Refunds", text: "Ten days.", ...m }]],
        [[{ title: "Refunds", text: "Ten days." }], [{ title: " Refunds", text: "Ten days.", ...m }], {},
          [{ title: "Refunds", text: "Ten days.", ...m }, { title: "REFUNDS", text: "None.", ...m }],
          [{ title: "Re\nfunds", text: "Ten days.", ...m }], [{ title: "\tRefunds", text: "Ten days.", ...m }],
          [{ title: "Refunds", text: "\n\t", ...m }]]],
    ] as const) {
      for (const x of goods) expect(await v(fn, x), fn).toBe(true);
      for (const x of bads) expect(await v(fn, x), fn).toBe(false);
    }
    for (const [s, c] of [["fact_marks='[]'::jsonb", "business_profiles_fact_marks"],
      ["fact_marks='1'::jsonb", "business_profiles_fact_marks"], ["policies='{}'::jsonb", "business_profiles_policies"],
      ["fact_marks='{\"tone\":{\"setBy\":\"not-a-uuid\",\"setAt\":\"2026-11-22T10:00:00.000Z\",\"revision\":2}}'::jsonb",
        "business_profiles_fact_marks"]] as const) await expectCode(bp(t.a, s), "23514", c);

    const owner = await seedMember(t.s, t.a.id, randomUUID(), "owner", undefined, randomUUID());
    const staff = await seedMember(t.s, t.a.id, randomUUID(), "staff", undefined, randomUUID());
    const wr = (s: string, vals: unknown[] = [], tid = t.a.id) => bp(t.a, s, tid, vals, "hours, tone, policies, fact_marks");
    const ref = (s: string, vals: unknown[] = []) => expectCode(wr(s, vals), "23514", "business_profiles_fact_owner");
    const own = mk(owner, 2), pol = [{ title: "Refunds", text: "Ten days.", ...own }];
    for (const [s, vals] of [["hours=$2::jsonb", [j(HOURS)]], ["tone='Warm.'", []], ["policies=$2::jsonb", [j(pol)]],
      ["tone='Warm.', fact_marks=$2::jsonb", [j({ tone: mk(staff, 2) })]],
      ["tone='Warm.', fact_marks=$2::jsonb", [j({ tone: mk(randomUUID(), 2) })]]] as [string, unknown[]][]) await ref(s, vals);
    expect((await wr("hours=$2::jsonb, tone='Warm.', policies=$3::jsonb, fact_marks=$4::jsonb",
      [j(HOURS), j(pol), j({ hours: own, tone: own, policies: own })])).rows)
      .toEqual([{ hours: HOURS, tone: "Warm.", policies: pol, fact_marks: { hours: own, tone: own, policies: own } }]);
    await ref("policies='[]'::jsonb");
    expect((await wr("policies='[]'::jsonb, fact_marks=fact_marks || $2::jsonb", [j({ policies: mk(owner, 3) })])).rows[0])
      .toMatchObject({ policies: [] });
    for (const s of ["fact_marks=fact_marks-'tone'", "fact_marks=fact_marks-'hours'", "fact_marks=fact_marks-'policies'",
      "tone='Forged.', fact_marks=fact_marks-'tone'", "tone=NULL, fact_marks=fact_marks-'tone'",
      "hours=NULL, fact_marks=fact_marks-'hours'"]) await ref(s);
    await ref("policies=$2::jsonb, fact_marks=fact_marks-'policies'", [j([{ title: "Deposits", text: "Half.", ...mk(owner, 3) }])]);
    for (const b of ["  ", "\t\n"])
      await expectCode(wr("tone=$3, fact_marks=fact_marks || $2::jsonb", [j({ tone: mk(owner, 4) }), b]),
        "23514", "business_profiles_tone");
    expect((await wr("tone='Hijacked', fact_marks=$2::jsonb", [j({ tone: own })], t.b.id)).rowCount).toBe(0);
    expect(await prof(t.b.id)).toEqual(befB);
    await expectCode(bp(t.s, "tone='Hijacked', fact_marks=$2::jsonb", t.b.id, [j({ tone: own })]),
      "23514", "business_profiles_fact_owner");
  });
});
