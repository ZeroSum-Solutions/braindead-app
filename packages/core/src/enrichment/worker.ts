// Enrichment worker (enrichment.md E-3, E-5, E-8..E-16). Service role only; tenant_id scoped.
// Three short tx per request: claim (lease), prepare (re-check/cap/reserve), settle; Treg runs outside tx.
import { z } from "zod";
import { ENRICHMENT_FIELDS, ValidationFailed, type EnrichmentField } from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { readClock } from "../booking/slots.js";
import { qFirst, qHit, safeReport } from "../common.js";
import {
  boundedErr, createLeasedOps, LEASE_HALF_MSG, leasedWorkerConfigShape, leaseHalfRule,
  parseWorkerConfig, posMs, runLeasedSteps, runWithDeadline,
} from "../delivery/http.js";
import { backoffMs } from "../delivery/policy.js";
import { derivedId } from "../edge/ids.js";
import { captureReservation, heldReservationForJob, releaseReservation, reserveForJob } from "../wallet/index.js";
import { enrichmentConfigSchema, enrichmentEnabled, type EnrichmentConfigInput } from "./config.js";
import { minimizeField } from "./minimize.js";
import type { EnrichmentFields, EnrichmentLookup, EnrichmentOutcome, EnrichmentPort } from "./port.js";
import { refusedCountryInLocation } from "./region.js";
import { enrichmentLock, enrichmentVerdict, utcDayStart } from "./rules.js";

export const enrichmentWorkerConfigSchema = z.strictObject({
  ...leasedWorkerConfigShape(),
  resultTtlMs: z.number().int().positive().max(7 * 86_400_000).default(30 * 86_400_000),
  balanceLowMicro: z.number().int().positive().default(5_000_000),
  balanceCheckEveryMs: posMs(3_600_000), whoamiEveryMs: posMs(86_400_000), enrichment: enrichmentConfigSchema,
}).refine(leaseHalfRule, LEASE_HALF_MSG);
export type EnrichmentWorkerConfig = z.input<typeof enrichmentWorkerConfigSchema>;
export interface EnrichmentReport {
  readonly code: "treg_balance_low" | "treg_balance_empty" | "treg_token_is_owner" | "treg_whoami_failed"
    | "treg_route_max_cost" | "treg_refused" | "treg_cost_over_cap" | "treg_balance_unreadable"
    | "step_failed" | "lost_lease" | "outcome_unknown";
  readonly tenantId?: string; readonly requestId?: string; readonly balanceMicro?: number; readonly detail?: string;
}
export interface EnrichmentWorkerDeps {
  readonly service: <T>(work: (tx: Transaction) => Promise<T>) => Promise<T>;
  readonly port: EnrichmentPort; readonly clock: { now(): Date }; readonly generateId: () => string;
  readonly config: Omit<EnrichmentWorkerConfig, "enrichment"> & { readonly enrichment: EnrichmentConfigInput };
  readonly report?: (event: EnrichmentReport) => void;
}
export interface Claim { readonly tenantId: string; readonly requestId: string; readonly leaseToken: string }
export type EnrichmentStepResult =
  | { readonly outcome: "succeeded" | "no_match" | "rejected" | "answer_lost" | "region_blocked_after_call"; readonly requestId: string }
  | { readonly outcome: "ended"; readonly status: string; readonly reason: string }
  | { readonly outcome: "retry"; readonly status: "pending" | "uncertain"; readonly reason: string }
  | { readonly outcome: "dead"; readonly reason: string }
  | { readonly outcome: "lost_lease" } | { readonly outcome: "error"; readonly error: string };

interface RequestRow {
  tenant_id: string; id: string; contact_id: string; domain: string; price_cents: number; attempts: number;
  outcome_unknown: boolean; first_attempt_at: Date | null; treg_call_id: string | null; step_errors: number;
}
const TABLE = "enrichment_requests" as const;
const ROW_COLS = "tenant_id, id, contact_id, domain, price_cents, attempts, outcome_unknown, first_attempt_at, treg_call_id, step_errors";
type Terminal = { readonly status: "blocked" | "failed" | "daily_cap" | "insufficient_funds"; readonly reason: string };
type Plan = { readonly kind: "done"; readonly result: EnrichmentStepResult }
  | { readonly kind: "call"; readonly call: Parameters<EnrichmentPort["run"]>[0] }
  | { readonly kind: "lookup"; readonly callId: string | null; readonly onNotFound: Terminal };
type Extra = { callId?: string | null; provider?: string | null; costMicro?: number };
const FIELD_LABELS: Readonly<Record<EnrichmentField, string>> = {
  name: "name", domain: "website", industry: "industry", description: "description",
  employees: "employee count", founded: "founding year", location: "location", linkedin_url: "LinkedIn page",
};

export function createEnrichmentWorker(deps: EnrichmentWorkerDeps) {
  const cfg = parseWorkerConfig(enrichmentWorkerConfigSchema, deps.config, "enrichment", ValidationFailed);
  const { port } = deps, now = () => new Date(readClock(deps.clock));
  const ops = createLeasedOps<RequestRow>(deps.service, TABLE, ROW_COLS, cfg, now, deps.generateId);
  const report = (e: EnrichmentReport) => safeReport(deps.report, e.detail === undefined ? e : { ...e, detail: boundedErr(e.detail) });
  const repRow = (code: EnrichmentReport["code"], r: RequestRow, detail?: string) =>
    report({ code, tenantId: r.tenant_id, requestId: r.id, ...(detail !== undefined ? { detail } : {}) });
  const withDeadline = <T>(work: (signal: AbortSignal) => Promise<T>, onErr: (code: string) => T) =>
    runWithDeadline(cfg.providerTimeoutMs, work, () => onErr("provider_timeout"), () => onErr("provider_error"));

  let role = { value: null as string | null, at: -Infinity }, lastBalanceCheck = -Infinity;
  async function tokenRole(): Promise<string | null> {
    const t = now().getTime();
    if (role.value !== null && t - role.at < cfg.whoamiEveryMs) return role.value;
    const res = await withDeadline<{ role: string } | null>((signal) => port.whoami({ signal }), () => null);
    if (!res) { report({ code: "treg_whoami_failed" }); return null; }
    role = { value: res.role, at: t };
    if (res.role === "owner") report({ code: "treg_token_is_owner" });
    return res.role;
  }
  const claim = async (limit = 10): Promise<Claim[]> =>
    (await ops.claim(limit)).map((r) => ({ tenantId: r.tenantId, requestId: r.id, leaseToken: r.leaseToken }));
  const lockLeased = (tx: Transaction, l: Claim) => ops.lock(tx, l.tenantId, l.requestId, l.leaseToken);
  const release = async (tx: Transaction, r: RequestRow, at: Date) => {
    const held = await heldReservationForJob(tx, r.tenant_id, "enrichment", r.id);
    if (held) await releaseReservation(tx, { tenantId: r.tenant_id, reservationId: held.id, now: at });
  };
  const finish = async (
    tx: Transaction, r: RequestRow, status: string, reason: string | null, at: Date,
    res: EnrichmentStepResult, x: Extra = {}, rel = true,
  ): Promise<EnrichmentStepResult> => {
    if (rel) await release(tx, r, at);
    await ops.clear(tx, r, at, `status=$4, final_reason=$5, outcome_unknown=false,
      treg_call_id=coalesce($6, treg_call_id), provider=coalesce($7, provider), treg_cost_micro=coalesce($8, treg_cost_micro)`,
    [status, reason, x.callId ?? null, x.provider ?? null, x.costMicro ?? null]);
    return res;
  };
  const endTerm = (tx: Transaction, r: RequestRow, t: Terminal, at: Date, rel = true) =>
    finish(tx, r, t.status, t.reason, at, { outcome: "ended", status: t.status, reason: t.reason }, {}, rel);
  const retryLater = async (
    tx: Transaction, r: RequestRow, status: "pending" | "uncertain", reason: string, delayMs: number, at: Date, x: Extra = {},
  ): Promise<EnrichmentStepResult> => {
    await ops.clear(tx, r, at, `status=$4, next_attempt_at=$5, last_error=$6,
      treg_call_id=coalesce($7, treg_call_id), treg_cost_micro=coalesce($8, treg_cost_micro)`,
    [status, new Date(at.getTime() + delayMs), boundedErr(reason), x.callId ?? null, x.costMicro ?? null]);
    return { outcome: "retry", status, reason };
  };
  const deadLetter = async (tx: Transaction, r: RequestRow, reason: "outcome_unknown" | "worker_error", error: string, at: Date) => {
    await ops.clear(tx, r, at, "status='dead', final_reason=$4, last_error=$5", [reason, boundedErr(error)]);
    repRow(reason === "outcome_unknown" ? "outcome_unknown" : "step_failed", r, error);
    return { outcome: "dead" as const, reason };
  };
  /** E-10 attempt.start: re-checks rules, caps, dedupe window; reserves hold and opens attempt. */
  const prepare = (lease: Claim, roleVal: string | null): Promise<Plan> => deps.service(async (tx) => {
    const row = await lockLeased(tx, lease);
    if (!row) return { kind: "done", result: { outcome: "lost_lease" } };
    const at = now();
    await ops.extend(tx, row, at);
    if (row.step_errors >= cfg.maxStepErrors)
      return { kind: "done", result: await deadLetter(tx, row, "worker_error", "step_errors", at) };
    const stopOrLookup = async (t: Terminal, rel = true): Promise<Plan> => row.outcome_unknown
      ? { kind: "lookup", callId: row.treg_call_id, onNotFound: t } : { kind: "done", result: await endTerm(tx, row, t, at, rel) };
    if (!enrichmentEnabled(cfg.enrichment) || roleVal === "owner")
      return stopOrLookup({ status: "blocked", reason: "enrichment_unavailable" });
    const v = await enrichmentVerdict(tx, { tenantId: row.tenant_id, contactId: row.contact_id, sentDomain: row.domain });
    if (v === "no_contact" || v.code !== null)
      return stopOrLookup({ status: "blocked", reason: v === "no_contact" ? "enrichment_blocked" : v.code });
    if (roleVal === null) return { kind: "done", result: await retryLater(
      tx, row, row.outcome_unknown ? "uncertain" : "pending", "whoami_unavailable", cfg.backoffBaseMs, at) };
    const windowEnd = row.first_attempt_at ? row.first_attempt_at.getTime() + port.dedupeWindowMs - cfg.dedupeMarginMs : Infinity;
    const windowOpen = now().getTime() + cfg.providerTimeoutMs <= windowEnd;
    if (!windowOpen || (row.attempts >= cfg.maxAttempts && !row.outcome_unknown))
      return stopOrLookup({ status: "failed", reason: windowOpen ? "max_attempts" : "dedupe_window_expired" });
    if (row.first_attempt_at === null) {
      await enrichmentLock(tx, "enrichment-global-day");
      const started = (await qFirst<{ n: number }>(tx, `SELECT count(*)::int AS n FROM enrichment_requests
        WHERE first_attempt_at >= $1 AND first_attempt_at < $1::timestamptz + interval '1 day' AND tenant_id IS NOT NULL`,
      [utcDayStart(at).toISOString()]))!.n;
      if (started >= cfg.enrichment.globalDailyCap)
        return { kind: "done", result: await endTerm(tx, row, { status: "daily_cap", reason: "enrichment_daily_cap" }, at, false) };
    }
    if (!(await heldReservationForJob(tx, row.tenant_id, "enrichment", row.id)) && !row.outcome_unknown) {
      const ok = await reserveForJob(tx, { tenantId: row.tenant_id, jobKind: "enrichment", jobId: row.id,
        reservationId: deps.generateId(), amount: row.price_cents, currency: "usd", now: at });
      if (!ok) return { kind: "done",
        result: await endTerm(tx, row, { status: "insufficient_funds", reason: "insufficient_funds" }, at, false) };
    }
    await tx.query(`UPDATE enrichment_requests SET attempts=attempts+1, outcome_unknown=true,
      first_attempt_at=coalesce(first_attempt_at,$3), provider=$4, updated_at=$3 WHERE tenant_id=$1 AND id=$2`,
    [row.tenant_id, row.id, at, port.name]);
    return { kind: "call", call: { op: "company.enrich", domain: row.domain,
      idempotencyKey: `enrichment:${row.id}`, priceCents: row.price_cents, tenantId: row.tenant_id } };
  });
  /** E-13/E-14: one immutable result row and one id-only pending approval per kept field. */
  async function recordResults(tx: Transaction, row: RequestRow, fields: EnrichmentFields, callId: string, provider: string, at: Date) {
    const [actor, expires] = [derivedId(row.tenant_id, "enrichment", "actor"), new Date(at.getTime() + cfg.resultTtlMs)];
    for (const f of ENRICHMENT_FIELDS) {
      const val = fields[f];
      if (val === undefined || await qHit(tx,
        "SELECT 1 FROM enrichment_results WHERE tenant_id=$1 AND request_id=$2 AND field=$3", [row.tenant_id, row.id, f])) continue;
      const [resultId, approvalId] = [deps.generateId(), deps.generateId()];
      await tx.query(`INSERT INTO approvals (tenant_id,id,action_type,target_type,target_id,payload,summary,
          requested_by,requested_at,expires_at) VALUES ($1,$2,'contact.profile.apply','contact',$3,$4,$5,$6,$7,$8)`,
      [row.tenant_id, approvalId, row.contact_id, JSON.stringify({ contactId: row.contact_id, resultId }),
        `Save the company ${FIELD_LABELS[f]} found for this contact`, actor, at, expires]);
      await tx.query(`INSERT INTO enrichment_results (tenant_id, id, request_id, contact_id, field, value, provider, treg_call_id,
        approval_id, fetched_at, expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [row.tenant_id, resultId, row.id, row.contact_id, f, val, provider, callId, approvalId, at, expires]);
    }
  }
  const SIMPLE_OUTCOME: Partial<Record<EnrichmentOutcome["status"], "no_match" | "rejected">> = {
    miss: "no_match", rejected: "rejected",
  };
  const settle = (lease: Claim, out: EnrichmentOutcome): Promise<EnrichmentStepResult> => deps.service(async (tx) => {
    const row = await lockLeased(tx, lease);
    if (!row) return { outcome: "lost_lease" };
    const at = now();
    if ("costMicro" in out && out.costMicro > row.price_cents * 10_000)
      repRow("treg_cost_over_cap", row, `cost ${out.costMicro} micro over cap ${row.price_cents * 10_000}`);
    const x: Extra = {
      ...("callId" in out ? { callId: out.callId } : {}), ...("provider" in out ? { provider: out.provider } : {}),
      ...("costMicro" in out ? { costMicro: out.costMicro } : {}),
    };
    const simple = SIMPLE_OUTCOME[out.status];
    if (simple) return finish(tx, row, simple, simple, at, { outcome: simple, requestId: row.id }, x);
    if (out.status === "hit") {
      const fields: Partial<Record<EnrichmentField, string>> = {};
      for (const f of ENRICHMENT_FIELDS) {
        const kept = out.fields[f] === undefined ? null : minimizeField(f, out.fields[f], at);
        if (kept !== null) fields[f] = kept;
      }
      if (!Object.keys(fields).length)
        return finish(tx, row, "no_match", "no_match", at, { outcome: "no_match", requestId: row.id }, x);
      const country = fields.location ? refusedCountryInLocation(fields.location) : null;
      if (country) {
        await tx.query(`INSERT INTO crm_contact_profile (tenant_id, contact_id, country, updated_at) VALUES ($1,$2,$3,$4)
          ON CONFLICT (tenant_id, contact_id) DO UPDATE SET country=EXCLUDED.country,
            revision=crm_contact_profile.revision+1, updated_at=EXCLUDED.updated_at`,
        [row.tenant_id, row.contact_id, country, at]);
        return finish(tx, row, "region_blocked_after_call", "enrichment_region_blocked", at,
          { outcome: "region_blocked_after_call", requestId: row.id }, x);
      }
      const held = await heldReservationForJob(tx, row.tenant_id, "enrichment", row.id);
      if (held) await captureReservation(tx, { tenantId: row.tenant_id, reservationId: held.id, ledgerId: deps.generateId(), now: at });
      await recordResults(tx, row, fields, out.callId, out.provider, at);
      return finish(tx, row, "succeeded", null, at, { outcome: "succeeded", requestId: row.id }, x, false);
    }
    if (out.status === "failed") {
      const fatal = out.kind === "route_max_cost" || out.kind === "insufficient_balance";
      const rep: Partial<Record<typeof out.kind, EnrichmentReport["code"]>> = {
        insufficient_balance: "treg_balance_empty", route_max_cost: "treg_route_max_cost", refused: "treg_refused",
      };
      if (rep[out.kind]) repRow(rep[out.kind]!, row, out.code);
      if (fatal || row.attempts >= cfg.maxAttempts) return finish(tx, row, "failed", "enrichment_unavailable", at,
        { outcome: "ended", status: "failed", reason: "enrichment_unavailable" }, x);
      await tx.query("UPDATE enrichment_requests SET outcome_unknown=false WHERE tenant_id=$1 AND id=$2", [row.tenant_id, row.id]);
      const delay = Math.max(backoffMs(row.attempts, cfg.backoffBaseMs, cfg.backoffMaxMs), (out.retryAfterS ?? 0) * 1000);
      return retryLater(tx, row, "pending", out.code, delay, at, x);
    }
    const [code, delay] = out.status === "uncertain"
      ? [out.code, backoffMs(row.attempts, cfg.backoffBaseMs, cfg.backoffMaxMs)] : ["key_expired", cfg.backoffBaseMs];
    return retryLater(tx, row, "uncertain", code, delay, at);
  });
  const runLookup = async (lease: Claim, callId: string | null, idempotencyKey: string, onNotFound: Terminal) => {
    const looked = await withDeadline<EnrichmentLookup>(
      (signal) => port.lookup({ callId, idempotencyKey }, { signal }), (code) => ({ status: "unknown", code }));
    return deps.service(async (tx) => {
      const row = await lockLeased(tx, lease);
      if (!row) return { outcome: "lost_lease" as const };
      const at = now();
      if (looked.status === "charged") return finish(tx, row, "answer_lost", "enrichment_unavailable", at,
        { outcome: "answer_lost", requestId: row.id }, { callId: looked.callId });
      return looked.status === "not_found" ? endTerm(tx, row, onNotFound, at) : deadLetter(tx, row, "outcome_unknown", looked.code, at);
    });
  };
  async function checkBalance(): Promise<void> {
    const t = now().getTime();
    if (t - lastBalanceCheck < cfg.balanceCheckEveryMs) return;
    lastBalanceCheck = t;
    const res = await withDeadline<{ balanceMicro: number } | null>((signal) => port.balance({ signal }), () => null);
    if (!res) report({ code: "treg_balance_unreadable" });
    else if (res.balanceMicro < cfg.balanceLowMicro) report({ code: "treg_balance_low", balanceMicro: res.balanceMicro });
  }
  async function step(lease: Claim): Promise<EnrichmentStepResult> {
    const plan = await prepare(lease, await tokenRole());
    let [result, called]: [EnrichmentStepResult, boolean] = [plan.kind === "done" ? plan.result : { outcome: "lost_lease" }, false];
    if (plan.kind === "call") {
      const out = await withDeadline<EnrichmentOutcome>(
        (signal) => port.run(plan.call, { signal }), (code) => ({ status: "uncertain", code }));
      called = true;
      result = out.status === "key_expired"
        ? await runLookup(lease, out.callId, plan.call.idempotencyKey, { status: "failed", reason: "enrichment_unavailable" })
        : await settle(lease, out);
    } else if (plan.kind === "lookup")
      result = await runLookup(lease, plan.callId, `enrichment:${lease.requestId}`, plan.onNotFound);
    if (result.outcome === "lost_lease") report({ code: "lost_lease", tenantId: lease.tenantId, requestId: lease.requestId });
    if (called && result.outcome !== "lost_lease") await checkBalance().catch(() => report({ code: "treg_balance_unreadable" }));
    return result;
  }
  const noteStepError = async (lease: Claim, error: unknown): Promise<EnrichmentStepResult> => {
    const text = boundedErr(error instanceof Error ? error.message : "step_failed");
    report({ code: "step_failed", tenantId: lease.tenantId, requestId: lease.requestId, detail: text });
    await ops.noteError(lease.tenantId, lease.requestId, lease.leaseToken, text);
    return { outcome: "error", error: text };
  };
  return {
    claim, step, checkBalance, config: cfg,
    async runOnce(options: { claimLimit?: number } = {}) {
      const leases = await claim(options.claimLimit ?? 10);
      return { claimed: leases.length, results: await runLeasedSteps(leases, step, noteStepError) };
    },
    purgeExpired: (limit = 1000) => deps.service(async (tx) => (await tx.query(
      `DELETE FROM enrichment_results WHERE (tenant_id, id) IN (
         SELECT tenant_id, id FROM enrichment_results WHERE expires_at <= $1 ORDER BY expires_at LIMIT $2)`,
      [now(), limit])).rowCount ?? 0),
  };
}
export type EnrichmentWorker = ReturnType<typeof createEnrichmentWorker>;
