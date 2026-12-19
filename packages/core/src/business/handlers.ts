// BP-5..BP-7, BP-9, BP-13, BP-14, BP-18..BP-21: business profile read and update action.
import {
  BUSINESS_PROFILE_TARGET, Conflict, MARKED_FACTS, NotFound, ValidationFailed, updateBusinessProfileCommandSchema,
  type BusinessPolicy, type BusinessProfile, type BusinessProfileChanges, type FactMark, type FactMarks,
  type JsonValue, type Target,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import type { ActionHandler } from "../actions/dispatch.js";
import { clockInstant, iso, parseOrFail, tenantVisible } from "../crm/rows.js";
import { validationError } from "../edge/errors.js";
import { requireMember } from "../members/access.js";
import { zoneKnown } from "../setup/handlers.js";

export const UPDATE_BUSINESS_ACTION = "business.profile.update";
interface ProfileRow {
  display_name: string; legal_name: string | null; phone_e164: string | null; time_zone: string | null;
  currency: string; postal_address: BusinessProfile["postalAddress"]; description: string | null;
  services: string[]; hours: BusinessProfile["hours"]; tone: string | null;
  policies: BusinessPolicy[]; fact_marks: FactMarks; revision: number; updated_at: Date;
}
const COLS = "display_name,legal_name,phone_e164,time_zone,currency,postal_address,description,"
  + "services,hours,tone,policies,fact_marks,revision,updated_at";
const FIELDS: readonly (readonly [keyof BusinessProfileChanges, string, string?])[] = [
  ["displayName", "display_name"], ["legalName", "legal_name"], ["phoneE164", "phone_e164"],
  ["timeZone", "time_zone"], ["currency", "currency"], ["postalAddress", "postal_address", "::jsonb"],
  ["description", "description"], ["services", "services", "::jsonb"], ["hours", "hours", "::jsonb"],
  ["tone", "tone"], ["policies", "policies", "::jsonb"],
];
const toProfile = (r: ProfileRow): BusinessProfile => ({
  displayName: r.display_name, legalName: r.legal_name, phoneE164: r.phone_e164, timeZone: r.time_zone,
  currency: r.currency, postalAddress: r.postal_address, description: r.description, services: r.services,
  hours: r.hours, tone: r.tone, policies: r.policies, factMarks: r.fact_marks, revision: r.revision, updatedAt: iso(r.updated_at),
});
export async function getBusinessProfile(tx: Transaction, tenantId: string): Promise<BusinessProfile> {
  const row = (await tx.query<ProfileRow>(`SELECT ${COLS} FROM business_profiles WHERE tenant_id=$1`, [tenantId])).rows[0];
  if (!row) throw new NotFound();
  return toProfile(row);
}
const canonical = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(canonical) : v !== null && typeof v === "object"
    ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical((v as Record<string, unknown>)[k])])) : v ?? null;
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
export const updateBusinessHandler: ActionHandler = {
  async resolveTarget(tx, t: Target) {
    if (t.type !== BUSINESS_PROFILE_TARGET) throw new ValidationFailed("Business profile actions require a business_profile target");
    return t.id === t.tenantId && await tenantVisible(tx, t.tenantId)
      ? { tenantId: t.tenantId, type: BUSINESS_PROFILE_TARGET, id: t.id } : null;
  },
  // BP-13, BP-14, BP-21: backfill defaults when replaying pre-extension results.
  upgradeStoredResult: async (_tx, res) => res !== null && typeof res === "object" && !Array.isArray(res)
    ? { description: null, services: [], hours: null, tone: null, policies: [], factMarks: {}, ...res } : res,
  async handle({ tx, command, binding, now }) {
    const access = await requireMember(tx, binding.tenantId, binding.actorId, "business");
    const { payload } = parseOrFail(updateBusinessProfileCommandSchema, command);
    const at = clockInstant(now);
    const cur = (await tx.query<ProfileRow>(
      `SELECT ${COLS} FROM business_profiles WHERE tenant_id=$1 FOR UPDATE`, [binding.tenantId])).rows[0];
    if (!cur) throw new NotFound();
    if (cur.revision !== payload.expectedRevision)
      throw new Conflict("The business profile changed", { reason: "stale_revision", currentRevision: cur.revision });
    const { timeZone } = payload.changes;
    if (typeof timeZone === "string" && !(await zoneKnown(tx, timeZone, true)))
      throw validationError("Unknown time zone",
        [{ path: ["changes", "timeZone"], message: "Expected UTC or an IANA time zone name" }]);
    const mark: FactMark = { setBy: access.memberId, setAt: at, revision: cur.revision + 1 };
    const stored: Record<string, unknown> = { ...payload.changes };
    if (payload.changes.policies) stored.policies = payload.changes.policies.map(({ title, text }) =>
      cur.policies.find((p) => p.title === title && p.text === text) ?? { title, text, ...mark });
    const [sets, vals]: [string[], unknown[]] = [[], []];
    for (const [key, col, cast = ""] of FIELDS) {
      if (!(key in stored)) continue;
      const v = stored[key];
      vals.push(v !== null && typeof v === "object" ? JSON.stringify(v) : v ?? null);
      sets.push(`${col}=$${vals.length}${cast}`);
    }
    vals.push(JSON.stringify(nextMarks(cur, payload.changes, mark)), binding.actorId, at, binding.tenantId);
    const n = vals.length;
    sets.push(`fact_marks=$${n - 3}::jsonb`, `updated_by=$${n - 2}`, `updated_at=$${n - 1}`, "revision=revision+1");
    const row = (await tx.query<ProfileRow>(
      `UPDATE business_profiles SET ${sets.join(", ")} WHERE tenant_id=$${n} RETURNING ${COLS}`, vals)).rows[0]!;
    return { result: JSON.parse(JSON.stringify(toProfile(row))) as JsonValue };
  },
};
export const businessHandlers: Readonly<Record<string, ActionHandler>> = Object.freeze({
  [UPDATE_BUSINESS_ACTION]: updateBusinessHandler,
});
