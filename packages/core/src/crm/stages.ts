// Pipeline stage editor (crm.md rev 4, C-25..C-33). Outside crmHandlers (C-23).
import {
  archiveStageCommandSchema, Conflict, createStageCommandSchema, MAX_LIVE_STAGES, MAX_TOTAL_STAGES,
  renameStageCommandSchema, reorderStagesCommandSchema, restoreStageCommandSchema, stageOutputSchema,
  TenantDenied, ValidationFailed,
  type ArchiveStageCommand, type CreateStageCommand, type PipelineSummary,
  type RenameStageCommand, type ReorderStagesCommand, type RestoreStageCommand, type StageOutput,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import type { ActionHandler } from "../actions/dispatch.js";
import { getPipeline } from "../reads/crm.js";
import {
  actionHandler, all, clockInstant, countRows, createTarget, dispatchWith, hasRow,
  lockScoped, one, ownedTarget, pgCode, pgConstraint, rowOwned, stageArchived,
} from "./rows.js";

export const CREATE_STAGE_ACTION = "crm.stage.create", RENAME_STAGE_ACTION = "crm.stage.rename";
export const REORDER_STAGES_ACTION = "crm.stage.reorder", ARCHIVE_STAGE_ACTION = "crm.stage.archive";
export const RESTORE_STAGE_ACTION = "crm.stage.restore";

interface StageRow { id: string; pipeline_id: string; name: string; position: number; archived_at: Date | null }
const lockPipeline = (tx: Transaction, t: string, id: string) => lockScoped(tx, "crm-pipeline", t, id);
const loadStage = (tx: Transaction, t: string, id: string) =>
  one<StageRow>(tx, "SELECT id, pipeline_id, name, position, archived_at FROM crm_stages WHERE tenant_id=$1 AND id=$2", [t, id]);
const liveCount = (tx: Transaction, t: string, p: string) =>
  countRows(tx, "SELECT count(*)::text AS n FROM crm_stages WHERE tenant_id=$1 AND pipeline_id=$2 AND archived_at IS NULL", [t, p]);
const nextPos = (tx: Transaction, t: string, p: string) =>
  countRows(tx, "SELECT (coalesce(max(position), -1) + 1)::text AS n FROM crm_stages WHERE tenant_id=$1 AND pipeline_id=$2", [t, p]);
const requireLimit = (n: number, limit: number, msg: string) => {
  if (n >= limit) throw new Conflict(msg, { reason: "stage_limit", limit });
};
const requireFreeName = async (tx: Transaction, t: string, p: string, name: string, exceptId: string | null) => {
  if (await hasRow(tx,
    `SELECT 1 FROM crm_stages WHERE tenant_id=$1 AND pipeline_id=$2 AND archived_at IS NULL
      AND lower(name) = lower($3) AND ($4::uuid IS NULL OR id <> $4)`, [t, p, name, exceptId]))
    throw new Conflict("Another stage in this pipeline has that name", { reason: "name_in_use" });
};
const requireRoom = async (tx: Transaction, t: string, p: string) =>
  requireLimit(await liveCount(tx, t, p), MAX_LIVE_STAGES, `A pipeline holds at most ${MAX_LIVE_STAGES} stages`);
const answer = async (tx: Transaction, t: string, p: string): Promise<{ result: PipelineSummary }> => {
  const pipeline = await getPipeline(tx, t, p);
  if (!pipeline) throw new TenantDenied();
  return { result: pipeline };
};

const STAGE_CHECKS: Readonly<Record<string, [string, string]>> = {
  crm_stages_archive_empty: ["The stage still holds deals", "stage_has_deals"],
  crm_deals_stage_live: ["The stage is archived", "stage_archived"],
  crm_deals_currency_code: ["A deal's currency is not an ISO 4217 code; set its value first", "invalid_currency"],
};
const stageHandler = <P extends { stageId: string }>(
  schema: Parameters<typeof actionHandler<P>>[1],
  apply: (ctx: { tx: Transaction; t: string; at: string; payload: P; stage: StageRow }) => Promise<void>,
  mapError?: ActionHandler["mapError"],
) => actionHandler(ownedTarget("crm_stages", "stage"), schema, async ({ tx, binding, now, payload }) => {
  const t = binding.tenantId, first = await loadStage(tx, t, payload.stageId);
  if (!first) throw new TenantDenied();
  await lockPipeline(tx, t, first.pipeline_id);
  const stage = (await loadStage(tx, t, payload.stageId)) ?? first;
  await apply({ tx, t, at: clockInstant(now), payload, stage });
  return answer(tx, t, stage.pipeline_id);
}, mapError ? { mapError } : undefined);

export const createStageHandler = actionHandler(createTarget("crm_stages", "stage", "stage"), createStageCommandSchema,
  async ({ tx, binding, payload: input }) => {
    const t = binding.tenantId;
    if (!(await rowOwned(tx, "SELECT 1 FROM crm_pipelines WHERE tenant_id=$1 AND id=$2", [t, input.pipelineId])))
      throw new TenantDenied();
    await lockPipeline(tx, t, input.pipelineId);
    await requireFreeName(tx, t, input.pipelineId, input.name, null);
    await requireRoom(tx, t, input.pipelineId);
    const total = await countRows(tx,
      "SELECT count(*)::text AS n FROM crm_stages WHERE tenant_id=$1 AND pipeline_id=$2", [t, input.pipelineId]);
    requireLimit(total, MAX_TOTAL_STAGES, `A pipeline holds at most ${MAX_TOTAL_STAGES} stages, archived ones included`);
    await tx.query("INSERT INTO crm_stages (tenant_id,id,pipeline_id,name,position,outcome) VALUES ($1,$2,$3,$4,$5,$6)",
      [t, input.stageId, input.pipelineId, input.name, await nextPos(tx, t, input.pipelineId), input.outcome]);
    return answer(tx, t, input.pipelineId);
  }, {
    mapError: (e) => pgCode(e) === "23505" && pgConstraint(e) === "crm_stages_pkey"
      ? new Conflict("The stage ID is already in use", { reason: "id_in_use", postgresCode: "23505", constraint: "crm_stages_pkey" })
      : undefined,
  });

export const renameStageHandler = stageHandler(renameStageCommandSchema, async ({ tx, t, payload, stage }) => {
  if (stage.archived_at !== null) throw stageArchived();
  if (stage.name === payload.name) return;
  await requireFreeName(tx, t, stage.pipeline_id, payload.name, stage.id);
  await tx.query("UPDATE crm_stages SET name=$3 WHERE tenant_id=$1 AND id=$2", [t, stage.id, payload.name]);
});

export const reorderStagesHandler = actionHandler(ownedTarget("crm_pipelines", "pipeline"), reorderStagesCommandSchema,
  async ({ tx, binding, payload: input }) => {
    const t = binding.tenantId;
    await lockPipeline(tx, t, input.pipelineId);
    const stages = await all<{ id: string; archived_at: Date | null }>(tx,
      "SELECT id, archived_at FROM crm_stages WHERE tenant_id=$1 AND pipeline_id=$2 ORDER BY position, id", [t, input.pipelineId]);
    const live = new Set(stages.filter((s) => s.archived_at === null).map((s) => s.id));
    // C-29: list must match today's exact live stage set.
    if (live.size !== input.stageIds.length || input.stageIds.some((id) => !live.has(id)))
      throw new Conflict("The pipeline's stages changed", { reason: "stage_set_changed" });
    const order = [...input.stageIds, ...stages.filter((s) => s.archived_at !== null).map((s) => s.id)];
    // Lift clear of 0..n-1 because the unique position constraint is checked row by row.
    await tx.query("UPDATE crm_stages SET position = position + $3 WHERE tenant_id=$1 AND pipeline_id=$2",
      [t, input.pipelineId, await nextPos(tx, t, input.pipelineId)]);
    await tx.query(
      `UPDATE crm_stages s SET position = v.pos FROM unnest($3::uuid[], $4::int[]) AS v(id, pos)
        WHERE s.tenant_id=$1 AND s.pipeline_id=$2 AND s.id = v.id`,
      [t, input.pipelineId, order, order.map((_, i) => i)]);
    return answer(tx, t, input.pipelineId);
  });

export const archiveStageHandler = stageHandler(archiveStageCommandSchema, async ({ tx, t, at, payload, stage }) => {
  if (stage.archived_at !== null) return;
  if (payload.moveDealsTo === stage.id) throw new ValidationFailed("Deals cannot move to the stage being archived");
  if (payload.moveDealsTo !== null) {
    const dest = await loadStage(tx, t, payload.moveDealsTo);
    if (!dest) throw new TenantDenied();
    if (dest.pipeline_id !== stage.pipeline_id)
      throw new ValidationFailed("The destination stage does not belong to the pipeline");
    if (dest.archived_at !== null) throw stageArchived("The destination stage is archived");
  }
  if (await liveCount(tx, t, stage.pipeline_id) <= 1)
    throw new Conflict("A pipeline keeps at least one stage", { reason: "last_stage" });
  const dealCount = await countRows(tx,
    "SELECT count(*)::text AS n FROM crm_deals WHERE tenant_id=$1 AND stage_id=$2", [t, stage.id]);
  if (dealCount > 0) {
    if (payload.moveDealsTo === null)
      throw new Conflict("The stage holds deals; choose where they go", { reason: "stage_has_deals", dealCount });
    await tx.query(
      `UPDATE crm_deals SET stage_id=$3, revision=revision+1, updated_at=$4
        WHERE tenant_id=$1 AND stage_id=$2 AND revision < 9007199254740991`, [t, stage.id, payload.moveDealsTo, at]);
  }
  await tx.query("UPDATE crm_stages SET archived_at=$3 WHERE tenant_id=$1 AND id=$2", [t, stage.id, at]);
}, (e) => {
  const hit = pgCode(e) === "23514" ? STAGE_CHECKS[pgConstraint(e) ?? ""] : undefined;
  return hit ? new Conflict(hit[0], { reason: hit[1] }) : undefined;
});

export const restoreStageHandler = stageHandler(restoreStageCommandSchema, async ({ tx, t, stage }) => {
  if (stage.archived_at === null) return;
  await requireRoom(tx, t, stage.pipeline_id);
  await requireFreeName(tx, t, stage.pipeline_id, stage.name, stage.id);
  await tx.query("UPDATE crm_stages SET archived_at=NULL, position=$3 WHERE tenant_id=$1 AND id=$2",
    [t, stage.id, await nextPos(tx, t, stage.pipeline_id)]);
});

export const stageHandlers: Readonly<Record<string, ActionHandler>> = Object.freeze({
  [CREATE_STAGE_ACTION]: createStageHandler, [RENAME_STAGE_ACTION]: renameStageHandler,
  [REORDER_STAGES_ACTION]: reorderStagesHandler, [ARCHIVE_STAGE_ACTION]: archiveStageHandler,
  [RESTORE_STAGE_ACTION]: restoreStageHandler,
});
export const createStage = dispatchWith<CreateStageCommand, StageOutput>(createStageCommandSchema, stageOutputSchema);
export const renameStage = dispatchWith<RenameStageCommand, StageOutput>(renameStageCommandSchema, stageOutputSchema);
export const reorderStages = dispatchWith<ReorderStagesCommand, StageOutput>(reorderStagesCommandSchema, stageOutputSchema);
export const archiveStage = dispatchWith<ArchiveStageCommand, StageOutput>(archiveStageCommandSchema, stageOutputSchema);
export const restoreStage = dispatchWith<RestoreStageCommand, StageOutput>(restoreStageCommandSchema, stageOutputSchema);
