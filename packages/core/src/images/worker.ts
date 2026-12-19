// IM-5, IM-7..IM-11, IM-15: image worker (service-role leases, vendor calls outside tx, action-only writes).
import {
  Conflict, MEDIA_LIMITS, mediaObjectKeys, TenantDenied,
  type ImageFailureReason, type JsonValue, type SiteObjectStore,
} from "@zs/contracts";
import type { ScopedDatabase, Transaction } from "@zs/db";
import { actionCommand, clockNow, drainClaims, errorText, many, one, safeReport } from "../automation/worker-loop.js";
import { derivedId } from "../edge/ids.js";
import { directDispatch, type Authorize, type EdgeDependencies } from "../edge/session.js";
import { captureReservation, heldReservationForJob, releaseReservation, reserveForJob } from "../wallet/index.js";
import { findAllowedModel } from "./allowlist.js";
import { checkMatte, checkProductPixels, composite, effectiveAlpha, MATTE_PRESETS } from "./compose.js";
import type { ImageConfig } from "./config.js";
import {
  ImageAdapterRefused, ImageOutcomeUnknown, sha256Hex,
  type ImageWorkflowPort, type PresetInput, type PresetOutput,
} from "./port.js";
import { decodePng, encodeRgbaPng, imageIsComplete, readImageInfo, sizeAllowed } from "./png.js";
import type { VariantRow } from "./records.js";

export const IMAGE_WORKER_ACTIONS: readonly string[] = Object.freeze(["media.variant.stage", "media.variant.fail"]);
export const imageActorId = (tenantId: string) => derivedId(tenantId, "image-worker", "actor");
/** IM-15: worker principal may only stage or fail variants. */
export const imageWorkerAuthorize: Authorize = async (_tx, binding) => {
  if (!IMAGE_WORKER_ACTIONS.includes(binding.actionType)) throw new TenantDenied();
};

export type ImageReport =
  | { readonly kind: "staged" | "promoted" | "expired"; readonly tenantId: string; readonly variantId: string }
  | { readonly kind: "failed"; readonly tenantId: string; readonly variantId: string; readonly reason: ImageFailureReason }
  | { readonly kind: "error"; readonly tenantId: string; readonly variantId: string; readonly error: string };
export interface ImageWorkerDeps {
  readonly service: <T>(work: (tx: Transaction) => Promise<T>) => Promise<T>;
  readonly db: ScopedDatabase;
  readonly store: SiteObjectStore;
  readonly port: ImageWorkflowPort;
  readonly config: ImageConfig;
  readonly clock: { now(): Date };
  readonly generateId: () => string;
  readonly report?: (event: ImageReport) => void;
}
export interface ImageRunSummary {
  readonly started: number; readonly staged: number; readonly failed: number;
  readonly promoted: number; readonly expired: number; readonly captured: number; readonly released: number;
}

const BATCH = 10, SWEEP_PAGE = 100, SWEEP_WINDOW_MS = 7 * 24 * 60 * 60 * 1000, PNG = "image/png";
type Verdict =
  | {
    readonly ok: true; readonly bytes: Uint8Array; readonly contentType: "image/png" | "image/webp";
    readonly matte: Uint8Array | null; readonly background: Uint8Array | null;
  }
  | { readonly ok: false; readonly reason: ImageFailureReason };
const refuse = (reason: ImageFailureReason): Verdict => ({ ok: false, reason });
const tryDecode = (bytes: Uint8Array) => { try { return decodePng(bytes); } catch { return null; } };

/** IM-9: verify vendor output against our own deterministic composite; stage our composite. */
function verify(variant: VariantRow, source: { bytes: Uint8Array; sha256: string }, output: PresetOutput): Verdict {
  if (sha256Hex(output.bytes) !== output.sha256
    || (output.matte && sha256Hex(output.matte.bytes) !== output.matte.sha256)
    || (output.background && sha256Hex(output.background.bytes) !== output.background.sha256)) return refuse("digest_mismatch");
  if (output.bytes.byteLength > MEDIA_LIMITS.fileBytes) return refuse("output_invalid");
  if (!MATTE_PRESETS.has(variant.preset)) {
    const srcInfo = readImageInfo(source.bytes), info = readImageInfo(output.bytes);
    if (!srcInfo || !info || !sizeAllowed(info.width, info.height) || info.width !== output.width
      || info.height !== output.height || info.contentType !== output.contentType
      || !imageIsComplete(output.bytes, info.contentType)) return refuse("output_invalid");
    if (Math.abs(info.width * srcInfo.height - info.height * srcInfo.width) > Math.max(srcInfo.width, srcInfo.height))
      return refuse("size_changed");
    return { ok: true, bytes: output.bytes, contentType: output.contentType, matte: null, background: null };
  }
  const srcImg = tryDecode(source.bytes);
  if (!srcImg) return refuse("source_undecodable");
  const matte = output.matte ? checkMatte(output.matte.bytes, srcImg) : { ok: false as const };
  if (!matte.ok) return refuse("matte_invalid");
  const bg = variant.preset === "studio_background_swap" ? (output.background ? tryDecode(output.background.bytes) : null) : null;
  if (variant.preset === "studio_background_swap" && (!bg || bg.width !== srcImg.width || bg.height !== srcImg.height))
    return refuse("output_invalid");
  const expected = composite(srcImg, matte.alpha, bg), produced = tryDecode(output.bytes);
  if (!produced) return refuse("output_invalid");
  const lock = checkProductPixels(expected, effectiveAlpha(srcImg, matte.alpha), produced);
  if (!lock.ok) return refuse(lock.reason);
  const staged = encodeRgbaPng(expected);
  if (staged.byteLength > MEDIA_LIMITS.fileBytes) return refuse("output_invalid");
  return {
    ok: true, bytes: staged, contentType: PNG,
    matte: output.matte!.bytes, background: bg ? output.background!.bytes : null,
  };
}

export function createImageWorker(deps: ImageWorkerDeps) {
  if (deps.port.adapter !== deps.config.adapter) throw new Error("The image port does not match the configured adapter");
  const now = () => clockNow(deps.clock);
  const edge: EdgeDependencies = { db: deps.db, clock: deps.clock, generateId: deps.generateId };
  const report = (event: ImageReport) => safeReport(deps.report, event);
  const reportErr = (tenantId: string, variantId: string, error: unknown, fallback = "unknown") =>
    report({ kind: "error", tenantId, variantId, error: errorText(error, fallback, 300) });
  const dispatch = (tenantId: string, variantId: string, step: string, actionType: string, payload: JsonValue) =>
    directDispatch(edge, tenantId, imageActorId(tenantId), imageWorkerAuthorize)(
      actionCommand(tenantId, actionType, "media_variant", variantId, `image-job:${variantId}:${step}`, payload));

  async function fail(
    tenantId: string, variantId: string, reason: ImageFailureReason,
    providerJobId: string | null = null, expectStatus: "queued" | "running" = "running",
  ): Promise<void> {
    try {
      await dispatch(tenantId, variantId, "fail", "media.variant.fail", { variantId, reason, providerJobId, expectStatus });
    } catch (error) {
      if (error instanceof Conflict && (error.details as { reason?: string } | undefined)?.reason === "variant_changed") return;
      throw error;
    }
    report({ kind: "failed", tenantId, variantId, reason });
  }

  /** IM-13: reject key reuse with different bytes; identical bytes are an idempotent retry. */
  async function putOnce(key: string, bytes: Uint8Array, contentType: string): Promise<void> {
    if (await deps.store.put(key, bytes, { contentType, onlyIf: { absent: true } })) return;
    const existing = await deps.store.get(key);
    if (!existing || sha256Hex(existing.body) !== sha256Hex(bytes))
      throw new Error("A stored image does not match its digest");
  }

  const rememberJob = async (tenantId: string, variantId: string, providerJobId: string | null) => {
    if (!providerJobId) return;
    await deps.service((tx) => tx.query(
      "UPDATE image_variants SET provider_job_id=$3 WHERE tenant_id=$1 AND id=$2 AND status='running' AND provider_job_id IS NULL",
      [tenantId, variantId, providerJobId]));
  };

  async function loadInput(tenantId: string, variant: VariantRow): Promise<PresetInput | null> {
    const info = await deps.service((tx) => one<{ content_type: string; width: number; height: number }>(tx,
      "SELECT content_type, width, height FROM media_assets WHERE tenant_id=$1 AND id=$2",
      [tenantId, variant.source_asset_id]));
    const obj = info ? await deps.store.get(mediaObjectKeys.asset(tenantId, variant.source_sha256)) : null;
    if (!info || !obj || sha256Hex(obj.body) !== variant.source_sha256) return null;
    return {
      tenantId, variantId: variant.id, preset: variant.preset, params: variant.params, idempotencyKey: variant.id,
      source: {
        bytes: obj.body, contentType: info.content_type, sha256: variant.source_sha256,
        width: info.width, height: info.height,
      },
    };
  }

  async function finish(
    variant: VariantRow, tenantId: string, source: { bytes: Uint8Array; sha256: string },
    output: PresetOutput, providerJobId: string | null,
  ): Promise<"staged" | "failed"> {
    const jobId = output.provenance.providerJobId ?? providerJobId;
    const entry = findAllowedModel(output.provenance.adapter, output.provenance.modelId);
    if (!entry) { await fail(tenantId, variant.id, "model_not_allowed", jobId); return "failed"; }
    const verdict = verify(variant, source, output);
    if (!verdict.ok) { await fail(tenantId, variant.id, verdict.reason, jobId); return "failed"; }
    const sha256 = sha256Hex(verdict.bytes);
    const matteSha256 = verdict.matte ? sha256Hex(verdict.matte) : null;
    const backgroundSha256 = verdict.background ? sha256Hex(verdict.background) : null;
    await rememberJob(tenantId, variant.id, jobId); // Persist job ID before writing files for retry lookup.
    const writes: (readonly [string, Uint8Array, string])[] = [
      [mediaObjectKeys.staging(tenantId, variant.id, sha256), verdict.bytes, verdict.contentType],
    ];
    if (verdict.matte && matteSha256)
      writes.push([mediaObjectKeys.matte(tenantId, variant.id, matteSha256), verdict.matte, PNG]);
    if (verdict.background && backgroundSha256)
      writes.push([mediaObjectKeys.background(tenantId, variant.id, backgroundSha256), verdict.background, PNG]);
    for (const [key, bytes, ct] of writes) await putOnce(key, bytes, ct);
    await dispatch(tenantId, variant.id, "stage", "media.variant.stage", {
      variantId: variant.id, sha256, matteSha256, backgroundSha256,
      adapter: output.provenance.adapter, modelId: output.provenance.modelId, modelLicense: entry.license,
      workflowHash: output.provenance.workflowHash, promptText: output.provenance.promptText,
      providerJobId: jobId, vendorCostMicros: output.provenance.vendorCostMicros,
    });
    report({ kind: "staged", tenantId, variantId: variant.id });
    return "staged";
  }

  type ClaimItem = { tenantId: string; variant: VariantRow; failReason?: ImageFailureReason };
  const claim = (skip: readonly string[]) => deps.service(async (tx): Promise<{ id: string; item: ClaimItem } | null> => {
    const row = await one<VariantRow & { tenant_id: string }>(tx,
      `SELECT tenant_id, id, source_asset_id, source_sha256, preset, params, status, price_minor, currency, created_by, created_at
         FROM image_variants WHERE status='queued' AND id <> ALL($1::uuid[]) ORDER BY created_at, id LIMIT 1 FOR UPDATE SKIP LOCKED`,
      [skip]);
    if (!row) return null;
    if (!findAllowedModel(deps.port.adapter, deps.port.modelId(row.preset)))
      return { id: row.id, item: { tenantId: row.tenant_id, variant: row, failReason: "model_not_allowed" } };
    const held = await reserveForJob(tx, {
      tenantId: row.tenant_id, jobKind: "image_job", jobId: row.id,
      reservationId: derivedId(row.tenant_id, row.id, "image-reservation"),
      amount: row.price_minor, currency: row.currency, now: now(),
    });
    if (!held) return { id: row.id, item: { tenantId: row.tenant_id, variant: row, failReason: "insufficient_funds" } };
    await tx.query("UPDATE image_variants SET status='running' WHERE tenant_id=$1 AND id=$2 AND status='queued'",
      [row.tenant_id, row.id]);
    return { id: row.id, item: { tenantId: row.tenant_id, variant: row } };
  });

  async function execute(variant: VariantRow, tenantId: string): Promise<"staged" | "failed" | "unknown"> {
    const input = await loadInput(tenantId, variant);
    if (!input) { await fail(tenantId, variant.id, "digest_mismatch"); return "failed"; }
    const readable = MATTE_PRESETS.has(variant.preset) ? tryDecode(input.source.bytes) : readImageInfo(input.source.bytes);
    if (!readable) { await fail(tenantId, variant.id, "source_undecodable"); return "failed"; }
    let output: PresetOutput;
    try { output = await deps.port.runPreset(input); } catch (error) {
      if (error instanceof ImageAdapterRefused) { await fail(tenantId, variant.id, "adapter_error"); return "failed"; }
      if (error instanceof ImageOutcomeUnknown) await rememberJob(tenantId, variant.id, error.providerJobId);
      return "unknown"; // Never resend an unknown outcome.
    }
    return finish(variant, tenantId, input.source, output, null);
  }

  async function resolveUnknown(skip: ReadonlySet<string>, summary: { staged: number; failed: number }): Promise<void> {
    const rows = await deps.service((tx) => many<VariantRow & { tenant_id: string; held_at: Date | null }>(tx,
      `SELECT v.tenant_id, v.id, v.source_asset_id, v.source_sha256, v.preset, v.params, v.provider_job_id,
              (SELECT r.created_at FROM wallet_reservations r WHERE r.tenant_id=v.tenant_id AND r.job_kind='image_job'
                 AND r.job_id=v.id ORDER BY r.created_at LIMIT 1) AS held_at
         FROM image_variants v WHERE v.status='running' ORDER BY v.created_at, v.id LIMIT $1`, [BATCH * 5]));
    for (const row of rows) {
      if (skip.has(row.id)) continue;
      const failRow = async (reason: ImageFailureReason) => {
        await fail(row.tenant_id, row.id, reason, row.provider_job_id);
        summary.failed += 1;
      };
      try {
        const waited = row.held_at ? now().getTime() - row.held_at.getTime() : Infinity;
        if (row.provider_job_id) {
          const input = await loadInput(row.tenant_id, row);
          if (!input) { await failRow("digest_mismatch"); continue; }
          let answer: Awaited<ReturnType<ImageWorkflowPort["lookup"]>> = { state: "pending" };
          try { answer = await deps.port.lookup(row.provider_job_id, input); }
          catch (error) { reportErr(row.tenant_id, row.id, error, "lookup failed"); }
          if (answer.state === "done") {
            summary[(await finish(row, row.tenant_id, input.source, answer.output, row.provider_job_id)) === "staged"
              ? "staged" : "failed"] += 1;
            continue;
          }
          if (answer.state === "failed") { await failRow("adapter_error"); continue; }
        }
        if (waited >= deps.config.outcomeWaitMs) await failRow("outcome_unknown");
      } catch (error) { reportErr(row.tenant_id, row.id, error); }
    }
  }

  async function settle(): Promise<{ captured: number; released: number }> {
    const rows = await deps.service((tx) => many<{ tenant_id: string; job_id: string; status: string }>(tx,
      `SELECT r.tenant_id, r.job_id, v.status FROM wallet_reservations r
         JOIN image_variants v ON v.tenant_id=r.tenant_id AND v.id=r.job_id
        WHERE r.job_kind='image_job' AND r.status='held'
          AND (v.status IN ('staged','approved','promoted','expired','rejected')
            OR (v.status='failed' AND v.failure_reason <> 'outcome_unknown'))
        ORDER BY r.created_at LIMIT 200`));
    let captured = 0, released = 0;
    for (const row of rows) {
      await deps.service(async (tx) => {
        const held = await heldReservationForJob(tx, row.tenant_id, "image_job", row.job_id);
        if (!held) return;
        const at = now();
        if (row.status === "failed") {
          if ((await releaseReservation(tx, { tenantId: row.tenant_id, reservationId: held.id, now: at })) === "released")
            released += 1;
        } else if ((await captureReservation(tx, {
          tenantId: row.tenant_id, reservationId: held.id,
          ledgerId: derivedId(row.tenant_id, held.id, "image-capture"), now: at,
        })) === "captured") captured += 1;
      });
    }
    return { captured, released };
  }

  const sweepCursor: Record<"expired" | "rejected", { at: Date; id: string } | null> = { expired: null, rejected: null };
  async function expire(): Promise<number> {
    const expired = await deps.service((tx) => many<{ tenant_id: string; id: string; sha256: string }>(tx,
      `UPDATE image_variants SET status='expired'
        WHERE (tenant_id,id) IN (SELECT tenant_id, id FROM image_variants WHERE status='staged' AND expires_at <= $1
          ORDER BY expires_at LIMIT 100 FOR UPDATE SKIP LOCKED) RETURNING tenant_id, id, sha256`, [now()]));
    for (const r of expired) report({ kind: "expired", tenantId: r.tenant_id, variantId: r.id });
    const since = new Date(now().getTime() - SWEEP_WINDOW_MS);
    for (const kind of ["expired", "rejected"] as const) {
      const col = kind === "expired" ? "expires_at" : "rejected_at", after = sweepCursor[kind];
      const page = await deps.service((tx) => many<{ tenant_id: string; id: string; sha256: string; at: Date }>(tx,
        `SELECT tenant_id, id, sha256, ${col} AS at FROM image_variants
          WHERE status=$1 AND ${col} > $2 AND ($3::timestamptz IS NULL OR (${col}, id) > ($3::timestamptz, $4::uuid))
          ORDER BY ${col}, id LIMIT ${SWEEP_PAGE}`, [kind, since, after?.at ?? null, after?.id ?? null]));
      const last = page.at(-1);
      sweepCursor[kind] = page.length === SWEEP_PAGE && last ? { at: last.at, id: last.id } : null;
      for (const r of page) {
        await deps.store.delete(mediaObjectKeys.staging(r.tenant_id, r.id, r.sha256))
          .catch((e: unknown) => reportErr(r.tenant_id, r.id, e, "delete failed"));
      }
    }
    return expired.length;
  }

  async function promote(): Promise<number> {
    let promoted = 0;
    await drainClaims(BATCH,
      (skip) => deps.service(async (tx) => {
        const row = await one<VariantRow & { tenant_id: string }>(tx,
          `SELECT tenant_id, id, sha256, approved_at FROM image_variants
            WHERE status='approved' AND id <> ALL($1::uuid[]) ORDER BY approved_at, id LIMIT 1 FOR UPDATE SKIP LOCKED`,
          [skip]);
        if (!row) return null;
        const tenantId = row.tenant_id;
        const staged = await deps.store.get(mediaObjectKeys.staging(tenantId, row.id, row.sha256!));
        const info = staged ? readImageInfo(staged.body) : null;
        if (!staged || !info || sha256Hex(staged.body) !== row.sha256) {
          reportErr(tenantId, row.id, "The staged image is missing or changed");
          return { id: row.id, item: null };
        }
        await putOnce(mediaObjectKeys.asset(tenantId, row.sha256!), staged.body, info.contentType);
        const at = now(), actor = imageActorId(tenantId);
        await tx.query(
          `INSERT INTO media_assets
             (tenant_id,id,sha256,content_type,byte_length,width,height,origin,variant_id,created_by,created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,'variant',$8,$9,$10) ON CONFLICT (tenant_id,sha256) DO NOTHING`,
          [tenantId, derivedId(tenantId, row.id, "media-asset"), row.sha256, info.contentType, staged.body.byteLength,
            info.width, info.height, row.id, actor, at]);
        const asset = (await one<{ id: string }>(tx,
          "SELECT id FROM media_assets WHERE tenant_id=$1 AND sha256=$2", [tenantId, row.sha256]))!;
        await tx.query(
          `INSERT INTO source_records
             (tenant_id,id,subject_type,subject_id,source,source_ref,observed_at,fresh_until,revision,recorded_by,recorded_at,updated_at)
           VALUES ($1,$2,'media_asset',$3,'image_variant',$4,$5,NULL,1,$6,$5,$5)
           ON CONFLICT (tenant_id,subject_type,subject_id,source) DO NOTHING`,
          [tenantId, derivedId(tenantId, row.id, "source-record"), asset.id, row.id, at, actor]);
        await tx.query(
          "UPDATE image_variants SET status='promoted', promoted_at=$3 WHERE tenant_id=$1 AND id=$2 AND status='approved'",
          [tenantId, row.id, at]);
        return { id: row.id, item: tenantId };
      }),
      async (id, tenantId) => { if (tenantId) { promoted += 1; report({ kind: "promoted", tenantId, variantId: id }); } },
      (id, tenantId, error) => reportErr(tenantId ?? "", id, error));
    return promoted;
  }

  return {
    async runOnce(): Promise<ImageRunSummary> {
      const summary = { started: 0, staged: 0, failed: 0, promoted: 0, expired: 0, captured: 0, released: 0 };
      const handled = new Set<string>();
      await drainClaims(BATCH, claim, async (id, item) => {
        handled.add(id);
        if (item.failReason) { await fail(item.tenantId, id, item.failReason, null, "queued"); summary.failed += 1; return; }
        summary.started += 1;
        const outcome = await execute(item.variant, item.tenantId);
        if (outcome === "staged") summary.staged += 1;
        else if (outcome === "failed") summary.failed += 1;
      }, (id, item, error) => reportErr(item.tenantId, id, error));
      await resolveUnknown(handled, summary);
      summary.promoted = await promote();
      summary.expired = await expire();
      return { ...summary, ...(await settle()) };
    },
    settle,
  };
}
export type ImageWorker = ReturnType<typeof createImageWorker>;
