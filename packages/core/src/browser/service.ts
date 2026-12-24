// Runner side of browser tasks (BT-7, BT-9, BT-12). Service-role transactions for wallet & leases.
import { createHash, timingSafeEqual } from "node:crypto";
import {
  BROWSER_LIMITS, Conflict, TenantDenied, ValidationFailed,
  type BrowserAdmission, type BrowserClaim, type BrowserEventInput, type BrowserFinishInput, type BrowserRun, type BrowserStopReason,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { readGlobalKilled } from "../agents/controls.js";
import { ModelBillOverrun, companyFigures, lockCompanyBudget, priceUsage } from "../agents/cost.js";
import { qOne, qRows } from "../agents/shared.js";
import { derivedId } from "../edge/ids.js";
import { DEFAULT_JOB_REGISTRY, captureReservation, heldReservationForJob, releaseReservation, reserveForJob } from "../wallet/index.js";
import type { BrowserConfig, BrowserCredentialResolver } from "./config.js";
import { eventLocation } from "./policy.js";
import { artifactKey, profilePath, type BrowserArtifactStore, type BrowserRunner } from "./profile.js";
import { createSecretRedactor } from "./redact.js";
import { RUN_COLUMNS, dayFigures, getBrowserRun, loadSettings, mapRun, type RunRow } from "./rows.js";

export interface BrowserRunnerServiceDeps {
  readonly service: <T>(work: (tx: Transaction) => Promise<T>) => Promise<T>;
  readonly clock: { now(): Date }; readonly generateId: () => string; readonly newToken: () => string;
  readonly config: BrowserConfig; readonly credentials: BrowserCredentialResolver; readonly artifacts: BrowserArtifactStore;
  /** agents.md G-22: a step cost more than it reserved, so a price or a step limit is wrong. */
  readonly onOverrun: (report: { readonly tenantId: string; readonly runId: string; readonly error: ModelBillOverrun }) => void;
}
export interface Lease { readonly runId: string; readonly token: string }

const sha256 = (v: string | Uint8Array) => createHash("sha256").update(v).digest("hex");
const sameHash = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
export const safeArtifactName = (raw: string) =>
  (raw.split(/[\\/]/).pop() ?? "").replace(/[^A-Za-z0-9._ -]/g, "_").replace(/^\.+/, "").slice(0, 100).trim() || "download.pdf";
const startsWith = (b: Uint8Array, magic: readonly number[]) => magic.every((v, i) => b[i] === v);
const pastDeadline = (r: RunRow, at: Date) => r.started_at !== null && at.getTime() > r.started_at.getTime() + r.deadline_ms;
const assertAlive = (r: RunRow, at: Date) => { if (r.lease_until!.getTime() <= at.getTime()) throw new TenantDenied(); };
const nextSeq = async (tx: Transaction, tid: string, runId: string) =>
  Number((await qOne<{ next: number }>(tx,
    "SELECT coalesce(max(seq), 0) + 1 AS next FROM browser_run_events WHERE tenant_id=$1 AND run_id=$2", [tid, runId]))!.next);
const overDayCost = async (tx: Transaction, tid: string, at: Date, extra: number, maxCost: string | number) => {
  const day = await dayFigures(tx, tid, at);
  return day.costMicros + day.reservedMicros + extra > Number(maxCost);
};

export function createBrowserRunnerService(deps: BrowserRunnerServiceDeps) {
  const { config } = deps;
  const now = () => deps.clock.now();
  const reserve = config.stepModelReserveMicros;

  const insertEvent = async (tx: Transaction, r: RunRow, fields: {
    origin?: string | null; path?: string | null; action: string; screenshotRef?: string | null;
    lane?: string | null; model?: string | null; inputTokens?: number; outputTokens?: number; costMicros: number;
  }, at: Date) => {
    const seq = await nextSeq(tx, r.tenant_id, r.id);
    await tx.query(
      `INSERT INTO browser_run_events (tenant_id, run_id, seq, origin, path, action, screenshot_ref, lane, model,
         input_tokens, output_tokens, cost_micros, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [r.tenant_id, r.id, seq, fields.origin ?? null, fields.path ?? null, fields.action, fields.screenshotRef ?? null,
        fields.lane ?? null, fields.model ?? null, fields.inputTokens ?? 0, fields.outputTokens ?? 0, fields.costMicros, at]);
    return seq;
  };
  /** BT-9, G-15: convert unsettled in-flight reservations into a recorded `stop` event. */
  async function abandonInflight(tx: Transaction, r: RunRow, at: Date) {
    const unresolved = Number(r.reserved_cost_micros);
    if (r.steps_inflight <= 0 && unresolved <= 0) return;
    await insertEvent(tx, r, { action: "stop", costMicros: unresolved }, at);
    await tx.query("UPDATE browser_runs SET cost_micros=cost_micros+$3, steps_inflight=0, reserved_cost_micros=0" +
      " WHERE tenant_id=$1 AND id=$2", [r.tenant_id, r.id, unresolved]);
    Object.assign(r, { cost_micros: Number(r.cost_micros) + unresolved, steps_inflight: 0, reserved_cost_micros: 0 });
  }
  async function closeRun(
    tx: Transaction, r: RunRow, out: { status: "completed" } | { status: "stopped"; reason: BrowserStopReason }, at: Date,
  ): Promise<RunRow> {
    if (r.status === "queued" || r.status === "running") await abandonInflight(tx, r, at);
    const closed = await qOne<RunRow>(tx, `UPDATE browser_runs SET status=$3, stop_reason=$4, finished_at=$5, steps_inflight=0,
      reserved_cost_micros=0 WHERE tenant_id=$1 AND id=$2 AND status IN ('queued','running') RETURNING ${RUN_COLUMNS}`,
    [r.tenant_id, r.id, out.status, out.status === "stopped" ? out.reason : null, at]);
    if (!closed) return r;
    const held = await heldReservationForJob(tx, r.tenant_id, "browser_run", r.id);
    if (held) {
      const amount = Math.min(held.amount, closed.steps * Math.floor(held.amount / closed.max_steps));
      await (amount > 0 ? captureReservation(tx, { tenantId: r.tenant_id, reservationId: held.id,
        ledgerId: derivedId(r.tenant_id, r.id, "browser-capture"), amount, now: at })
        : releaseReservation(tx, { tenantId: r.tenant_id, reservationId: held.id, now: at }));
    }
    return closed;
  }
  async function switchReason(tx: Transaction, r: RunRow) {
    if (await readGlobalKilled(tx, false)) return { reason: "killed" as const, settings: null };
    const settings = await loadSettings(tx, r.tenant_id, false);
    if (!settings?.enabled) return { reason: "disabled" as const, settings };
    if (settings.killed_at) return { reason: "killed" as const, settings };
    const t = await qOne<{ enabled: boolean; attested_by: string | null }>(tx,
      "SELECT enabled, attested_by FROM browser_targets WHERE tenant_id=$1 AND id=$2", [r.tenant_id, r.target_id]);
    return { reason: !t?.enabled || !t.attested_by ? ("disabled" as const) : null, settings };
  }
  /** BT-9: a report that is not of the open step is either an earlier one sent again, or the bill of a step nobody admitted. */
  async function sentAgain(tx: Transaction, r: RunRow, input: BrowserEventInput, loc: { origin: string; path: string } | null) {
    const { usage } = input;
    return Boolean(await qOne(tx, `SELECT 1 FROM browser_run_events WHERE tenant_id=$1 AND run_id=$2 AND seq=$3::bigint AND action=$4
        AND origin IS NOT DISTINCT FROM $5 AND path IS NOT DISTINCT FROM $6 AND screenshot_ref IS NOT DISTINCT FROM $7::uuid
        AND model IS NOT DISTINCT FROM $8 AND input_tokens=$9 AND output_tokens=$10`,
    [r.tenant_id, r.id, input.step, input.action, loc?.origin ?? null, loc?.path ?? null, input.screenshotRef ?? null,
      usage?.model ?? null, usage?.inputTokens ?? 0, usage?.outputTokens ?? 0]));
  }
  /** Whether one more step fits. It holds only under the company budget lock; a claim reads it without, and reserves nothing. */
  async function admissionReason(tx: Transaction, r: RunRow): Promise<BrowserStopReason | null> {
    const at = now(), { reason, settings } = await switchReason(tx, r);
    if (reason) return reason;
    if (pastDeadline(r, at)) return "deadline";
    if (r.steps + 1 > r.max_steps) return "step_cap";
    if (Number(r.cost_micros) + Number(r.reserved_cost_micros) + reserve > Number(r.max_cost_micros)) return "cost_cap";
    if (await overDayCost(tx, r.tenant_id, at, reserve, settings!.max_cost_micros_per_day)) return "cost_cap";
    const company = await companyFigures(tx, r.tenant_id, at);
    return company.spentMicros + reserve > company.capMicros ? "company_budget" : null;
  }
  const holdsLease = (r: Pick<RunRow, "lease_hash"> | null, lease: Lease) =>
    typeof r?.lease_hash === "string" && sameHash(sha256(lease.token), r.lease_hash);
  /** BT-9, G-22: the plan and budget locks come before the run row, so the run's tenant is read without a lock first. */
  async function lockBudgetOf(tx: Transaction, lease: Lease) {
    const r = await qOne<RunRow>(tx, "SELECT tenant_id, lease_hash FROM browser_runs WHERE id=$1", [lease.runId]) ?? null;
    if (!r || !holdsLease(r, lease)) throw new TenantDenied();
    await lockCompanyBudget(tx, r.tenant_id);
  }
  async function leasedRun(tx: Transaction, lease: Lease, requireOpen: boolean) {
    const row = await qOne<RunRow>(tx, `SELECT ${RUN_COLUMNS} FROM browser_runs WHERE id=$1 FOR UPDATE`, [lease.runId]), at = now();
    if (!row?.lease_until || !holdsLease(row, lease)) throw new TenantDenied();
    if (requireOpen) { if (row.status !== "running") throw new TenantDenied(); assertAlive(row, at); }
    return { row, at };
  }
  /** BT-9: the lease is over, so the step it left open keeps its reservation. One higher bill for it may still come, soon after. */
  async function lateBill(tx: Transaction, r: RunRow, step: number, usage: NonNullable<BrowserEventInput["usage"]>, billed: number, at: Date) {
    if (at.getTime() > r.lease_until!.getTime() + config.stallGraceMs) return null;
    if (r.status === "running") await abandonInflight(tx, r, at);
    const events = await qRows<{ seq: number; lane: string | null; model: string | null; cost: string }>(tx,
      "SELECT seq, lane, model, cost_micros::text AS cost FROM browser_run_events WHERE tenant_id=$1 AND run_id=$2", [r.tenant_id, r.id]);
    const own = events.find((e) => e.seq === step), kept = Number(own?.cost ?? 0);
    // An event with a model is a settled bill, so a report that is sent again adds nothing.
    if (own?.model !== null || kept === 0 || billed <= kept) return null;
    // Nor does a second difference. That event names its model but no lane, because it is no request of its own.
    if (events.some((e) => e.model !== null && e.lane === null)) return null;
    await insertEvent(tx, r, { action: "stop", ...usage, lane: null, costMicros: billed - kept }, at);
    if (r.status === "running") await tx.query("UPDATE browser_runs SET cost_micros=cost_micros+$3 WHERE tenant_id=$1 AND id=$2",
      [r.tenant_id, r.id, billed - kept]);
    return new ModelBillOverrun(usage.model, kept, billed);
  }
  /** After the step is stored: report a bill above its reservation, then refuse an event that came too late. */
  async function settled(step: Promise<{
    row: RunRow; seq: number | null; stop: BrowserStopReason | null; overrun: ModelBillOverrun | null;
  }>) {
    const { row, overrun, seq, stop } = await step;
    if (overrun) deps.onOverrun({ tenantId: row.tenant_id, runId: row.id, error: overrun });
    if (seq === null) throw new TenantDenied();
    return { seq, stop };
  }
  const claimOne = () => deps.service(async (tx): Promise<BrowserClaim | "closed" | null> => {
    let at = now();
    const r = await qOne<RunRow>(tx, `SELECT ${RUN_COLUMNS} FROM browser_runs WHERE status='queued'
      OR (status='running' AND lease_until < $1) ORDER BY requested_at, id LIMIT 1 FOR UPDATE SKIP LOCKED`, [at]);
    if (!r) return null;
    await abandonInflight(tx, r, at);
    const reason = await admissionReason(tx, r); at = now();
    const stop = async (why: BrowserStopReason) => (await closeRun(tx, r, { status: "stopped", reason: why }, at), "closed" as const);
    if (reason) return stop(reason);
    const held = (await heldReservationForJob(tx, r.tenant_id, "browser_run", r.id)) ?? await reserveForJob(tx, {
      tenantId: r.tenant_id, jobKind: "browser_run", jobId: r.id, reservationId: derivedId(r.tenant_id, r.id, "browser-hold"),
      amount: r.max_steps * config.stepPrice, currency: config.currency, now: at,
    }, DEFAULT_JOB_REGISTRY);
    if (!held) return stop("insufficient_funds");
    const t = await qOne<{ allowed_origins: string[]; allowed_paths: string[]; asset_paths: string[];
      sign_in_path: string | null; secret_ref: string | null }>(tx,
      `SELECT t.allowed_origins, t.allowed_paths, t.asset_paths, t.sign_in_path, c.secret_ref FROM browser_targets t
         LEFT JOIN browser_credentials c ON c.tenant_id=t.tenant_id AND c.target_id=t.id WHERE t.tenant_id=$1 AND t.id=$2`,
      [r.tenant_id, r.target_id]);
    if (!t?.sign_in_path) return stop("disabled");
    const creds = t.secret_ref ? await deps.credentials.resolve(tx,
      { tenantId: r.tenant_id, targetId: r.target_id, secretRef: t.secret_ref }).catch(() => null) : null;
    if (!creds) return stop("needs_owner");
    const token = deps.newToken(), leaseUntil = new Date(at.getTime() + config.leaseMs), started = r.started_at ?? at;
    const u = (await qOne<RunRow>(tx, `UPDATE browser_runs SET status='running', started_at=$3, attempt=attempt+1,
      lease_hash=$4, lease_until=$5 WHERE tenant_id=$1 AND id=$2 RETURNING ${RUN_COLUMNS}`,
    [r.tenant_id, r.id, started, sha256(token), leaseUntil]))!;
    return { runId: u.id, tenantId: u.tenant_id, targetId: u.target_id, taskKind: u.task_kind, month: u.params.month ?? "",
      attempt: u.attempt, leaseToken: token, leaseUntil: leaseUntil.toISOString(), maxSteps: u.max_steps, stepsDone: u.steps,
      deadlineAt: new Date(started.getTime() + u.deadline_ms).toISOString(),
      target: { allowedOrigins: t.allowed_origins, allowedPaths: t.allowed_paths, assetPaths: t.asset_paths, signInPath: t.sign_in_path },
      credentials: { username: creds.username, password: creds.password } };
  });

  return {
    async claim(): Promise<BrowserClaim | null> {
      for (let i = 0; i < 25; i += 1) { const c = await claimOne(); if (c === null || c !== "closed") return c; }
      return null;
    },
    control: (lease: Lease) => deps.service(async (tx): Promise<BrowserAdmission> => {
      await lockBudgetOf(tx, lease);
      const { row, at } = await leasedRun(tx, lease, false);
      if (row.stop_reason) return { stop: row.stop_reason };
      if (row.status !== "running") throw new TenantDenied(); // Nothing is reserved for a run that is done.
      assertAlive(row, at);
      if (row.steps_inflight > 0) throw new Conflict("The last step of this run was not reported yet", { reason: "step_open" });
      const reason = await admissionReason(tx, row);
      const admittedAt = now();
      assertAlive(row, admittedAt);
      if (reason) return await closeRun(tx, row, { status: "stopped", reason }, admittedAt), { stop: reason };
      await tx.query("UPDATE browser_runs SET lease_until=$3, steps_inflight=1, reserved_cost_micros=$4 WHERE tenant_id=$1 AND id=$2",
      [row.tenant_id, row.id, new Date(admittedAt.getTime() + config.leaseMs), reserve]);
      const step = await nextSeq(tx, row.tenant_id, row.id); // One step is open at a time, so this is the seq its event will get.
      return { stop: null, step, stepLimits: { maxRequestBytes: config.stepMaxRequestBytes, maxOutputTokens: config.stepMaxOutputTokens } };
    }),
    /** BT-9: the reported usage replaces one step's reservation; without usage the step costs what it reserved. */
    appendEvent: (lease: Lease, input: BrowserEventInput) => settled(deps.service(async (tx) => {
      const { row, at } = await leasedRun(tx, lease, false), { usage } = input;
      if (usage && usage.lane !== "personal_data") throw new ValidationFailed("Browser tasks use the personal-data lane");
      const billed = usage ? priceUsage(config.modelPrices, usage.model, usage) : null;
      if (row.status !== "running" || row.lease_until!.getTime() <= at.getTime())
        return { row, seq: null, stop: null, overrun: usage ? await lateBill(tx, row, input.step, usage, billed!, at) : null };
      const loc = input.url === undefined ? null : eventLocation(input.url);
      const admitted = row.steps_inflight > 0 && input.step === await nextSeq(tx, row.tenant_id, row.id);
      if (!admitted && await sentAgain(tx, row, input, loc)) return { row, seq: input.step, stop: null, overrun: null };
      const held = admitted ? Number(row.reserved_cost_micros) : 0;
      const cost = billed ?? held, overrun = usage && cost > held ? new ModelBillOverrun(usage.model, held, cost) : null;
      if (input.screenshotRef && !(await qOne(tx,
        "SELECT 1 FROM browser_run_artifacts WHERE tenant_id=$1 AND run_id=$2 AND id=$3",
        [row.tenant_id, row.id, input.screenshotRef]))) throw new ValidationFailed("The screenshot is not a file of this run");
      let reason: BrowserStopReason | null = (await switchReason(tx, row)).reason ?? (pastDeadline(row, at) ? "deadline" : null);
      if (!admitted) { // Its bill counts beside the step that is open, but a runner that skips an admission may not go on.
        reason ??= "runner_error"; await abandonInflight(tx, row, at);
      }
      const action = admitted ? input.action : "stop";
      const seq = await insertEvent(tx, row, {
        origin: loc?.origin ?? null, path: loc?.path ?? null, action, screenshotRef: input.screenshotRef ?? null,
        ...usage, costMicros: cost,
      }, at);
      const u = (await qOne<RunRow>(tx,
        `UPDATE browser_runs SET steps=steps+$3, cost_micros=cost_micros+$4, lease_until=$5, steps_inflight=0, reserved_cost_micros=0
          WHERE tenant_id=$1 AND id=$2 RETURNING ${RUN_COLUMNS}`,
        [row.tenant_id, row.id, action === "stop" ? 0 : 1, cost, new Date(at.getTime() + config.leaseMs)]))!;
      if (!reason && Number(u.cost_micros) > Number(u.max_cost_micros)) reason = "cost_cap";
      if (!reason) {
        const s = await loadSettings(tx, row.tenant_id, false);
        if (s && await overDayCost(tx, row.tenant_id, at, 0, s.max_cost_micros_per_day)) reason = "cost_cap";
      }
      if (reason) await closeRun(tx, u, { status: "stopped", reason }, at);
      return { row, seq, stop: reason, overrun };
    })),
    async putArtifact(lease: Lease, input: { kind: "invoice_pdf" | "screenshot"; name: string; bytes: Uint8Array }) {
      const pdf = input.kind === "invoice_pdf", max = pdf ? BROWSER_LIMITS.maxPdfBytes : BROWSER_LIMITS.maxScreenshotBytes;
      if (input.bytes.byteLength < 1 || input.bytes.byteLength > max) throw new ValidationFailed("The file is empty or too large");
      if (!startsWith(input.bytes, pdf ? [0x25, 0x50, 0x44, 0x46, 0x2d] : [0x89, 0x50, 0x4e, 0x47]))
        throw new ValidationFailed(pdf ? "Only PDF files are kept" : "Only PNG screenshots are kept");
      const digest = sha256(input.bytes);
      return deps.service(async (tx) => {
        const { row, at } = await leasedRun(tx, lease, true);
        const existing = await qOne<{ id: string }>(tx,
          "SELECT id FROM browser_run_artifacts WHERE tenant_id=$1 AND run_id=$2 AND sha256=$3", [row.tenant_id, row.id, digest]);
        if (existing) return { id: existing.id, duplicate: true };
        if (pdf && Number((await qOne<{ n: string }>(tx,
          "SELECT count(*)::text AS n FROM browser_run_artifacts WHERE tenant_id=$1 AND run_id=$2 AND kind='invoice_pdf'",
          [row.tenant_id, row.id]))!.n) >= BROWSER_LIMITS.maxPdfsPerRun)
          throw new Conflict("A run keeps at most 50 PDFs", { reason: "artifact_cap" });
        const id = derivedId(row.tenant_id, row.id, digest, "browser-artifact");
        const key = artifactKey(row.tenant_id, row.id, id, pdf ? "pdf" : "png");
        await tx.query("INSERT INTO browser_run_artifacts (tenant_id, id, run_id, kind, name, storage_key, bytes, sha256, created_at)" +
          " VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)",
        [row.tenant_id, id, row.id, input.kind, safeArtifactName(input.name), key, input.bytes.byteLength, digest, at]);
        return await deps.artifacts.put(key, input.bytes, pdf ? "application/pdf" : "image/png"), { id, duplicate: false };
      });
    },
    finish: (lease: Lease, input: BrowserFinishInput) => deps.service(async (tx): Promise<BrowserRun> => {
      const { row, at } = await leasedRun(tx, lease, false);
      if (row.status === "running") { assertAlive(row, at); await abandonInflight(tx, row, at); }
      const capped: BrowserStopReason | null = pastDeadline(row, at) ? "deadline"
        : row.steps > row.max_steps ? "step_cap" : Number(row.cost_micros) > Number(row.max_cost_micros) ? "cost_cap" : null;
      const out = input.outcome === "read_done"
        ? (capped ? { status: "stopped" as const, reason: capped } : { status: "completed" as const })
        : { status: "stopped" as const, reason: input.reason };
      const closed = row.status === "queued" || row.status === "running" ? await closeRun(tx, row, out, at) : row;
      return (await getBrowserRun(tx, closed.tenant_id, closed.id)) ?? mapRun(closed);
    }),
    /** BT-12: one transaction per run, so that no sweep holds the wallet of one company while it waits for another's. */
    async closeStalledRuns(limit = 100) {
      const at = now(), stalled = "status='running' AND started_at + make_interval(secs => (deadline_ms + $2) / 1000.0) < $1";
      const due = await deps.service((tx) => qRows<{ id: string }>(tx,
        `SELECT id FROM browser_runs WHERE ${stalled} ORDER BY started_at, id LIMIT $3`, [at, config.stallGraceMs, limit]));
      let closed = 0;
      for (const { id } of due) closed += await deps.service(async (tx) => {
        const r = await qOne<RunRow>(tx, `SELECT ${RUN_COLUMNS} FROM browser_runs WHERE ${stalled} AND id=$3 FOR UPDATE SKIP LOCKED`,
          [at, config.stallGraceMs, id]);
        return r ? (await closeRun(tx, r, { status: "stopped", reason: "stalled" }, now()), 1) : 0;
      });
      return closed;
    },
    getRun: (tid: string, runId: string) => deps.service((tx) => getBrowserRun(tx, tid, runId)),
  };
}
export type BrowserRunnerService = ReturnType<typeof createBrowserRunnerService>;
export interface BrowserJobDeps {
  readonly service: BrowserRunnerService; readonly runner: BrowserRunner;
  readonly browserRoot: string; readonly signal?: AbortSignal;
}
/** BT-7: claim one browser job, run it through hooks with final secret redaction (BT-8), and finish. */
export async function runBrowserJob(deps: BrowserJobDeps): Promise<{ claim: BrowserClaim; run: BrowserRun } | null> {
  const claim = await deps.service.claim();
  if (!claim) return null;
  const lease = { runId: claim.runId, token: claim.leaseToken }, redact = createSecretRedactor(claim.credentials);
  let finish: BrowserFinishInput, step = 0;
  try {
    const out = await deps.runner.plan({
      claim, profileDir: profilePath(deps.browserRoot, claim.tenantId, claim.targetId),
      hooks: {
        beforeStep: async () => {
          const admission = await deps.service.control(lease);
          if (admission.stop === null) step = admission.step;
          return admission;
        },
        recordStep: (input) => deps.service.appendEvent(lease,
          { ...input, step, ...(input.url === undefined ? {} : { url: redact.url(input.url) }) }),
        saveArtifact: (input) => deps.service.putArtifact(lease, { ...input, name: redact.text(input.name) }),
      },
    }, deps.signal);
    finish = out.outcome === "read_done" ? { outcome: "read_done" }
      : { outcome: "stopped", reason: out.outcome === "stopped" ? out.reason : "runner_error" };
  } catch { finish = { outcome: "stopped", reason: "runner_error" }; }
  return { claim, run: await deps.service.finish(lease, finish) };
}
