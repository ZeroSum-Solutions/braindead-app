// M5 Activepieces webhook worker (W-7, W-8): service-role leases, SKIP LOCKED, HTTP outside tx, stable webhook-id.
import { z } from "zod";
import { ValidationFailed, type AutomationEventType, type WebhookDeliveryFinalReason } from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { approvalForAction } from "../approvals/records.js";
import { backoffMs } from "../delivery/policy.js";
import { derivedId } from "../edge/ids.js";
import { businessEvents, SOURCE_EVENT_TYPES, type OutboxRow } from "./events.js";
import { pruneUsageRows, USAGE_PRUNE_BATCH } from "./hub.js";
import { signingSecrets, webhookSignatureHeader, type AutomationKeySecrets } from "./keys.js";
import { ENDPOINT_COLUMNS, previousVersion, webhookEventId, type EndpointRow } from "./records.js";
import { webhookUrlProblem, type UrlPolicy, type WebhookResponse, type WebhookTransport } from "./transport.js";
import { clockNow, errorText, many, one, safeReport, withTimeout } from "./worker-loop.js";

const positiveMs = z.number().int().positive().max(7 * 24 * 60 * 60 * 1000);
export const webhookWorkerConfigSchema = z.strictObject({
  workerId: z.string().min(1).max(200),
  leaseMs: positiveMs.default(60_000),
  requestTimeoutMs: positiveMs.default(10_000),
  maxAttempts: z.number().int().min(1).max(50).default(8),
  maxStepErrors: z.number().int().min(1).max(50).default(5),
  backoffBaseMs: positiveMs.default(30_000),
  backoffMaxMs: positiveMs.default(6 * 60 * 60_000),
  ingestLookbackMs: positiveMs.default(60 * 60_000),
  ingestEndpoints: z.number().int().min(1).max(1000).default(50),
  ingestRows: z.number().int().min(1).max(1000).default(100),
  allowLoopback: z.boolean().default(false),
}).refine((c) => c.requestTimeoutMs * 2 <= c.leaseMs,
  "requestTimeoutMs must be at most half of leaseMs, so a lease outlives its request");
export type WebhookWorkerConfig = z.input<typeof webhookWorkerConfigSchema>;
export type WebhookReport =
  | { readonly kind: "lost_lease"; readonly tenantId: string; readonly deliveryId: string }
  | { readonly kind: "step_failed"; readonly tenantId: string; readonly deliveryId: string; readonly error: string }
  | { readonly kind: "ingest_failed"; readonly tenantId: string; readonly endpointId: string; readonly error: string }
  | { readonly kind: "prune_failed"; readonly error: string };
export interface WebhookWorkerDeps {
  readonly service: <T>(work: (tx: Transaction) => Promise<T>) => Promise<T>;
  readonly transport: WebhookTransport;
  readonly keys: AutomationKeySecrets;
  readonly clock: { now(): Date };
  readonly generateId: () => string;
  readonly config: WebhookWorkerConfig;
  readonly report?: (event: WebhookReport) => void;
}
export interface WebhookClaim { readonly tenantId: string; readonly deliveryId: string; readonly leaseToken: string }
export type WebhookStepResult =
  | { readonly outcome: "delivered"; readonly status: number }
  | { readonly outcome: "dead"; readonly reason: WebhookDeliveryFinalReason }
  | { readonly outcome: "retry"; readonly reason: string }
  | { readonly outcome: "lost_lease" }
  | { readonly outcome: "error"; readonly error: string };

interface LeasedRow {
  tenant_id: string; id: string; endpoint_id: string; outbox_id: string; occurred_at: Date;
  replayed_at: Date | null; event_id: string; body: string; attempts: number; step_errors: number;
}
type SendPlan = {
  readonly kind: "send"; readonly attempt: number; readonly url: string;
  readonly headers: Record<string, string>; readonly body: string;
};
type Plan = { readonly kind: "done"; readonly result: WebhookStepResult } | SendPlan;

const URL_REFUSALS = /^(address_refused$|url_)/;
const RELEASE = "lease_token=NULL, lease_owner=NULL, lease_expires_at=NULL";

const eventBody = (
  eventId: string, type: AutomationEventType, tenantId: string, occurredAt: Date, data: unknown,
) => JSON.stringify({ id: webhookEventId(eventId), type, tenantId, occurredAt: occurredAt.toISOString(), data });

/** A-8, A-10, A-15: only direct actions or currently standing approved actions emit webhooks. */
async function approvalStands(tx: Transaction, tenantId: string, outboxId: string, at: Date): Promise<boolean> {
  const row = await one<{ action_id: string | null }>(tx,
    "SELECT action_id FROM outbox WHERE tenant_id=$1 AND id=$2", [tenantId, outboxId]);
  if (!row?.action_id) return false;
  const found = await approvalForAction(tx, tenantId, row.action_id, at);
  if (found === null || found.kind === "direct") return found !== null;
  return found.standing === "approved" && (found.kind !== "standing" || found.current);
}

export function createWebhookWorker(deps: WebhookWorkerDeps) {
  const parsed = webhookWorkerConfigSchema.safeParse(deps.config);
  if (!parsed.success) throw new ValidationFailed(`Invalid webhook worker config: ${parsed.error.message}`);
  const config = parsed.data;
  const policy: UrlPolicy = { allowLoopback: config.allowLoopback };
  const now = () => clockNow(deps.clock);
  const report = (event: WebhookReport) => safeReport(deps.report, event);

  const lockLeased = (tx: Transaction, lease: WebhookClaim) => one<LeasedRow>(tx,
    `SELECT d.tenant_id, d.id, d.endpoint_id, d.outbox_id, o.created_at AS occurred_at, d.event_id,
       d.body::text AS body, d.attempts, d.step_errors, d.replayed_at
      FROM webhook_deliveries d JOIN outbox o ON o.tenant_id=d.tenant_id AND o.id=d.outbox_id
      WHERE d.tenant_id=$1 AND d.id=$2 AND d.lease_token=$3 AND d.status='leased' FOR UPDATE OF d`,
    [lease.tenantId, lease.deliveryId, lease.leaseToken]);

  const deadLetter = async (tx: Transaction, row: LeasedRow, reason: WebhookDeliveryFinalReason, at: Date, err?: string) => {
    await tx.query(
      `UPDATE webhook_deliveries SET status='dead', final_reason=$3, last_error=coalesce($4,last_error),
         ${RELEASE}, updated_at=$5 WHERE tenant_id=$1 AND id=$2`,
      [row.tenant_id, row.id, reason, err === undefined ? null : errorText(err, "unknown"), at]);
    return { outcome: "dead", reason } as const;
  };

  async function ingestEndpoint(tenantId: string, endpointId: string): Promise<{ events: number; rows: number }> {
    return deps.service(async (tx) => {
      const at = now();
      const endpoint = await one<EndpointRow>(tx,
        `SELECT ${ENDPOINT_COLUMNS} FROM webhook_endpoints WHERE tenant_id=$1 AND id=$2 AND enabled FOR UPDATE SKIP LOCKED`,
        [tenantId, endpointId]);
      if (!endpoint) return { events: 0, rows: 0 };
      const rows = await many<OutboxRow>(tx,
        `SELECT o.tenant_id, o.id, o.event_type, o.payload, o.created_at FROM outbox o
          WHERE o.tenant_id=$1 AND o.event_type = ANY($2::text[]) AND o.created_at >= $3
            AND NOT EXISTS (SELECT 1 FROM webhook_ingest_marks m
              WHERE m.tenant_id=o.tenant_id AND m.endpoint_id=$4 AND m.outbox_id=o.id)
          ORDER BY o.created_at, o.id LIMIT $5`,
        [tenantId, SOURCE_EVENT_TYPES, endpoint.scan_from, endpoint.id, config.ingestRows]);
      const wanted = new Set(endpoint.events);
      let events = 0;
      for (const row of rows) {
        const found = await approvalStands(tx, tenantId, row.id, at) ? await businessEvents(tx, row) : [];
        for (const event of found) {
          if (!wanted.has(event.type)) continue;
          const eventId = derivedId(tenantId, row.id, event.type, "webhook-event");
          const body = eventBody(eventId, event.type, tenantId, row.created_at, event.data);
          events += (await tx.query(
            `INSERT INTO webhook_deliveries
               (tenant_id,id,endpoint_id,outbox_id,event_type,event_id,body,next_attempt_at,created_at,updated_at)
             VALUES ($1,$2,$3,$4,$5::automation_event_type,$6,$7::json,$8,$8,$8) ON CONFLICT DO NOTHING`,
            [tenantId, deps.generateId(), endpoint.id, row.id, event.type, eventId, body, at])).rowCount ?? 0;
        }
        await tx.query(
          "INSERT INTO webhook_ingest_marks (tenant_id,endpoint_id,outbox_id,ingested_at) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING",
          [tenantId, endpoint.id, row.id, at]);
      }
      await tx.query(
        `UPDATE webhook_endpoints SET ingested_at=$3, scan_from=CASE WHEN $4 THEN greatest(scan_from,$5) ELSE scan_from END
          WHERE tenant_id=$1 AND id=$2`,
        [tenantId, endpoint.id, at, rows.length < config.ingestRows, new Date(at.getTime() - config.ingestLookbackMs)]);
      return { events, rows: rows.length };
    });
  }

  async function ingest(): Promise<{ endpoints: number; events: number }> {
    const endpoints = await deps.service((tx) => many<{ tenant_id: string; id: string }>(tx,
      "SELECT tenant_id, id FROM webhook_endpoints WHERE enabled ORDER BY ingested_at NULLS FIRST, tenant_id, id LIMIT $1",
      [config.ingestEndpoints]));
    let events = 0;
    for (const ep of endpoints) {
      try { events += (await ingestEndpoint(ep.tenant_id, ep.id)).events; }
      catch (error) {
        report({ kind: "ingest_failed", tenantId: ep.tenant_id, endpointId: ep.id, error: errorText(error, "ingest_failed") });
      }
    }
    return { endpoints: endpoints.length, events };
  }

  const claim = (limit = 10): Promise<WebhookClaim[]> => deps.service(async (tx) => {
    const at = now(), token = deps.generateId();
    const rows = await many<{ tenant_id: string; id: string }>(tx,
      `WITH due AS (SELECT tenant_id, id FROM webhook_deliveries
          WHERE (status='pending' AND next_attempt_at <= $1) OR (status='leased' AND lease_expires_at <= $1)
          ORDER BY next_attempt_at, id LIMIT $2 FOR UPDATE SKIP LOCKED)
       UPDATE webhook_deliveries d SET status='leased', lease_token=$3, lease_owner=$4, lease_expires_at=$5, updated_at=$1
         FROM due WHERE d.tenant_id=due.tenant_id AND d.id=due.id RETURNING d.tenant_id, d.id`,
      [at, limit, token, config.workerId, new Date(at.getTime() + config.leaseMs)]);
    return rows.map((r) => ({ tenantId: r.tenant_id, deliveryId: r.id, leaseToken: token }));
  });

  const prepare = (lease: WebhookClaim): Promise<Plan> => deps.service(async (tx) => {
    const row = await lockLeased(tx, lease);
    if (!row) return { kind: "done", result: { outcome: "lost_lease" } };
    const at = now();
    await tx.query("UPDATE webhook_deliveries SET lease_expires_at=$3 WHERE tenant_id=$1 AND id=$2",
      [row.tenant_id, row.id, new Date(at.getTime() + config.leaseMs)]);
    await tx.query(
      `UPDATE webhook_delivery_attempts SET outcome='lost', error_code='lease_lost', finished_at=$3
        WHERE tenant_id=$1 AND delivery_id=$2 AND outcome IS NULL`, [row.tenant_id, row.id, at]);
    const stop = async (r: WebhookDeliveryFinalReason, err?: string): Promise<Plan> =>
      ({ kind: "done", result: await deadLetter(tx, row, r, at, err) });
    if (row.step_errors >= config.maxStepErrors) return stop("worker_error", "step_errors");
    const ep = await one<EndpointRow>(tx,
      `SELECT ${ENDPOINT_COLUMNS} FROM webhook_endpoints WHERE tenant_id=$1 AND id=$2`, [row.tenant_id, row.endpoint_id]);
    // W-7/W-8/W-14: drop events from before activation unless replayed inside the current activation.
    if (!ep || !ep.enabled || (row.replayed_at ?? row.occurred_at).getTime() < ep.activated_at.getTime())
      return stop("endpoint_disabled");
    const problem = webhookUrlProblem(ep.url, policy);
    if (problem) return stop("url_refused", problem);
    if (row.attempts >= config.maxAttempts) return stop("max_attempts");
    if (!await approvalStands(tx, row.tenant_id, row.outbox_id, at)) return stop("approval_withdrawn");
    const attempt = (await one<{ next: number }>(tx,
      "SELECT coalesce(max(attempt),0)+1 AS next FROM webhook_delivery_attempts WHERE tenant_id=$1 AND delivery_id=$2",
      [row.tenant_id, row.id]))!.next;
    await tx.query("INSERT INTO webhook_delivery_attempts (tenant_id,delivery_id,attempt,started_at) VALUES ($1,$2,$3,$4)",
      [row.tenant_id, row.id, attempt, at]);
    await tx.query("UPDATE webhook_deliveries SET attempts=attempts+1, updated_at=$3 WHERE tenant_id=$1 AND id=$2",
      [row.tenant_id, row.id, at]);
    const id = webhookEventId(row.event_id), ts = Math.floor(at.getTime() / 1000);
    const secrets = signingSecrets(deps.keys, row.tenant_id, ep.id, {
      secretVersion: ep.secret_version, previousVersion: previousVersion(ep, at),
    });
    return {
      kind: "send", attempt, url: ep.url, body: row.body,
      headers: {
        "content-type": "application/json", "user-agent": "zs-business-webhooks/1",
        "webhook-id": id, "webhook-timestamp": String(ts), "webhook-signature": webhookSignatureHeader(secrets, id, ts, row.body),
      },
    };
  });

  const record = (lease: WebhookClaim, attempt: number, response: WebhookResponse): Promise<WebhookStepResult> =>
    deps.service(async (tx) => {
      const row = await lockLeased(tx, lease);
      if (!row) return { outcome: "lost_lease" };
      const at = now();
      const status = "status" in response && response.status >= 100 && response.status <= 599 ? response.status : null;
      const delivered = status !== null && status >= 200 && status < 300;
      const code = "error" in response ? errorText(response.error, "unknown") : delivered ? null : `http_${status ?? 0}`;
      await tx.query(
        `UPDATE webhook_delivery_attempts SET outcome=$4, status_code=$5, error_code=$6, finished_at=$7
          WHERE tenant_id=$1 AND delivery_id=$2 AND attempt=$3 AND outcome IS NULL`,
        [row.tenant_id, row.id, attempt, delivered ? "delivered" : "failed", status, code, at]);
      if (delivered) {
        await tx.query(
          `UPDATE webhook_deliveries SET status='delivered', delivered_at=$3, last_status_code=$4, last_error=NULL,
             ${RELEASE}, updated_at=$3 WHERE tenant_id=$1 AND id=$2`, [row.tenant_id, row.id, at, status]);
        return { outcome: "delivered", status: status! };
      }
      await tx.query(
        "UPDATE webhook_deliveries SET last_status_code=coalesce($3,last_status_code), last_error=$4 WHERE tenant_id=$1 AND id=$2",
        [row.tenant_id, row.id, status, code]);
      if (status === 410) return deadLetter(tx, row, "endpoint_gone", at);
      if (code !== null && URL_REFUSALS.test(code)) return deadLetter(tx, row, "url_refused", at);
      if (row.attempts >= config.maxAttempts) return deadLetter(tx, row, "max_attempts", at);
      const next = new Date(at.getTime() + backoffMs(row.attempts, config.backoffBaseMs, config.backoffMaxMs));
      await tx.query(
        `UPDATE webhook_deliveries SET status='pending', next_attempt_at=$3, ${RELEASE}, updated_at=$4 WHERE tenant_id=$1 AND id=$2`,
        [row.tenant_id, row.id, next, at]);
      return { outcome: "retry", reason: code! };
    });

  const post = (plan: SendPlan): Promise<WebhookResponse> =>
    withTimeout(config.requestTimeoutMs,
      (signal) => deps.transport.post({ url: plan.url, headers: plan.headers, body: plan.body, signal })
        .catch((e: unknown) => ({ error: e instanceof Error ? `transport: ${e.message}` : "transport" })),
      () => ({ error: "timeout" }));

  const step = async (lease: WebhookClaim): Promise<WebhookStepResult> => {
    const plan = await prepare(lease);
    const result = plan.kind === "done" ? plan.result : await record(lease, plan.attempt, await post(plan));
    if (result.outcome === "lost_lease") report({ kind: "lost_lease", tenantId: lease.tenantId, deliveryId: lease.deliveryId });
    return result;
  };

  async function noteStepError(lease: WebhookClaim, error: unknown): Promise<WebhookStepResult> {
    const text = errorText(error, "step_failed");
    report({ kind: "step_failed", tenantId: lease.tenantId, deliveryId: lease.deliveryId, error: text });
    try {
      await deps.service(async (tx) => {
        const at = now();
        await tx.query(
          `UPDATE webhook_deliveries SET step_errors=step_errors+1, status='pending', next_attempt_at=$4, last_error=$5,
             ${RELEASE}, updated_at=$3 WHERE tenant_id=$1 AND id=$2 AND lease_token=$6 AND status='leased'`,
          [lease.tenantId, lease.deliveryId, at, new Date(at.getTime() + config.backoffBaseMs), text, lease.leaseToken]);
      });
    } catch { /* lease expires on its own */ }
    return { outcome: "error", error: text };
  }

  const pruneUsage = (limit = USAGE_PRUNE_BATCH): Promise<number> =>
    pruneUsageRows(now(), (before, size) => deps.service(async (tx) =>
      (await one<{ count: number }>(tx,
        "SELECT public.prune_automation_token_usage($1,$2) AS count", [before, size]))!.count), limit);

  async function runOnce(options: { claimLimit?: number } = {}) {
    const ingested = await ingest();
    const leases = await claim(options.claimLimit ?? 10);
    const results: WebhookStepResult[] = [];
    for (const lease of leases) results.push(await step(lease).catch((e: unknown) => noteStepError(lease, e)));
    const usagePruned = await pruneUsage().catch((e: unknown) => {
      report({ kind: "prune_failed", error: errorText(e, "prune_failed") });
      return 0;
    });
    return { ingested: ingested.events, claimed: leases.length, results, usagePruned };
  }

  return { ingest, ingestEndpoint, claim, step, pruneUsage, runOnce, config };
}
export type WebhookWorker = ReturnType<typeof createWebhookWorker>;
