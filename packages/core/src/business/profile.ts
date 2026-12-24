// BP-5, BP-7, BP-13, BP-14, BP-18..BP-20: how a stored business profile is read, locked and saved.
import {
  Conflict, MARKED_FACTS, NotFound, type BusinessPolicy, type BusinessProfile, type BusinessProfileChanges, type FactMark,
  type FactMarks,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { asObj, qFirst } from "../common.js";
import { iso } from "../crm/rows.js";

export interface ProfileRow {
  display_name: string; legal_name: string | null; phone_e164: string | null; time_zone: string | null; currency: string;
  postal_address: BusinessProfile["postalAddress"]; description: string | null; services: string[]; hours: BusinessProfile["hours"];
  tone: string | null; policies: BusinessPolicy[]; fact_marks: FactMarks; revision: number; updated_at: Date;
}
const COLS = "display_name,legal_name,phone_e164,time_zone,currency,postal_address,description,"
  + "services,hours,tone,policies,fact_marks,revision,updated_at";
const FIELDS: readonly (readonly [keyof BusinessProfileChanges, string, string?])[] = [
  ["displayName", "display_name"], ["legalName", "legal_name"], ["phoneE164", "phone_e164"], ["timeZone", "time_zone"],
  ["currency", "currency"], ["postalAddress", "postal_address", "::jsonb"], ["description", "description"],
  ["services", "services", "::jsonb"], ["hours", "hours", "::jsonb"], ["tone", "tone"], ["policies", "policies", "::jsonb"],
];
const toProfile = (r: ProfileRow): BusinessProfile => ({
  displayName: r.display_name, legalName: r.legal_name, phoneE164: r.phone_e164, timeZone: r.time_zone, currency: r.currency,
  postalAddress: r.postal_address, description: r.description, services: r.services, hours: r.hours, tone: r.tone,
  policies: r.policies, factMarks: r.fact_marks, revision: r.revision, updatedAt: iso(r.updated_at),
});
export async function getBusinessProfile(tx: Transaction, tenantId: string): Promise<BusinessProfile> {
  const row = await qFirst<ProfileRow>(tx, `SELECT ${COLS} FROM business_profiles WHERE tenant_id=$1`, [tenantId]);
  if (!row) throw new NotFound();
  return toProfile(row);
}
const canonical = (v: unknown): unknown => Array.isArray(v) ? v.map(canonical) : asObj(v)
  ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, canonical((v as Record<string, unknown>)[k])])) : v ?? null;
const same = (a: unknown, b: unknown) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
// BP-19, BP-20: mark every changed (including cleared) fact with saving owner, instant and revision.
function nextMarks(cur: ProfileRow, changes: BusinessProfileChanges, mark: FactMark): FactMarks {
  const marks = { ...cur.fact_marks } as Record<string, FactMark>;
  const before: Record<(typeof MARKED_FACTS)[number], unknown> = {
    displayName: cur.display_name, description: cur.description, services: cur.services, timeZone: cur.time_zone,
    hours: cur.hours, tone: cur.tone, policies: cur.policies.map(({ title, text }) => ({ title, text })),
  };
  for (const key of MARKED_FACTS) if (key in changes && !same(changes[key], before[key])) marks[key] = mark;
  return marks as FactMarks;
}
export async function lockProfile(tx: Transaction, tenantId: string): Promise<ProfileRow> {
  const cur = await qFirst<ProfileRow>(tx, `SELECT ${COLS} FROM business_profiles WHERE tenant_id=$1 FOR UPDATE`, [tenantId]);
  if (!cur) throw new NotFound();
  return cur;
}
/** BP-7: refuse a save made against another revision than the locked one. */
export function expectRevision(cur: ProfileRow, expectedRevision: number): void {
  if (cur.revision !== expectedRevision)
    throw new Conflict("The business profile changed", { reason: "stale_revision", currentRevision: cur.revision });
}
/** Save changes over the locked row in one update: one new revision, and the owner's mark on each changed fact. */
export async function saveProfile(tx: Transaction, save: {
  readonly tenantId: string; readonly actorId: string; readonly memberId: string; readonly at: string;
  readonly cur: ProfileRow; readonly changes: BusinessProfileChanges;
}): Promise<BusinessProfile> {
  const { cur, changes, at } = save, mark: FactMark = { setBy: save.memberId, setAt: at, revision: cur.revision + 1 };
  const stored: Record<string, unknown> = { ...changes };
  if (changes.policies) stored.policies = changes.policies.map(({ title, text }) =>
    cur.policies.find((p) => p.title === title && p.text === text) ?? { title, text, ...mark });
  const [sets, vals]: [string[], unknown[]] = [[], []];
  for (const [key, col, cast = ""] of FIELDS) {
    if (!(key in stored)) continue;
    vals.push(stored[key] !== null && typeof stored[key] === "object" ? JSON.stringify(stored[key]) : stored[key] ?? null);
    sets.push(`${col}=$${vals.length}${cast}`);
  }
  vals.push(JSON.stringify(nextMarks(cur, changes, mark)), save.actorId, at, save.tenantId);
  const n = vals.length;
  sets.push(`fact_marks=$${n - 3}::jsonb`, `updated_by=$${n - 2}`, `updated_at=$${n - 1}`, "revision=revision+1");
  const saved = await qFirst<ProfileRow>(tx, `UPDATE business_profiles SET ${sets.join(", ")} WHERE tenant_id=$${n} RETURNING ${COLS}`, vals);
  if (!saved) throw new NotFound("The business profile is missing");
  return toProfile(saved);
}
