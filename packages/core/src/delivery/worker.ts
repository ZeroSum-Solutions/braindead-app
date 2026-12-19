// M3d delivery worker (delivery.md D-2..D-8). Service role; tenant_id in every statement.
// Three short transactions per delivery: claim -> prepare -> (provider call) -> record.
import { z } from "zod";
import {
  Conflict, MESSAGE_SEND_REQUESTED, messageSendRequestedSchema, NotFound, ValidationFailed,
  type DeliveryChannel, type DeliveryFinalReason, type DeliveryPurpose,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { readClock } from "../booking/slots.js";
import { captureReservation, heldReservation, releaseReservation, reserveFunds } from "../wallet/index.js";
import { parseWorkerConfig, runWithDeadline } from "./http.js";
import {
  backoffMs, channelDestination, consentBlock, deliveryContentDigest, deliveryPrice, type ConsentStatus,
} from "./policy.js";
import type {
  DeliveryApprovals, DeliveryProvider, ProviderLookupOutcome, ProviderSendOutcome, ProviderSendRequest,
} from "./provider.js";
import { signUnsubscribeToken } from "./unsubscribe.js";

const positiveMs = (def: number) => z.number().int().positive().max(7 * 86_400_000).default(def);
const cnt = (max: number, def: number) => z.number().int().min(1).max(max).default(def);
export const deliveryWorkerConfigSchema = z.strictObject({
  workerId: z.string().min(1).max(200),
  leaseMs: positiveMs(60_000), providerTimeoutMs: positiveMs(15_000),
  maxAttempts: cnt(50, 6), maxStepErrors: cnt(50, 5),
  backoffBaseMs: positiveMs(30_000), backoffMaxMs: positiveMs(1_800_000), dedupeMarginMs: positiveMs(600_000),
  pricing: z.strictObject({
    currency: z.string().regex(/^[a-z]{3}$/).default("usd"),
    email: z.number().int().positive(), smsSegment: z.number().int().positive(),
  }),
  unsubscribe: z.strictObject({ secret: z.string().min(32), baseUrl: z.url({ protocol: /^https?$/ }) }),
  smsOptOutText: z.string().min(1).max(100).default("Reply STOP to opt out."),
}).refine((c) => c.providerTimeoutMs * 2 <= c.leaseMs,
  "providerTimeoutMs must be at most half of leaseMs, so a lease outlives its provider call");
export type DeliveryWorkerConfig = z.input<typeof deliveryWorkerConfigSchema>;

export type DeliveryReport =
  | { readonly kind: "invalid_event" | "ingest_deferred"; readonly tenantId: string; readonly outboxId: string; readonly error: string }
  | { readonly kind: "lost_lease"; readonly tenantId: string; readonly deliveryId: string }
  | { readonly kind: "step_failed"; readonly tenantId: string; readonly deliveryId: string; readonly error: string };
export interface DeliveryWorkerDeps {
  readonly service: <T>(work: (tx: Transaction) => Promise<T>) => Promise<T>;
  readonly providers: Readonly<Record<DeliveryChannel, DeliveryProvider>>;
  readonly approvals: DeliveryApprovals;
  readonly clock: { now(): Date };
  readonly generateId: () => string;
  readonly config: DeliveryWorkerConfig;
  readonly report?: (event: DeliveryReport) => void;
  readonly onSettled?: (
    tx: Transaction, tenantId: string, messageId: string, outcome: "sent" | "failed", at: Date,
  ) => Promise<void>;
}
export interface Claim { readonly tenantId: string; readonly deliveryId: string; readonly leaseToken: string }
export type StepResult =
  | { readonly outcome: "sent"; readonly providerMessageId: string }
  | { readonly outcome: "blocked" | "dead"; readonly reason: DeliveryFinalReason }
  | { readonly outcome: "retry"; readonly status: "pending" | "uncertain"; readonly reason: string }
  | { readonly outcome: "lost_lease" }
  | { readonly outcome: "error"; readonly error: string };

interface StoredRequest { subject: string | null; text: string; headers: Record<string, string> }
interface DeliveryRow {
  tenant_id: string; id: string; message_id: string; channel: DeliveryChannel; purpose: DeliveryPurpose;
  contact_id: string; action_id: string; subject: string | null; body: string; outcome_unknown: boolean;
  attempts: number; first_attempt_at: Date | null; idempotency_key: string; recipient_address: string | null;
  bound_address: string | null; provider: string | null; request: StoredRequest | null; step_errors: number;
}
type Terminal = { readonly status: "blocked" | "dead"; readonly reason: DeliveryFinalReason };
type LookupPlan = {
  readonly kind: "lookup"; readonly onNotFound: Terminal;
  readonly channel: DeliveryChannel; readonly key: string; readonly startedAt: Date;
};
type Plan =
  | { readonly kind: "done"; readonly result: StepResult }
  | { readonly kind: "send"; readonly attempt: number; readonly request: ProviderSendRequest }
  | LookupPlan;

const boundedText = (text: string, max: number) => (text.replaceAll("\u0000", "").trim() || "unknown").slice(0, max);
const errorText = (code: string) => boundedText(code, 200);
const ROW_COLS = `tenant_id, id, message_id, channel, purpose, contact_id, action_id, subject, body, outcome_unknown,
  attempts, first_attempt_at, idempotency_key, recipient_address, bound_address, provider, request, step_errors`;
const CLEAR_LEASE = "lease_token=NULL, lease_owner=NULL, lease_expires_at=NULL";

/** D-2: PG class 22/23 errors recur for the event; transient failures stay unprocessed. */
export const isPermanentIngestError = (error: unknown): boolean => {
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  return typeof code === "string" && /^(22|23)[0-9A-Z]{3}$/.test(code);
};

export function createDeliveryWorker(deps: DeliveryWorkerDeps) {
  const config = parseWorkerConfig(deliveryWorkerConfigSchema, deps.config, "delivery", ValidationFailed);
  const now = () => new Date(readClock(deps.clock));
  const provider = (ch: DeliveryChannel) => {
    const found = deps.providers[ch];
    if (!found) throw new ValidationFailed(`No delivery provider for ${ch}`);
    return found;
  };
  provider("email");
  provider("sms");

  const withDeadline = <T>(work: (s: AbortSignal) => Promise<T>, onErr: (code: string) => T) =>
    runWithDeadline(config.providerTimeoutMs, work, () => onErr("provider_timeout"),
      (e) => onErr(e instanceof Error ? `provider_error: ${e.message}` : "provider_error"));
  const withLeased = <T>(lease: Claim, lost: () => T, fn: (tx: Transaction, row: DeliveryRow, at: Date) => Promise<T>) =>
    deps.service(async (tx) => {
      const row = (await tx.query<DeliveryRow>(
        `SELECT ${ROW_COLS} FROM message_deliveries WHERE tenant_id=$1 AND id=$2 AND lease_token=$3 AND status='leased' FOR UPDATE`,
        [lease.tenantId, lease.deliveryId, lease.leaseToken])).rows[0];
      return row ? fn(tx, row, now()) : lost();
    });
  const nextAttempt = async (tx: Transaction, row: DeliveryRow) =>
    (await tx.query<{ next: number }>(
      "SELECT coalesce(max(attempt),0)+1 AS next FROM message_delivery_attempts WHERE tenant_id=$1 AND delivery_id=$2",
      [row.tenant_id, row.id])).rows[0]!.next;
  const releaseHeld = async (tx: Transaction, row: DeliveryRow, at: Date) => {
    const held = await heldReservation(tx, row.tenant_id, row.id);
    if (held) await releaseReservation(tx, { tenantId: row.tenant_id, reservationId: held.id, now: at });
  };
  const updateClear = (tx: Transaction, row: DeliveryRow, setSql: string, params: unknown[], at: Date) =>
    tx.query(`UPDATE message_deliveries SET ${setSql}, ${CLEAR_LEASE}, updated_at=$3 WHERE tenant_id=$1 AND id=$2`,
      [row.tenant_id, row.id, at, ...params]);

  async function finish(tx: Transaction, row: DeliveryRow, t: Terminal, at: Date): Promise<StepResult> {
    await releaseHeld(tx, row, at);
    await updateClear(tx, row, "status=$4, final_reason=$5, outcome_unknown=false", [t.status, t.reason], at);
    await deps.onSettled?.(tx, row.tenant_id, row.message_id, "failed", at);
    return { outcome: t.status, reason: t.reason };
  }
  async function markSent(tx: Transaction, row: DeliveryRow, msgId: string, at: Date): Promise<StepResult> {
    const held = await heldReservation(tx, row.tenant_id, row.id);
    if (held) await captureReservation(tx, { tenantId: row.tenant_id, reservationId: held.id, ledgerId: deps.generateId(), now: at });
    await updateClear(tx, row, "status='sent', provider_message_id=$4, outcome_unknown=false, final_reason=NULL, last_error=NULL",
      [boundedText(msgId, 500)], at);
    await deps.onSettled?.(tx, row.tenant_id, row.message_id, "sent", at);
    return { outcome: "sent", providerMessageId: msgId };
  }
  async function retryLater(
    tx: Transaction, row: DeliveryRow, status: "pending" | "uncertain", reason: string, attempts: number, at: Date,
  ): Promise<StepResult> {
    const next = new Date(at.getTime() + backoffMs(attempts, config.backoffBaseMs, config.backoffMaxMs));
    await updateClear(tx, row, "status=$4, next_attempt_at=$5, last_error=$6", [status, next, errorText(reason)], at);
    return { outcome: "retry", status, reason };
  }
  /** Dead letter keeping held funds and unknown outcome until operator settlement (D-8). */
  async function deadHeld(
    tx: Transaction, row: DeliveryRow, reason: "outcome_unknown" | "worker_error", err: string, at: Date,
  ): Promise<StepResult> {
    await updateClear(tx, row, "status='dead', final_reason=$4, last_error=$5", [reason, errorText(err)], at);
    return { outcome: "dead", reason };
  }

  /** D-2: outbox -> message_deliveries via FOR UPDATE SKIP LOCKED (no high-water seq mark). */
  async function ingest(limit = 100) {
    return deps.service(async (tx) => {
      const at = now();
      const { rows } = await tx.query<{ tenant_id: string; id: string; action_id: string; payload: unknown }>(
        `SELECT tenant_id, id, action_id, payload FROM outbox
          WHERE event_type=$1 AND processed_at IS NULL ORDER BY seq LIMIT $2 FOR UPDATE SKIP LOCKED`,
        [MESSAGE_SEND_REQUESTED, limit]);
      const counts = { ingested: 0, duplicates: 0, invalid: 0, deferred: 0 };
      const bad = (ev: { tenant_id: string; id: string }, error: string) => {
        counts.invalid += 1;
        deps.report?.({ kind: "invalid_event", tenantId: ev.tenant_id, outboxId: ev.id, error });
      };
      for (const ev of rows) {
        const msg = messageSendRequestedSchema.safeParse(ev.payload);
        if (!msg.success) bad(ev, msg.error.message);
        else {
          await tx.query("SAVEPOINT delivery_ingest");
          try {
            const c = await tx.query("SELECT 1 FROM crm_contacts WHERE tenant_id=$1 AND id=$2", [ev.tenant_id, msg.data.contactId]);
            if (c.rowCount !== 1) bad(ev, "Unknown contact");
            else {
              const id = deps.generateId();
              const d = msg.data;
              const ins = await tx.query(
                `INSERT INTO message_deliveries (tenant_id, id, outbox_id, message_id, channel, purpose, contact_id,
                   action_id, subject, body, next_attempt_at, idempotency_key, created_at, updated_at, bound_address)
                 VALUES ($1,$2,$3,$4,$5::crm_consent_channel,$6,$7,$8,$9,$10,$11,$12,$11,$11,$13) ON CONFLICT DO NOTHING`,
                [ev.tenant_id, id, ev.id, d.messageId, d.channel, d.purpose, d.contactId,
                  ev.action_id, d.subject, d.body, at, `zsd-${id}`, d.destination ?? null]);
              counts[ins.rowCount === 1 ? "ingested" : "duplicates"] += 1;
            }
            await tx.query("RELEASE SAVEPOINT delivery_ingest");
          } catch (error) {
            await tx.query("ROLLBACK TO SAVEPOINT delivery_ingest");
            const text = error instanceof Error ? error.message.slice(0, 500) : "Insert refused";
            if (!isPermanentIngestError(error)) {
              counts.deferred += 1;
              deps.report?.({ kind: "ingest_deferred", tenantId: ev.tenant_id, outboxId: ev.id, error: text });
              continue;
            }
            bad(ev, text);
          }
        }
        await tx.query("UPDATE outbox SET processed_at=$3 WHERE tenant_id=$1 AND id=$2", [ev.tenant_id, ev.id, at]);
      }
      return counts;
    });
  }

  async function claim(limit = 10): Promise<Claim[]> {
    return deps.service(async (tx) => {
      const at = now();
      const token = deps.generateId();
      const { rows } = await tx.query<{ tenant_id: string; id: string }>(
        `WITH due AS (
           SELECT tenant_id, id FROM message_deliveries
            WHERE (status IN ('pending','uncertain') AND next_attempt_at <= $1)
               OR (status='leased' AND lease_expires_at <= $1)
            ORDER BY next_attempt_at, id LIMIT $2 FOR UPDATE SKIP LOCKED)
         UPDATE message_deliveries d SET status='leased', lease_token=$3, lease_owner=$4, lease_expires_at=$5, updated_at=$1
           FROM due WHERE d.tenant_id=due.tenant_id AND d.id=due.id RETURNING d.tenant_id, d.id`,
        [at, limit, token, config.workerId, new Date(at.getTime() + config.leaseMs)]);
      return rows.map((r) => ({ tenantId: r.tenant_id, deliveryId: r.id, leaseToken: token }));
    });
  }

  const standingFor = (tx: Transaction, row: DeliveryRow) => deps.approvals.check(tx, {
    tenantId: row.tenant_id, actionId: row.action_id, messageId: row.message_id,
    contentDigest: deliveryContentDigest({
      messageId: row.message_id, contactId: row.contact_id, channel: row.channel, purpose: row.purpose,
      subject: row.subject, body: row.body, destination: row.bound_address,
    }),
  });

  async function recheck(tx: Transaction, row: DeliveryRow): Promise<{ reason: DeliveryFinalReason | null; address: string | null }> {
    const contact = (await tx.query<{ normalized_email: string | null; e164_phone: string | null; display_name: string | null }>(
      "SELECT normalized_email, e164_phone, display_name FROM crm_contacts WHERE tenant_id=$1 AND id=$2 FOR SHARE",
      [row.tenant_id, row.contact_id])).rows[0];
    const address = contact ? channelDestination(row.channel, contact) : null;
    if (row.bound_address !== null && row.bound_address !== address) {
      const s = await standingFor(tx, row);
      return {
        reason: s === "revoked" ? "approval_revoked" : s === "approved" ? "destination_changed" : "approval_missing",
        address: null,
      };
    }
    if (!contact || !address) return { reason: "no_address", address: null };
    if (row.outcome_unknown && row.recipient_address !== null && row.recipient_address !== address)
      return { reason: "address_changed", address: null };
    const state = (await tx.query<{ suppressed: boolean; consent: ConsentStatus; source: string | null; review_blocked: boolean }>(
      `SELECT
         EXISTS(SELECT 1 FROM suppressions WHERE tenant_id=$1 AND channel=$2::crm_consent_channel AND address=$3) AS suppressed,
         (SELECT status FROM crm_contact_consent WHERE tenant_id=$1 AND contact_id=$4 AND channel=$2::crm_consent_channel) AS consent,
         (SELECT source FROM crm_contact_consent WHERE tenant_id=$1 AND contact_id=$4 AND channel=$2::crm_consent_channel) AS source,
         EXISTS(SELECT 1 FROM agent_decisions d
           LEFT JOIN bookings b ON b.tenant_id=d.tenant_id AND b.id=d.subject_id
           WHERE d.tenant_id=$1 AND d.message_id=$5 AND d.agent_kind='review_request'
             AND d.subject_type='booking' AND d.outcome='queued'
             AND NOT (b.status IS NOT DISTINCT FROM 'confirmed' AND b.outcome IS NOT DISTINCT FROM 'completed')) AS review_blocked`,
      [row.tenant_id, row.channel, address, row.contact_id, row.message_id])).rows[0]!;
    const blocked = consentBlock({
      channel: row.channel, purpose: row.purpose, consent: state.consent, suppressed: state.suppressed,
      source: state.source, address, name: contact.display_name,
    });
    if (blocked) return { reason: blocked, address };
    const standing = await standingFor(tx, row);
    if (standing !== "approved") return { reason: standing === "revoked" ? "approval_revoked" : "approval_missing", address };
    return { reason: state.review_blocked ? "booking_not_completed" : null, address };
  }

  function buildContent(row: DeliveryRow): StoredRequest {
    if (row.channel === "sms") return { subject: null, text: `${row.body}\n${config.smsOptOutText}`, headers: {} };
    const tok = signUnsubscribeToken(config.unsubscribe.secret, { tenantId: row.tenant_id, deliveryId: row.id });
    const url = `${config.unsubscribe.baseUrl.replace(/\/+$/, "")}/${tok}`;
    return {
      subject: row.subject,
      text: `${row.body}\n\n--\nTo stop these emails, unsubscribe: ${url}`,
      headers: { "List-Unsubscribe": `<${url}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
    };
  }

  const prepare = (lease: Claim) => withLeased<Plan>(lease, () => ({ kind: "done", result: { outcome: "lost_lease" } }),
    async (tx, row, at) => {
      const ch = provider(row.channel);
      await tx.query("UPDATE message_deliveries SET lease_expires_at=$3 WHERE tenant_id=$1 AND id=$2",
        [row.tenant_id, row.id, new Date(at.getTime() + config.leaseMs)]);
      await tx.query(
        `UPDATE message_delivery_attempts SET outcome='uncertain', error_code='lease_lost', finished_at=$3
          WHERE tenant_id=$1 AND delivery_id=$2 AND outcome IS NULL`, [row.tenant_id, row.id, at]);
      if (row.step_errors >= config.maxStepErrors)
        return { kind: "done", result: await deadHeld(tx, row, "worker_error", "step_errors", at) };
      if (row.outcome_unknown && row.provider !== null && row.provider !== ch.name)
        return { kind: "done", result: await deadHeld(tx, row, "outcome_unknown", "provider_changed", at) };
      const { reason, address } = await recheck(tx, row);
      const lookup = (onNotFound: Terminal): LookupPlan =>
        ({ kind: "lookup", onNotFound, channel: row.channel, key: row.idempotency_key, startedAt: at });
      // D-8 rev 4: no-dedupe providers never resend after an unknown outcome.
      if (row.outcome_unknown && ch.dedupeWindowMs === 0)
        return lookup(reason ? { status: "blocked", reason } : { status: "dead", reason: "dedupe_window_expired" });
      const windowEnd = row.first_attempt_at && ch.dedupeWindowMs > 0
        ? row.first_attempt_at.getTime() + ch.dedupeWindowMs - config.dedupeMarginMs : Infinity;
      const windowOpen = now().getTime() + config.providerTimeoutMs <= windowEnd;
      if (reason || !windowOpen || row.attempts >= config.maxAttempts) {
        const terminal: Terminal = reason ? { status: "blocked", reason }
          : !windowOpen ? { status: "dead", reason: "dedupe_window_expired" } : { status: "dead", reason: "max_attempts" };
        return row.outcome_unknown ? lookup(terminal) : { kind: "done", result: await finish(tx, row, terminal, at) };
      }
      const content = row.request ?? buildContent(row);
      const request: ProviderSendRequest = {
        idempotencyKey: row.idempotency_key, channel: row.channel, to: address!, ...content,
        tenantId: row.tenant_id, deliveryId: row.id,
      };
      if (!row.outcome_unknown && !(await heldReservation(tx, row.tenant_id, row.id))) {
        const ok = await reserveFunds(tx, {
          tenantId: row.tenant_id, deliveryId: row.id, reservationId: deps.generateId(),
          amount: deliveryPrice(config.pricing, row.channel, request.text), currency: config.pricing.currency, now: at,
        });
        if (!ok) {
          const attempts = row.attempts + 1;
          await tx.query("UPDATE message_deliveries SET attempts=$3 WHERE tenant_id=$1 AND id=$2", [row.tenant_id, row.id, attempts]);
          return {
            kind: "done",
            result: attempts >= config.maxAttempts
              ? await finish(tx, row, { status: "dead", reason: "insufficient_funds" }, at)
              : await retryLater(tx, row, "pending", "insufficient_funds", attempts, at),
          };
        }
      }
      const attempt = await nextAttempt(tx, row);
      await tx.query(
        "INSERT INTO message_delivery_attempts (tenant_id, delivery_id, attempt, kind, started_at) VALUES ($1,$2,$3,'send',$4)",
        [row.tenant_id, row.id, attempt, at]);
      await tx.query(
        `UPDATE message_deliveries SET attempts=attempts+1, outcome_unknown=true, first_attempt_at=coalesce(first_attempt_at,$3),
           recipient_address=$4, provider=$5, request=coalesce(request,$6::json), updated_at=$3 WHERE tenant_id=$1 AND id=$2`,
        [row.tenant_id, row.id, at, address, ch.name, JSON.stringify(content)]);
      return { kind: "send", attempt, request };
    });

  const recordSend = (lease: Claim, attempt: number, outcome: ProviderSendOutcome) =>
    withLeased<StepResult>(lease, () => ({ outcome: "lost_lease" }), async (tx, row, at) => {
      await tx.query(
        `UPDATE message_delivery_attempts SET outcome=$4, error_code=$5, finished_at=$6
          WHERE tenant_id=$1 AND delivery_id=$2 AND attempt=$3 AND outcome IS NULL`,
        [row.tenant_id, row.id, attempt, outcome.status, outcome.status === "accepted" ? null : errorText(outcome.code), at]);
      if (outcome.status === "accepted") return markSent(tx, row, outcome.providerMessageId, at);
      if (outcome.status === "rejected") return finish(tx, row, { status: "dead", reason: "provider_rejected" }, at);
      if (outcome.status === "uncertain") return retryLater(tx, row, "uncertain", outcome.code, row.attempts, at);
      const earlier = (await tx.query(
        `SELECT 1 FROM message_delivery_attempts
          WHERE tenant_id=$1 AND delivery_id=$2 AND attempt<$3 AND kind='send' AND outcome='uncertain' LIMIT 1`,
        [row.tenant_id, row.id, attempt])).rowCount === 1;
      if (earlier) return retryLater(tx, row, "uncertain", outcome.code, row.attempts, at);
      await releaseHeld(tx, row, at);
      await tx.query("UPDATE message_deliveries SET outcome_unknown=false WHERE tenant_id=$1 AND id=$2", [row.tenant_id, row.id]);
      return row.attempts >= config.maxAttempts
        ? finish(tx, row, { status: "dead", reason: "max_attempts" }, at)
        : retryLater(tx, row, "pending", outcome.code, row.attempts, at);
    });

  const recordLookup = (lease: Claim, plan: LookupPlan, outcome: ProviderLookupOutcome) =>
    withLeased<StepResult>(lease, () => ({ outcome: "lost_lease" }), async (tx, row, at) => {
      await tx.query(
        `INSERT INTO message_delivery_attempts (tenant_id, delivery_id, attempt, kind, started_at, outcome, error_code, finished_at)
         VALUES ($1,$2,$3,'lookup',$4,$5,$6,$7)`,
        [row.tenant_id, row.id, await nextAttempt(tx, row), plan.startedAt, outcome.status,
          outcome.status === "unknown" ? errorText(outcome.code) : null, at]);
      if (outcome.status === "accepted") return markSent(tx, row, outcome.providerMessageId, at);
      if (outcome.status === "not_found") return finish(tx, row, plan.onNotFound, at);
      const ch = provider(row.channel);
      const waitEnd = row.first_attempt_at && ch.dedupeWindowMs === 0
        ? row.first_attempt_at.getTime() + (ch.outcomeWaitMs ?? 0) : -Infinity;
      if (at.getTime() < waitEnd) {
        const lookups = (await tx.query<{ count: number }>(
          "SELECT count(*)::int AS count FROM message_delivery_attempts WHERE tenant_id=$1 AND delivery_id=$2 AND kind='lookup'",
          [row.tenant_id, row.id])).rows[0]!.count;
        return retryLater(tx, row, "uncertain", outcome.code, lookups, at);
      }
      return deadHeld(tx, row, "outcome_unknown", outcome.code, at);
    });

  async function step(lease: Claim): Promise<StepResult> {
    const plan = await prepare(lease);
    const result = plan.kind === "done" ? plan.result
      : plan.kind === "send"
        ? await recordSend(lease, plan.attempt, await withDeadline<ProviderSendOutcome>(
          (s) => provider(plan.request.channel).send(plan.request, { signal: s }), (code) => ({ status: "uncertain", code })))
        : await recordLookup(lease, plan, provider(plan.channel).lookup
          ? await withDeadline<ProviderLookupOutcome>(
            (s) => provider(plan.channel).lookup!(plan.key, { signal: s, tenantId: lease.tenantId, deliveryId: lease.deliveryId }),
            (code) => ({ status: "unknown", code }))
          : { status: "unknown", code: "lookup_unsupported" });
    if (result.outcome === "lost_lease")
      deps.report?.({ kind: "lost_lease", tenantId: lease.tenantId, deliveryId: lease.deliveryId });
    return result;
  }

  async function noteStepError(lease: Claim, error: unknown): Promise<StepResult> {
    const text = errorText(error instanceof Error ? error.message : "step_failed");
    deps.report?.({ kind: "step_failed", tenantId: lease.tenantId, deliveryId: lease.deliveryId, error: text });
    await deps.service(async (tx) => {
      const at = now();
      await tx.query(
        `UPDATE message_deliveries SET step_errors=step_errors+1,
           status=CASE WHEN outcome_unknown THEN 'uncertain' ELSE 'pending' END, next_attempt_at=$4, last_error=$5,
           ${CLEAR_LEASE}, updated_at=$3
          WHERE tenant_id=$1 AND id=$2 AND lease_token=$6 AND status='leased'`,
        [lease.tenantId, lease.deliveryId, at, new Date(at.getTime() + config.backoffBaseMs), text, lease.leaseToken]);
    }).catch(() => { /* lease expires on its own */ });
    return { outcome: "error", error: text };
  }

  async function runOnce(options: { ingestLimit?: number; claimLimit?: number } = {}) {
    const ingested = await ingest(options.ingestLimit ?? 100);
    const leases = await claim(options.claimLimit ?? 10);
    const results: StepResult[] = [];
    for (const lease of leases) results.push(await step(lease).catch((err: unknown) => noteStepError(lease, err)));
    return { ...ingested, claimed: leases.length, results };
  }

  async function settleUnknown(input: {
    readonly tenantId: string; readonly deliveryId: string;
    readonly outcome: "sent" | "not_sent"; readonly providerMessageId?: string;
  }): Promise<StepResult> {
    if (input.outcome === "sent" && !input.providerMessageId)
      throw new ValidationFailed("A sent settlement names the provider message ID");
    return deps.service(async (tx) => {
      const row = (await tx.query<DeliveryRow & { status: string; final_reason: string | null }>(
        `SELECT ${ROW_COLS}, status, final_reason FROM message_deliveries WHERE tenant_id=$1 AND id=$2 FOR UPDATE`,
        [input.tenantId, input.deliveryId])).rows[0];
      if (!row) throw new NotFound();
      if (row.status !== "dead" || !(row.outcome_unknown || row.final_reason === "worker_error"))
        throw new Conflict("The delivery has no unknown outcome to settle", { reason: "already_settled" });
      if (input.outcome === "sent" && !row.outcome_unknown)
        throw new Conflict("No attempt of this delivery can have been sent", { reason: "never_sent" });
      const at = now();
      return input.outcome === "sent"
        ? markSent(tx, row, input.providerMessageId!, at)
        : finish(tx, row, { status: "dead", reason: "settled_not_sent" }, at);
    });
  }

  return { ingest, claim, step, runOnce, settleUnknown, config };
}
export type DeliveryWorker = ReturnType<typeof createDeliveryWorker>;
