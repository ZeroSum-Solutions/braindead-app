// Enrichment actions (enrichment.md E-4, E-6, E-7, E-14) run via dispatcher as runtime role.
import {
  applyProfileCommandSchema, attestRegionCommandSchema, blockEnrichmentCommandSchema, Conflict,
  ENRICHMENT_REQUEST_TARGET, enrichmentRequestCommandSchema, TenantDenied,
  unblockEnrichmentCommandSchema, ValidationFailed, type Target,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import type { ActionHandler } from "../actions/dispatch.js";
import { has, one } from "../billing/shared.js";
import { clockInstant, parseOrFail, pgCode, pgConstraint, tenantVisible } from "../crm/rows.js";
import { getWallet } from "../wallet/index.js";
import { enrichmentConfigSchema, enrichmentEnabled, type EnrichmentConfig } from "./config.js";
import {
  enrichmentBlockedNow, enrichmentLock, enrichmentVerdict, FIELD_COLUMNS, loadProfile, loadRequest,
  lockContactEnrichment, PROFILE_COLUMNS, profileRecord, requestRecord, RESULT_COLUMNS, utcDayStart,
  type ProfileRow, type ResultRow,
} from "./rules.js";

export const ENRICHMENT_REQUEST_ACTION = "enrichment.request";
export const ENRICHMENT_BLOCK_ACTION = "contact.enrichment.block";
export const ENRICHMENT_UNBLOCK_ACTION = "contact.enrichment.unblock";
export const REGION_ATTEST_ACTION = "contact.region.attest";
export const PROFILE_APPLY_ACTION = "contact.profile.apply";
export const ENRICHMENT_SOURCE = "enrichment.treg";

const refuse = (code: string) => new Conflict(`Enrichment refused: ${code}`, { reason: code });
function enrichmentConfig(config: unknown): EnrichmentConfig {
  const raw = typeof config === "object" && config !== null ? (config as { enrichment?: unknown }).enrichment : undefined;
  const parsed = enrichmentConfigSchema.safeParse(raw);
  if (!raw || !parsed.success || !enrichmentEnabled(parsed.data)) throw refuse("enrichment_unavailable");
  return parsed.data;
}

const resolveContact = async (tx: Transaction, target: Target): Promise<Target | null> => {
  if (target.type !== "contact") throw new ValidationFailed("This action requires a contact target");
  return (await has(tx, "SELECT 1 FROM crm_contacts WHERE tenant_id=$1 AND id=$2", [target.tenantId, target.id]))
    ? { tenantId: target.tenantId, type: "contact", id: target.id } : null;
};

/** Upserts crm_contact_profile with fixed column names and bumps revision on conflict. */
const upsertProfile = async (
  tx: Transaction, tenantId: string, contactId: string, cols: readonly string[], vals: readonly unknown[],
  at: string, setNulls: readonly string[] = [],
) => {
  const ph = cols.map((_, i) => `$${i + 4}`).join(", ");
  const updates = [...cols.map((c) => `${c}=EXCLUDED.${c}`), ...setNulls.map((c) => `${c}=NULL`),
    "revision=crm_contact_profile.revision+1", "updated_at=EXCLUDED.updated_at"].join(", ");
  return (await one<ProfileRow>(tx,
    `INSERT INTO crm_contact_profile (tenant_id, contact_id, updated_at${cols.length ? `, ${cols.join(", ")}` : ""})
     VALUES ($1,$2,$3${cols.length ? `, ${ph}` : ""})
     ON CONFLICT (tenant_id, contact_id) DO UPDATE SET ${updates} RETURNING ${PROFILE_COLUMNS}`,
    [tenantId, contactId, at, ...vals]))!;
};

const profileMutation = <P extends { contactId: string }>(
  schema: { safeParse: (v: unknown) => { success: true; data: { payload: P } } | { success: false; error: unknown } },
  eventType: string,
  spec: (payload: P, actorId: string, at: string) => { cols?: string[]; vals?: unknown[]; nulls?: string[]; lock?: boolean },
): ActionHandler => ({
  resolveTarget: resolveContact,
  async handle({ tx, command, binding, now }) {
    const { payload } = parseOrFail(schema as Parameters<typeof parseOrFail>[0], command) as { payload: P };
    const at = clockInstant(now);
    const s = spec(payload, binding.actorId, at);
    if (s.lock) await lockContactEnrichment(tx, binding.tenantId, payload.contactId);
    const row = await upsertProfile(tx, binding.tenantId, payload.contactId, s.cols ?? [], s.vals ?? [], at, s.nulls ?? []);
    return { result: profileRecord(row), event: { type: eventType, payload: { contactId: payload.contactId, revision: row.revision } } };
  },
});

export const enrichmentRequestHandler: ActionHandler = {
  async resolveTarget(tx, target) {
    if (target.type !== ENRICHMENT_REQUEST_TARGET) throw new ValidationFailed("Enrichment requests need an enrichment_request target");
    if (!(await tenantVisible(tx, target.tenantId))) return null;
    if (await loadRequest(tx, target.tenantId, target.id))
      throw new Conflict("The request ID is already in use", { reason: "id_in_use" });
    return { tenantId: target.tenantId, type: ENRICHMENT_REQUEST_TARGET, id: target.id };
  },
  async handle({ tx, command, binding, now, config }) {
    const { payload } = parseOrFail(enrichmentRequestCommandSchema, command);
    const settings = enrichmentConfig(config);
    const tenantId = binding.tenantId;
    const at = clockInstant(now);
    const verdict = await enrichmentVerdict(tx, { tenantId, contactId: payload.contactId });
    if (verdict === "no_contact") throw new TenantDenied();
    if (verdict.code !== null) throw refuse(verdict.code);
    const price = settings.prices[payload.op];
    const wallet = await getWallet(tx, tenantId);
    if (wallet.currency !== "usd" || wallet.available < price) throw refuse("insufficient_funds");
    // E-9: tenant UTC-day cap under a tenant-keyed advisory lock.
    await enrichmentLock(tx, `enrichment-day:${tenantId}`);
    const today = (await one<{ n: number }>(tx,
      `SELECT count(*)::int AS n FROM enrichment_requests
        WHERE tenant_id=$1 AND created_at >= $2 AND created_at < $2::timestamptz + interval '1 day'`,
      [tenantId, utcDayStart(now).toISOString()]))!.n;
    if (today >= settings.tenantDailyCap) throw refuse("enrichment_daily_cap");
    await tx.query(
      `INSERT INTO enrichment_requests (tenant_id, id, contact_id, op, domain, price_cents, next_attempt_at, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$7,$7)`,
      [tenantId, payload.requestId, payload.contactId, payload.op, verdict.domain, price, at]);
    const record = requestRecord((await loadRequest(tx, tenantId, payload.requestId))!);
    return {
      result: record,
      event: { type: "enrichment.requested", payload: { requestId: record.id, contactId: record.contactId, op: record.op } },
    };
  },
  mapError: (error) => pgCode(error) === "23505" && pgConstraint(error) === "enrichment_requests_pkey"
    ? new Conflict("The request ID is already in use", { reason: "id_in_use" }) : undefined,
};

export const blockEnrichmentHandler = profileMutation(blockEnrichmentCommandSchema, "contact.enrichment.blocked",
  (p, _actor, at) => ({ cols: ["do_not_enrich_at", "do_not_enrich_reason"], vals: [at, p.reason], lock: true }));
export const unblockEnrichmentHandler = profileMutation(unblockEnrichmentCommandSchema, "contact.enrichment.unblocked",
  () => ({ nulls: ["do_not_enrich_at", "do_not_enrich_reason"] }));
export const attestRegionHandler = profileMutation(attestRegionCommandSchema, "contact.region.attested",
  (_p, actor, at) => ({ cols: ["outside_eu_uk_attested_by", "outside_eu_uk_attested_at"], vals: [actor, at] }));

/** F-4: one source_records row per contact and enrichment source, kept at newest observation. */
async function observeEnrichmentSource(
  tx: Transaction,
  i: { tenantId: string; contactId: string; callId: string; observedAt: Date; actorId: string; recordId: string; at: string },
) {
  await enrichmentLock(tx, `source-record:${i.tenantId}:contact:${i.contactId}:${ENRICHMENT_SOURCE}`);
  const stored = await one<{ id: string; observed_at: Date }>(tx,
    `SELECT id, observed_at FROM source_records
      WHERE tenant_id=$1 AND subject_type='contact' AND subject_id=$2 AND source=$3 FOR UPDATE`,
    [i.tenantId, i.contactId, ENRICHMENT_SOURCE]);
  const observed = i.observedAt.toISOString();
  if (!stored)
    await tx.query(
      `INSERT INTO source_records (tenant_id,id,subject_type,subject_id,source,source_ref,observed_at,
         revision,recorded_by,recorded_at,updated_at) VALUES ($1,$2,'contact',$3,$4,$5,$6,1,$7,$8,$8)`,
      [i.tenantId, i.recordId, i.contactId, ENRICHMENT_SOURCE, i.callId, observed, i.actorId, i.at]);
  else if (i.observedAt.getTime() > stored.observed_at.getTime())
    await tx.query(
      `UPDATE source_records SET source_ref=$3, observed_at=$4, revision=revision+1,
         updated_at=GREATEST($5::timestamptz, recorded_at) WHERE tenant_id=$1 AND id=$2`,
      [i.tenantId, stored.id, i.callId, observed, i.at]);
}

export const applyProfileHandler: ActionHandler = {
  resolveTarget: resolveContact,
  async handle({ tx, command, binding, now, generateId }) {
    const { payload } = parseOrFail(applyProfileCommandSchema, command);
    const tenantId = binding.tenantId;
    const at = clockInstant(now);
    const result = await one<ResultRow>(tx,
      `SELECT ${RESULT_COLUMNS} FROM enrichment_results WHERE tenant_id=$1 AND id=$2`, [tenantId, payload.resultId]);
    if (!result || result.expires_at.getTime() <= now.getTime()) throw refuse("enrichment_result_expired");
    if (result.contact_id !== payload.contactId) throw new TenantDenied();
    // E-6: a later block stops the write even after approval.
    await lockContactEnrichment(tx, tenantId, payload.contactId);
    await loadProfile(tx, tenantId, payload.contactId, true);
    if (await enrichmentBlockedNow(tx, tenantId, payload.contactId)) throw refuse("enrichment_blocked");
    const { column, integer } = FIELD_COLUMNS[result.field];
    const row = await upsertProfile(tx, tenantId, payload.contactId, [column], [integer ? Number(result.value) : result.value], at);
    await observeEnrichmentSource(tx, {
      tenantId, contactId: payload.contactId, callId: result.treg_call_id, actorId: binding.actorId, recordId: generateId(), at,
      observedAt: result.fetched_at.getTime() > now.getTime() ? now : result.fetched_at,
    });
    return {
      result: profileRecord(row),
      event: {
        type: "contact.profile.applied", payload: { contactId: payload.contactId, resultId: payload.resultId, field: result.field },
      },
    };
  },
};

export const enrichmentHandlers: Readonly<Record<string, ActionHandler>> = Object.freeze({
  [ENRICHMENT_REQUEST_ACTION]: enrichmentRequestHandler, [ENRICHMENT_BLOCK_ACTION]: blockEnrichmentHandler,
  [ENRICHMENT_UNBLOCK_ACTION]: unblockEnrichmentHandler, [REGION_ATTEST_ACTION]: attestRegionHandler,
  [PROFILE_APPLY_ACTION]: applyProfileHandler,
});
