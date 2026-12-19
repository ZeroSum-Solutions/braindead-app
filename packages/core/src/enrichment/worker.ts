// Enrichment worker (enrichment.md E-3, E-5, E-8..E-16). Service role only; tenant_id scoped.
// Three short tx per request: claim (lease), prepare (re-check/cap/reserve), settle; Treg runs outside tx.
import { z } from "zod";
import { ENRICHMENT_FIELDS, ValidationFailed, type EnrichmentField } from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { has, one } from "../billing/shared.js";
import { readClock } from "../booking/slots.js";
import { backoffMs } from "../delivery/policy.js";
import { derivedId } from "../edge/ids.js";
import { captureReservation, heldReservationForJob, releaseReservation, reserveForJob } from "../wallet/index.js";
import { enrichmentConfigSchema, enrichmentEnabled, type EnrichmentConfigInput } from "./config.js";
import { minimizeField } from "./minimize.js";
import type { EnrichmentFields, EnrichmentLookup, EnrichmentOutcome, EnrichmentPort } from "./port.js";
import { refusedCountryInLocation } from "./region.js";
import { enrichmentLock, enrichmentVerdict, utcDayStart } from "./rules.js";

const posMs = z.number().int().positive().max(7 * 86_400_000);
export const enrichmentWorkerConfigSchema = z.strictObject({
  workerId: z.string().min(1).max(200), leaseMs: posMs.default(60_000), providerTimeoutMs: posMs.default(15_000),
  maxAttempts: z.number().int().min(1).max(50).default(6), maxStepErrors: z.number().int().min(1).max(50).default(5),
  backoffBaseMs: posMs.default(30_000), backoffMaxMs: posMs.default(1_800_000), dedupeMarginMs: posMs.default(600_000),
  resultTtlMs: posMs.default(30 * 86_400_000), balanceLowMicro: z.number().int().positive().default(5_000_000),
  balanceCheckEveryMs: posMs.default(3_600_000), whoamiEveryMs: posMs.default(86_400_000),
  enrichment: enrichmentConfigSchema,
}).refine((c) => c.providerTimeoutMs * 2 <= c.leaseMs,
  "providerTimeoutMs must be at most half of leaseMs, so a lease outlives its provider call");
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
const ROW_COLS = "tenant_id, id, contact_id, domain, price_cents, attempts, outcome_unknown, first_attempt_at, treg_call_id, step_errors";
const CLEAR_LEASE = "lease_token=NULL, lease_owner=NULL, lease_expires_at=NULL";
type Terminal = { readonly status: "blocked" | "failed" | "daily_cap" | "insufficient_funds"; readonly reason: string };
type Plan =
  | { readonly kind: "done"; readonly result: EnrichmentStepResult }
  | { readonly kind: "call"; readonly call: Parameters<EnrichmentPort["run"]>[0] }
  | { readonly kind: "lookup"; readonly callId: string | null; readonly onNotFound: Terminal };
type Extra = { callId?: string | null; provider?: string | null; costMicro?: number };
const FIELD_LABELS: Readonly<Record<EnrichmentField, string>> = {
  name: "name", domain: "website", industry: "industry", description: "description",
  employees: "employee count", founded: "founding year", location: "location", linkedin_url: "LinkedIn page",
};
const errText = (t: string) => (t.replaceAll("\u0000", "").trim() || "unknown").slice(0, 200);

export function createEnrichmentWorker(deps: EnrichmentWorkerDeps) {
  const parsed = enrichmentWorkerConfigSchema.safeParse(deps.config);
  if (!parsed.success) throw new ValidationFailed(`Invalid enrichment worker config: ${parsed.error.message}`);
  const [cfg, { port }] = [parsed.data, deps];
  const now = () => new Date(readClock(deps.clock));
  const report = (e: EnrichmentReport) => deps.report?.(e.detail === undefined ? e : { ...e, detail: errText(e.detail) });
  const repRow = (code: EnrichmentReport["code"], r: RequestRow, detail?: string) =>
    report({ code, tenantId: r.tenant_id, requestId: r.id, ...(detail !== undefined ? { detail } : {}) });

  async function withDeadline<T>(work: (signal: AbortSignal) => Promise<T>, onError: (code: string) => T): Promise<T> {
    const ctrl = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<T>((r) => {
      timer = setTimeout(() => { ctrl.abort(); r(onError("provider_timeout")); }, cfg.providerTimeoutMs);
    });
    try {
      return await Promise.race([Promise.resolve().then(() => work(ctrl.signal)).catch(() => onError("provider_error")), timeout]);
    } finally { clearTimeout(timer); }
  }

  let role = { value: null as string | null, at: Number.NEGATIVE_INFINITY };
  async function tokenRole(): Promise<string | null> {
    const t = now().getTime();
    if (role.value !== null && t - role.at < cfg.whoamiEveryMs) return role.value;
    const res = await withDeadline<{ role: string } | null>((signal) => port.whoami({ signal }), () => null);
    if (!res) { report({ code: "treg_whoami_failed" }); return null; }
    role = { value: res.role, at: t };
    if (res.role === "owner") report({ code: "treg_token_is_owner" });
    return res.role;
  }

  const claim = (limit = 10): Promise<Claim[]> => deps.service(async (tx) => {
    const [at, token] = [now(), deps.generateId()];
    const rows = (await tx.query<{ tenant_id: string; id: string }>(`WITH due AS (
        SELECT tenant_id, id FROM enrichment_requests
          WHERE (status IN ('pending','uncertain') AND next_attempt_at <= $1) OR (status='leased' AND lease_expires_at <= $1)
          ORDER BY next_attempt_at, id LIMIT $2 FOR UPDATE SKIP LOCKED)
      UPDATE enrichment_requests r SET status='leased', lease_token=$3, lease_owner=$4, lease_expires_at=$5, updated_at=$1
        FROM due WHERE r.tenant_id=due.tenant_id AND r.id=due.id RETURNING r.tenant_id, r.id`,
    [at, limit, token, cfg.workerId, new Date(at.getTime() + cfg.leaseMs)])).rows;
    return rows.map((r) => ({ tenantId: r.tenant_id, requestId: r.id, leaseToken: token }));
  });
  const lockLeased = (tx: Transaction, l: Claim) => one<RequestRow>(tx,
    `SELECT ${ROW_COLS} FROM enrichment_requests WHERE tenant_id=$1 AND id=$2 AND lease_token=$3 AND status='leased' FOR UPDATE`,
    [l.tenantId, l.requestId, l.leaseToken]);
  const release = async (tx: Transaction, r: RequestRow, at: Date) => {
    const held = await heldReservationForJob(tx, r.tenant_id, "enrichment", r.id);
    if (held) await releaseReservation(tx, { tenantId: r.tenant_id, reservationId: held.id, now: at });
  };
  const finish = async (
    tx: Transaction, r: RequestRow, status: string, reason: string | null, at: Date,
    res: EnrichmentStepResult, x: Extra = {}, rel = true,
  ): Promise<EnrichmentStepResult> => {
    if (rel) await release(tx, r, at);
    await tx.query(`UPDATE enrichment_requests SET status=$3, final_reason=$4, outcome_unknown=false, ${CLEAR_LEASE},
        treg_call_id=coalesce($5, treg_call_id), provider=coalesce($6, provider),
        treg_cost_micro=coalesce($7, treg_cost_micro), updated_at=$8 WHERE tenant_id=$1 AND id=$2`,
    [r.tenant_id, r.id, status, reason, x.callId ?? null, x.provider ?? null, x.costMicro ?? null, at]);
    return res;
  };
  const endTerm = (tx: Transaction, r: RequestRow, t: Terminal, at: Date, rel = true) =>
    finish(tx, r, t.status, t.reason, at, { outcome: "ended", status: t.status, reason: t.reason }, {}, rel);
  const retryLater = async (
    tx: Transaction, r: RequestRow, status: "pending" | "uncertain", reason: string, delayMs: number, at: Date, x: Extra = {},
  ): Promise<EnrichmentStepResult> => {
    await tx.query(`UPDATE enrichment_requests SET status=$3, next_attempt_at=$4, last_error=$5, ${CLEAR_LEASE},
        treg_call_id=coalesce($6, treg_call_id), treg_cost_micro=coalesce($7, treg_cost_micro), updated_at=$8
      WHERE tenant_id=$1 AND id=$2`,
    [r.tenant_id, r.id, status, new Date(at.getTime() + delayMs), errText(reason), x.callId ?? null, x.costMicro ?? null, at]);
    return { outcome: "retry", status, reason };
  };
  const deadLetter = async (tx: Transaction, r: RequestRow, reason: "outcome_unknown" | "worker_error", error: string, at: Date) => {
    await tx.query(`UPDATE enrichment_requests SET status='dead', final_reason=$3, last_error=$4, ${CLEAR_LEASE}, updated_at=$5
      WHERE tenant_id=$1 AND id=$2`, [r.tenant_id, r.id, reason, errText(error), at]);
    repRow(reason === "outcome_unknown" ? "outcome_unknown" : "step_failed", r, error);
    return { outcome: "dead" as const, reason };
  };

  /** E-10 attempt.start: re-checks rules, caps, dedupe window; reserves hold and opens attempt. */
  const prepare = (lease: Claim, roleVal: string | null): Promise<Plan> => deps.service(async (tx) => {
    const row = await lockLeased(tx, lease);
    if (!row) return { kind: "done", result: { outcome: "lost_lease" } };
    const at = now();
    await tx.query("UPDATE enrichment_requests SET lease_expires_at=$3 WHERE tenant_id=$1 AND id=$2",
      [row.tenant_id, row.id, new Date(at.getTime() + cfg.leaseMs)]);
    if (row.step_errors >= cfg.maxStepErrors)
      return { kind: "done", result: await deadLetter(tx, row, "worker_error", "step_errors", at) };
    const stopOrLookup = async (t: Terminal, rel = true): Promise<Plan> => row.outcome_unknown
      ? { kind: "lookup", callId: row.treg_call_id, onNotFound: t } : { kind: "done", result: await endTerm(tx, row, t, at, rel) };
    if (!enrichmentEnabled(cfg.enrichment) || roleVal === "owner")
      return stopOrLookup({ status: "blocked", reason: "enrichment_unavailable" });
    const v = await enrichmentVerdict(tx, { tenantId: row.tenant_id, contactId: row.contact_id, sentDomain: row.domain });
    if (v === "no_contact" || v.code !== null)
      return stopOrLookup({ status: "blocked", reason: v === "no_contact" ? "enrichment_blocked" : v.code });
    if (roleVal === null) return {
      kind: "done",
      result: await retryLater(tx, row, row.outcome_unknown ? "uncertain" : "pending", "whoami_unavailable", cfg.backoffBaseMs, at),
    };
    const windowEnd = row.first_attempt_at ? row.first_attempt_at.getTime() + port.dedupeWindowMs - cfg.dedupeMarginMs : Infinity;
    const windowOpen = now().getTime() + cfg.providerTimeoutMs <= windowEnd;
    if (!windowOpen || (row.attempts >= cfg.maxAttempts && !row.outcome_unknown))
      return stopOrLookup({ status: "failed", reason: windowOpen ? "max_attempts" : "dedupe_window_expired" });
    if (row.first_attempt_at === null) {
      await enrichmentLock(tx, "enrichment-global-day");
      const started = (await one<{ n: number }>(tx, `SELECT count(*)::int AS n FROM enrichment_requests
        WHERE first_attempt_at >= $1 AND first_attempt_at < $1::timestamptz + interval '1 day' AND tenant_id IS NOT NULL`,
      [utcDayStart(at).toISOString()]))!.n;
      if (started >= cfg.enrichment.globalDailyCap)
        return { kind: "done", result: await endTerm(tx, row, { status: "daily_cap", reason: "enrichment_daily_cap" }, at, false) };
    }
    if (!(await heldReservationForJob(tx, row.tenant_id, "enrichment", row.id)) && !row.outcome_unknown) {
      const ok = await reserveForJob(tx, {
        tenantId: row.tenant_id, jobKind: "enrichment", jobId: row.id, reservationId: deps.generateId(),
        amount: row.price_cents, currency: "usd", now: at,
      });
      if (!ok) return {
        kind: "done", result: await endTerm(tx, row, { status: "insufficient_funds", reason: "insufficient_funds" }, at, false),
      };
    }
    await tx.query(`UPDATE enrichment_requests SET attempts=attempts+1, outcome_unknown=true,
      first_attempt_at=coalesce(first_attempt_at,$3), provider=$4, updated_at=$3 WHERE tenant_id=$1 AND id=$2`,
    [row.tenant_id, row.id, at, port.name]);
    return {
      kind: "call",
      call: {
        op: "company.enrich", domain: row.domain, idempotencyKey: `enrichment:${row.id}`,
        priceCents: row.price_cents, tenantId: row.tenant_id,
      },
    };
  });

  /** E-13/E-14: one immutable result row and one id-only pending approval per kept field. */
  async function recordResults(tx: Transaction, row: RequestRow, fields: EnrichmentFields, callId: string, provider: string, at: Date) {
    const [actor, expires] = [derivedId(row.tenant_id, "enrichment", "actor"), new Date(at.getTime() + cfg.resultTtlMs)];
    for (const f of ENRICHMENT_FIELDS) {
      const val = fields[f];
      if (val === undefined || await has(
        tx, "SELECT 1 FROM enrichment_results WHERE tenant_id=$1 AND request_id=$2 AND field=$3", [row.tenant_id, row.id, f])) continue;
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
    if (out.status === "hit") {
      const fields: Partial<Record<EnrichmentField, string>> = {};
      for (const f of ENRICHMENT_FIELDS) {
        const kept = out.fields[f] === undefined ? null : minimizeField(f, out.fields[f], at);
        if (kept !== null) fields[f] = kept;
      }
      if (Object.keys(fields).length === 0)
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
    if (out.status === "miss") return finish(tx, row, "no_match", "no_match", at, { outcome: "no_match", requestId: row.id }, x);
    if (out.status === "rejected") return finish(tx, row, "rejected", "rejected", at, { outcome: "rejected", requestId: row.id }, x);
    if (out.status === "failed") {
      const fatal = out.kind === "route_max_cost" || out.kind === "insufficient_balance";
      if (fatal) repRow(out.kind === "insufficient_balance" ? "treg_balance_empty" : "treg_route_max_cost", row, out.code);
      else if (out.kind === "refused") repRow("treg_refused", row, out.code);
      if (fatal || row.attempts >= cfg.maxAttempts)
        return finish(tx, row, "failed", "enrichment_unavailable", at,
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
      if (looked.status === "charged")
        return finish(tx, row, "answer_lost", "enrichment_unavailable", at,
          { outcome: "answer_lost", requestId: row.id }, { callId: looked.callId });
      return looked.status === "not_found" ? endTerm(tx, row, onNotFound, at) : deadLetter(tx, row, "outcome_unknown", looked.code, at);
    });
  };

  let lastBalanceCheck = -Infinity;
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
    } else if (plan.kind === "lookup") {
      result = await runLookup(lease, plan.callId, `enrichment:${lease.requestId}`, plan.onNotFound);
    }
    if (result.outcome === "lost_lease") report({ code: "lost_lease", tenantId: lease.tenantId, requestId: lease.requestId });
    if (called && result.outcome !== "lost_lease") await checkBalance().catch(() => report({ code: "treg_balance_unreadable" }));
    return result;
  }

  async function noteStepError(lease: Claim, error: unknown): Promise<EnrichmentStepResult> {
    const text = errText(error instanceof Error ? error.message : "step_failed");
    report({ code: "step_failed", tenantId: lease.tenantId, requestId: lease.requestId, detail: text });
    try {
      await deps.service(async (tx) => {
        const at = now();
        await tx.query(`UPDATE enrichment_requests SET step_errors=step_errors+1,
          status=CASE WHEN outcome_unknown THEN 'uncertain' ELSE 'pending' END, next_attempt_at=$4, last_error=$5,
          ${CLEAR_LEASE}, updated_at=$3 WHERE tenant_id=$1 AND id=$2 AND lease_token=$6 AND status='leased'`,
        [lease.tenantId, lease.requestId, at, new Date(at.getTime() + cfg.backoffBaseMs), text, lease.leaseToken]);
      });
    } catch { /* lease expires on its own */ }
    return { outcome: "error", error: text };
  }

  return {
    claim, step, checkBalance, config: cfg,
    async runOnce(options: { claimLimit?: number } = {}) {
      const leases = await claim(options.claimLimit ?? 10);
      const results: EnrichmentStepResult[] = [];
      for (const l of leases) results.push(await step(l).catch((e: unknown) => noteStepError(l, e)));
      return { claimed: leases.length, results };
    },
    purgeExpired: (limit = 1000) => deps.service(async (tx) => (await tx.query(
      `DELETE FROM enrichment_results WHERE (tenant_id, id) IN (
         SELECT tenant_id, id FROM enrichment_results WHERE expires_at <= $1 ORDER BY expires_at LIMIT $2)`,
      [now(), limit])).rowCount ?? 0),
  };
}
export type EnrichmentWorker = ReturnType<typeof createEnrichmentWorker>;
