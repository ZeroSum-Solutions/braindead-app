import {
  Conflict, createDealCommandSchema, createDealOutputSchema, createOrFindContactCommandSchema,
  createOrFindContactOutputSchema, currencyCodeSchema, moveDealStageCommandSchema,
  moveDealStageOutputSchema, TenantDenied, ValidationFailed,
  type CreateDeal, type CreateOrFindContact, type MoveDealStage,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import type { ActionHandler } from "../actions/dispatch.js";
import { createOrFindContactHandler } from "./contact.js";
import {
  actionHandler, clockInstant, createTarget, dealColumns, dealRecord, dispatchWith, one,
  ownedTarget, pgCode, pgConstraint, rowOwned, stageArchived, updateDealCas, type DealRow,
} from "./rows.js";

const archivedStageError = (e: unknown) =>
  pgCode(e) === "23514" && pgConstraint(e) === "crm_deals_stage_live" ? stageArchived() : undefined;

async function requireStage(tx: Transaction, t: string, pipelineId: string, stageId: string, parentOk: boolean, msg: string) {
  const pipelineOk = await rowOwned(tx, "SELECT 1 FROM crm_pipelines WHERE tenant_id=$1 AND id=$2", [t, pipelineId]);
  const stage = await one<{ pipeline_id: string; archived_at: Date | null }>(tx,
    "SELECT pipeline_id, archived_at FROM crm_stages WHERE tenant_id=$1 AND id=$2", [t, stageId]);
  if (!parentOk || !pipelineOk || !stage) throw new TenantDenied();
  if (stage.pipeline_id !== pipelineId) throw new ValidationFailed(msg);
  if (stage.archived_at !== null) throw stageArchived();
}

// C-18: existing owned deal is a domain conflict, never a valid create target.
const createDealHandler = actionHandler(createTarget("crm_deals", "deal", "deal"), createDealCommandSchema,
  async ({ tx, binding, now, payload: input }) => {
    const at = clockInstant(now), t = binding.tenantId;
    // C-13: parent ownership (TenantDenied) before stage membership (ValidationFailed).
    const contactOk = await rowOwned(tx,
      "SELECT 1 FROM crm_contacts WHERE tenant_id=$1 AND id=$2 FOR KEY SHARE", [t, input.contactId]);
    await requireStage(tx, t, input.pipelineId, input.stageId, contactOk, "The stage does not belong to the pipeline");
    const row = (await one<DealRow>(tx,
      `INSERT INTO crm_deals (tenant_id,id,contact_id,pipeline_id,stage_id,title,revision,created_at,updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,1,$7,$7) RETURNING ${dealColumns}`,
      [t, input.dealId, input.contactId, input.pipelineId, input.stageId, input.title, at]))!;
    return { result: dealRecord(row) };
  }, {
    mapError: (e) => pgCode(e) === "23505" && pgConstraint(e) === "crm_deals_pkey"
      ? new Conflict("The deal ID is already in use", { reason: "id_in_use", postgresCode: "23505", constraint: "crm_deals_pkey" })
      : archivedStageError(e),
  });

const moveDealStageHandler = actionHandler(ownedTarget("crm_deals", "deal"), moveDealStageCommandSchema,
  async ({ tx, binding, now, payload: input }) => {
    const at = clockInstant(now), t = binding.tenantId;
    // C-14: ownership, pipeline/stage membership, then revision CAS.
    const deal = await one<{ pipeline_id: string; currency: string | null }>(tx,
      "SELECT pipeline_id, currency FROM crm_deals WHERE tenant_id=$1 AND id=$2", [t, input.dealId]);
    await requireStage(tx, t, input.pipelineId, input.stageId, !!deal, "The stage does not belong to the deal's pipeline");
    if (input.pipelineId !== deal!.pipeline_id) throw new ValidationFailed("Deals cannot move between pipelines");
    // H-1 rev 4: legacy rows with non-ISO 4217 currency must fix value before moving.
    if (deal!.currency !== null && !currencyCodeSchema.safeParse(deal!.currency).success)
      throw new Conflict("The deal's currency is not an ISO 4217 code; set its value first",
        { reason: "invalid_currency", currency: deal!.currency });
    const row = await updateDealCas<DealRow>(tx, t, input.dealId, "stage_id=$4, updated_at=$6",
      " AND pipeline_id=$3 AND revision=$5", dealColumns, [input.pipelineId, input.stageId, input.expectedRevision, at]);
    return { result: dealRecord(row) };
  }, { mapError: archivedStageError });

/** C-23: kept to the three frozen F2 CRM actions. */
export const crmHandlers: Readonly<Record<string, ActionHandler>> = Object.freeze({
  "crm.contact.create-or-find": createOrFindContactHandler,
  "crm.deal.create": createDealHandler,
  "crm.deal.move-stage": moveDealStageHandler,
});
export const createOrFindContact: CreateOrFindContact =
  dispatchWith(createOrFindContactCommandSchema, createOrFindContactOutputSchema);
export const createDeal: CreateDeal = dispatchWith(createDealCommandSchema, createDealOutputSchema);
export const moveDealStage: MoveDealStage = dispatchWith(moveDealStageCommandSchema, moveDealStageOutputSchema);

export {
  ARCHIVE_STAGE_ACTION, CREATE_STAGE_ACTION, RENAME_STAGE_ACTION, REORDER_STAGES_ACTION, RESTORE_STAGE_ACTION,
  archiveStage, createStage, renameStage, reorderStages, restoreStage, stageHandlers,
} from "./stages.js";
