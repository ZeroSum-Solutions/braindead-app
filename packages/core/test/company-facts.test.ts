// Company facts (BP-16..BP-21): provenance, sole read for prompt builders, and static guard.
import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { companyFactsForPrompt, NOT_KNOWN, type BusinessHours } from "@zs/contracts";
import { readCompanyFacts } from "../src/index.js";
import { expectErr, openTwoTenant, rejection } from "./edge-helpers.js";

const START = Date.parse("2026-11-22T09:00:00.000Z");
let env: Awaited<ReturnType<typeof openTwoTenant>>;
type Mem = { userId: string; memberId: string };
let owner: Mem, secondOwner: Mem, staff: Mem, ownerB: Mem;
const facts = (t = env.a) => env.database.db.tenant(t, (tx) => readCompanyFacts(tx, t));
const biz = (a = owner, t = env.a) => env.session(a.userId, t).getBusiness();
const save = async (a: Mem, changes: Record<string, unknown>, t = env.a) =>
  env.session(a.userId, t).updateBusiness({ expectedRevision: (await biz(a, t)).revision, changes } as never, randomUUID());
const HOURS: BusinessHours = {
  mon: { open: "09:00", close: "17:30" }, tue: { open: "09:00", close: "17:30" }, wed: { open: "09:00", close: "17:30" },
  thu: { open: "09:00", close: "20:00" }, fri: { open: "09:00", close: "17:30" }, sat: { open: "10:00", close: "14:00" }, sun: null,
};

beforeAll(async () => {
  env = await openTwoTenant(START);
  owner = await env.addMember(env.a, "owner"); secondOwner = await env.addMember(env.a, "owner");
  staff = await env.addMember(env.a, "staff"); ownerB = await env.addMember(env.b, "owner");
});
afterAll(() => env?.close());

describe("company facts provenance & writer guards (BP-16..BP-21)", () => {
  it("reads missing facts as NOT_KNOWN, marks saves per owner, clears and replays legacy saves", async () => {
    const r0 = await facts();
    expect(r0.name).toEqual({ status: "known", value: "Tenant A", setBy: null, setAt: null });
    for (const k of ["description", "services", "timeZone", "hours", "tone", "policies"] as const) {
      expect(r0[k]).toEqual({ status: "not_known" });
    }
    expect(companyFactsForPrompt(r0)).toEqual({ name: "Tenant A", description: NOT_KNOWN, services: NOT_KNOWN,
      timeZone: NOT_KNOWN, hours: NOT_KNOWN, tone: NOT_KNOWN, policies: NOT_KNOWN });

    env.clk.now = START + 1_000;
    const pols = [{ title: "Cancellation", text: "Cancel or move up to 24 hours before at no cost." },
      { title: "Deposits", text: "A 20% deposit holds a custom order." }];
    const s1 = await save(owner, { hours: HOURS, tone: "  Warm and plain. First names, no jargon.  ",
      timeZone: "Europe/London", policies: pols });
    const m1 = { setBy: owner.memberId, setAt: new Date(env.clk.now).toISOString(), revision: s1.result.revision };
    expect(s1.result).toMatchObject({ hours: HOURS, tone: "Warm and plain. First names, no jargon.",
      factMarks: { hours: m1, tone: m1, timeZone: m1 }, policies: pols.map((p) => ({ ...p, ...m1 })) });
    expect(await biz(staff)).toEqual(s1.result);
    const r1 = await facts();
    expect([r1.hours, r1.tone, r1.policies]).toEqual([
      { status: "known", value: HOURS, setBy: owner.memberId, setAt: m1.setAt },
      { status: "known", value: "Warm and plain. First names, no jargon.", setBy: owner.memberId, setAt: m1.setAt },
      { status: "known", value: s1.result.policies },
    ]);
    expect(companyFactsForPrompt(r1)).toMatchObject({ timeZone: "Europe/London", tone: "Warm and plain. First names, no jargon.",
      hours: { mon: "09:00-17:30", thu: "09:00-20:00", sat: "10:00-14:00", sun: "closed" }, policies: pols });

    env.clk.now = START + 2_000;
    const s2 = await save(secondOwner, { tone: "Warm and plain.",
      policies: [pols[0]!, { title: "Refunds", text: "Refunds go back to the card within 10 days." }] });
    const m2 = { setBy: secondOwner.memberId, setAt: new Date(env.clk.now).toISOString(), revision: s2.result.revision };
    expect(s2.result.factMarks).toEqual({ ...s1.result.factMarks, tone: m2, policies: m2 });
    expect(s2.result.policies).toEqual([s1.result.policies[0],
      { title: "Refunds", text: "Refunds go back to the card within 10 days.", ...m2 }]);

    const s3 = await save(owner, { tone: null, policies: [] });
    const m3 = { setBy: owner.memberId, setAt: new Date(env.clk.now).toISOString(), revision: s3.result.revision };
    expect(s3.result).toMatchObject({ tone: null, policies: [], factMarks: { tone: m3, policies: m3 } });
    expect(await facts()).toMatchObject({ tone: { status: "not_known" }, policies: { status: "not_known" }, hours: { status: "known" } });

    const before = await biz(), key = randomUUID();
    const body = { expectedRevision: before.revision, changes: { legalName: "Halden Rowe Ltd" } };
    const first = await env.session(owner.userId).updateBusiness(body, key);
    await env.service((tx) => tx.query(
      "UPDATE actions SET result=result-'hours'-'tone'-'policies'-'factMarks' WHERE tenant_id=$1 AND idempotency_key=$2", [env.a, key]));
    expect((await env.session(owner.userId).updateBusiness(body, key)).result)
      .toMatchObject({ revision: first.result.revision, hours: null, tone: null, policies: [], factMarks: {} });
  });

  const { sun: _sun, ...sixDays } = HOURS;
  it.each([
    ["all week closed", { hours: Object.fromEntries(Object.keys(HOURS).map((d) => [d, null])) }, "changes.hours"],
    ["close before open", { hours: { ...HOURS, mon: { open: "18:00", close: "09:00" } } }, "changes.hours.mon.close"],
    ["bad time format", { hours: { ...HOURS, mon: { open: "9am", close: "17:00" } } }, undefined],
    ["missing day", { hours: sixDays }, undefined], ["blank tone", { tone: "   " }, "changes.tone"],
    ["long tone", { tone: "x".repeat(501) }, undefined],
    ["duplicate policy", { policies: [{ title: "Refunds", text: "A" }, { title: "refunds", text: "B" }] }, "changes.policies"],
    ["too many policies", { policies: Array.from({ length: 11 }, (_, i) => ({ title: `P${i}`, text: "Text" })) }, undefined],
    ["multiline policy", { policies: [{ title: "Two\nlines", text: "Text" }] }, undefined],
    ["client mark", { policies: [{ title: "Refunds", text: "A", setBy: "x" }] }, undefined],
  ])("refuses %s and writes nothing", async (_l, changes, path) => {
    const before = await biz();
    const err = await rejection(env.session(owner.userId)
      .updateBusiness({ expectedRevision: before.revision, changes } as never, randomUUID()));
    expect(err).toMatchObject(path ? { code: "ValidationFailed", details: { issues: [{ path }] } } : { code: "ValidationFailed" });
    expect(await biz()).toEqual(before);
  });

  it("refuses staff/non-owner/unmarked writes, drops mark on service edit and isolates tenants", async () => {
    await expectErr(save(staff, { tone: "Pushy." }), "TenantDenied");
    const ts = new Date(env.clk.now).toISOString();
    const mkMark = (setBy: string) => ({ tone: { setBy, setAt: ts, revision: 99 } });
    const wr = (m: Record<string, unknown>) => env.runA(
      "UPDATE business_profiles SET tone='Pushy.',fact_marks=fact_marks||$2::jsonb WHERE tenant_id=$1", [env.a, JSON.stringify(m)]);
    for (const id of [staff.memberId, randomUUID(), ownerB.memberId]) {
      await expect(wr(mkMark(id))).rejects.toMatchObject({
        code: "23514", constraint: "business_profiles_fact_owner", message: expect.stringMatching(/Only an owner/),
      });
    }
    const pol = [{ title: "Refunds", text: "None.", setBy: staff.memberId, setAt: ts, revision: 99 }];
    const lm = { policies: { setBy: owner.memberId, setAt: ts, revision: 99 } };
    await expect(env.runA("UPDATE business_profiles SET policies=$2::jsonb,fact_marks=fact_marks||$3::jsonb WHERE tenant_id=$1",
      [env.a, JSON.stringify(pol), JSON.stringify(lm)])).rejects.toMatchObject({
      code: "23514", constraint: "business_profiles_fact_owner", message: expect.stringMatching(/Only an owner/),
    });
    const ownPol = JSON.stringify([{ ...pol[0], setBy: owner.memberId }]);
    for (const set of ["tone='Pushy.'", `policies='${ownPol}'::jsonb`, "hours=NULL"]) {
      await expect(env.runA(`UPDATE business_profiles SET ${set} WHERE tenant_id=$1`, [env.a]))
        .rejects.toThrow(/changes only with the mark/);
    }
    expect((await facts()).tone).toEqual({ status: "not_known" });

    const pre = await biz(); expect(pre.factMarks.timeZone).toBeDefined();
    await env.service((tx) => tx.query(
      "UPDATE business_profiles SET time_zone='Europe/Paris',revision=revision+1 WHERE tenant_id=$1", [env.a]));
    const post = await biz();
    expect([post.factMarks.timeZone, post.factMarks.hours]).toEqual([undefined, pre.factMarks.hours]);
    expect((await facts()).timeZone).toEqual({ status: "known", value: "Europe/Paris", setBy: null, setAt: null });

    const snap = await facts();
    expect(await facts(env.b)).toMatchObject({ hours: { status: "not_known" }, tone: { status: "not_known" } });
    await save(ownerB, { tone: "Tenant B only." }, env.b);
    expect((await facts(env.b)).tone).toMatchObject({ status: "known", value: "Tenant B only.", setBy: ownerB.memberId });
    await expectErr(save(owner, { tone: "From A" }, env.b), "TenantDenied");
    expect(await facts()).toEqual(snap);
  });
});

// BP-21: every agent prompt builder reads the business only through readCompanyFacts.
const SOURCE = fileURLToPath(new URL("../src", import.meta.url));
function stripComments(source: string): string {
  let out = "", i = 0;
  while (i < source.length) {
    const c = source[i]!, next = source[i + 1];
    if (c === "/" && next === "/") { while (i < source.length && source[i] !== "\n") i++; }
    else if (c === "/" && next === "*") { const end = source.indexOf("*/", i + 2); i = end === -1 ? source.length : end + 2; }
    else if (c === "'" || c === '"' || c === "`") {
      let j = i + 1; while (j < source.length && source[j] !== c) j += source[j] === "\\" ? 2 : 1;
      out += source.slice(i, j + 1); i = j + 1;
    } else { out += c; i++; }
  }
  return out;
}
function isPromptBuilder(source: string): boolean {
  const code = stripComments(source);
  return /\bTextModelRequest\b/.test(code) || /\b[A-Z]\w*Prompt\b/.test(code)
    || /\bsystem\s*[:,}]/.test(code) || /\.complete\s*\(/.test(code);
}
const TENANTS = String.raw`(?:ONLY\s+)?(?:"?public"?\s*\.\s*)?"?tenants"?\b`;
function otherProfileReads(source: string, inBuilder = true): string[] {
  const code = stripComments(source);
  const patterns: [RegExp, string][] = [
    [/\bbusiness_profiles\b/, "reads business_profiles"],
    [/\bgetBusinessProfile\b/, "calls getBusinessProfile"],
    [/\.getBusiness\s*\(/, "calls a getBusiness read"],
    [/\bmemberProfile\s*\(/, "reads the business name through memberProfile"],
    [new RegExp(String.raw`\bSELECT\b[^;]*?(?:\bname\b|\*)[^;]*?\b(?:FROM\s+(?:[^;]*?,\s*)?|JOIN\s+)${TENANTS}`, "is"),
      "reads the tenant's name"],
  ];
  if (inBuilder) patterns.push([new RegExp(String.raw`\b(?:FROM|JOIN)\s+(?:[^;()]*?,\s*)?${TENANTS}`, "i"), "reads tenants"]);
  return patterns.filter(([pattern]) => pattern.test(code)).map(([, label]) => label);
}
function importsOf(file: string, source: string, known: Set<string>): string[] {
  const code = stripComments(source), found: string[] = [];
  for (const match of code.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)["'](\.{1,2}\/[^"']+)["']/g)) {
    const base = join(dirname(file), match[1]!).replace(/\.js$/, "");
    const target = [`${base}.ts`, join(base, "index.ts")].find((c) => known.has(c));
    if (target) found.push(target);
  }
  return found;
}
async function coreSources(): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  async function visit(path: string): Promise<void> {
    for (const item of await readdir(path, { withFileTypes: true })) {
      const file = join(path, item.name);
      if (item.isDirectory()) await visit(file);
      else if (/\.ts$/.test(file)) files.set(file, await readFile(file, "utf8"));
    }
  }
  await visit(SOURCE);
  return files;
}
function builderViolations(builder: string, files: Map<string, string>, root = SOURCE): string[] {
  const known = new Set(files.keys()), business = join(root, "business") + "/";
  const feature = join(root, relative(root, builder).split("/")[0]!) + "/";
  const seen = new Set<string>([builder]), queue = [builder], violations: string[] = [];
  let usesFacts = false, carriesRule = false;
  while (queue.length > 0) {
    const file = queue.shift()!, source = files.get(file)!, code = stripComments(source);
    usesFacts ||= /\bcompanyFactsForPrompt\b/.test(code);
    carriesRule ||= /\bCOMPANY_FACTS_RULE\b/.test(code);
    violations.push(...otherProfileReads(source, file === builder).map((label) => `${relative(root, file)}: ${label}`));
    if (file === builder && usesFacts && !/\breadCompanyFacts\b/.test(code)) {
      violations.push(`${relative(root, file)}: renders company facts it did not read with readCompanyFacts`);
    }
    for (const next of importsOf(file, source, known)) {
      if (seen.has(next) || next.startsWith(business) || !next.startsWith(feature)) continue;
      seen.add(next); queue.push(next);
    }
  }
  if (usesFacts && !carriesRule) {
    violations.push(`${relative(root, builder)}: puts company facts in a prompt without COMPANY_FACTS_RULE`);
  }
  return violations;
}

describe("one read for every prompt builder (BP-21)", () => {
  it.each([
    ["SQL on profile", "const r = await tx.query('SELECT tone FROM business_profiles WHERE tenant_id=$1'); const p: FollowUpPrompt = r;"],
    ["tenant name", "const x = { system: S, input: await tx.query(`SELECT name FROM tenants WHERE tenant_id=$1`) };"],
    ["JOIN on tenants", "const q = `SELECT t.name FROM intake_items i JOIN tenants t ON t.tenant_id=i.id`; let r: TextModelRequest;"],
    ["quoted table", "const q = 'SELECT name FROM \"public\".\"tenants\"'; let r: TextModelRequest;"],
    ["comma join", "const q = 'SELECT t.name FROM intake_items i, tenants t'; let r: TextModelRequest;"],
    ["FROM ONLY", "const q = 'SELECT name FROM ONLY tenants'; let r: TextModelRequest;"],
    ["session read", "const p = await reads.getBusiness(principal); let r: TextModelRequest;"],
    ["memberProfile", "const p = await memberProfile(tx, tenantId, memberId); let r: TextModelRequest;"],
    ["profile handler", "const p = await getBusinessProfile(tx, id); const req: TextModelRequest = { system: S, input: p };"],
    ["after URL", "const u = 'https://a.test'; const q = 'SELECT tone FROM business_profiles'; model.complete({ system, input: q });"],
  ])("flags %s", (_label, src) => {
    expect(isPromptBuilder(src)).toBe(true);
    expect(otherProfileReads(src).length).toBeGreaterThan(0);
  });

  it("ignores comments/one-read, follows helpers, enforces COMPANY_FACTS_RULE and scans core", async () => {
    const clean = "// business_profiles\nconst c = companyFactsForPrompt(await readCompanyFacts(tx, id)); let r: TextModelRequest;";
    expect([isPromptBuilder(clean), otherProfileReads(clean)]).toEqual([true, []]);
    const root = "/core", synth = new Map([
      [`${root}/agents/builder.ts`, "import { load } from './helper.js'; const req: TextModelRequest = { system: S, input: load(tx) };"],
      [`${root}/agents/helper.ts`, "export const load = (tx) => tx.query('SELECT tone FROM business_profiles');"],
      [`${root}/agents/kill.ts`, "export const killed = (tx) => tx.query('SELECT killed_at FROM tenants');"],
      [`${root}/agents/joined.ts`, "export const n = (tx) => tx.query('SELECT t.name FROM items i JOIN tenants t ON t.tenant_id=i.id');"],
      [`${root}/agents/star.ts`, "export const all = (tx) => tx.query('SELECT * FROM tenants WHERE tenant_id=$1');"],
      [`${root}/agents/both.ts`, "import { n } from './joined.js'; import { all } from './star.js'; let r: TextModelRequest;"],
      [`${root}/agents/clean.ts`, "import { killed } from './kill.js'; const c = companyFactsForPrompt(await readCompanyFacts(tx, id));"
        + " model.complete({ system, input: c });"],
    ]);
    expect(builderViolations(`${root}/agents/builder.ts`, synth, root)).toEqual(["agents/helper.ts: reads business_profiles"]);
    expect(builderViolations(`${root}/agents/both.ts`, synth, root))
      .toEqual(["agents/joined.ts: reads the tenant's name", "agents/star.ts: reads the tenant's name"]);
    expect(builderViolations(`${root}/agents/clean.ts`, synth, root))
      .toEqual(["agents/clean.ts: puts company facts in a prompt without COMPANY_FACTS_RULE"]);

    const files = await coreSources(), builders: string[] = [], violations: string[] = [];
    for (const [file, src] of files) {
      if (!isPromptBuilder(src)) continue;
      builders.push(relative(SOURCE, file));
      violations.push(...builderViolations(file, files));
    }
    expect(builders).toEqual(expect.arrayContaining(["agents/candidates.ts", "templates/suggest.ts", "browser/fake-runner.ts"]));
    expect([...new Set(violations)]).toEqual([]);
    for (const name of ["agents/candidates.ts", "templates/suggest.ts"]) {
      expect(stripComments(files.get(join(SOURCE, name))!)).toMatch(/\breadCompanyFacts\(/);
    }
  });
});
