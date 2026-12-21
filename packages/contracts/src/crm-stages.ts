import { z } from "zod";
import { actionOutSchema, idCmdSchema, idSchema, int, obj, trimmedPgText, unique } from "./primitives.js";
import { stageOutcomeSchema } from "./home.js";

/** crm.md C-27, C-32. */
export const MAX_LIVE_STAGES = 30;
export const MAX_TOTAL_STAGES = 200;
export const stageNameSchema = trimmedPgText(1, 100, "Invalid Postgres text")
  .refine((name) => !/[\r\n\u2028\u2029]/.test(name), "A stage name is one line");
export const stageSummarySchema = obj({ id: idSchema, name: z.string(), position: int, outcome: stageOutcomeSchema });
export const pipelineSummarySchema = obj({
  id: idSchema, name: z.string(), stages: z.array(stageSummarySchema), archivedStages: z.array(stageSummarySchema).default([]),
});
export type PipelineSummary = z.infer<typeof pipelineSummarySchema>;
export const stageOutputSchema = actionOutSchema(pipelineSummarySchema);

const stageCmd = <A extends string, P extends z.ZodObject<{ stageId: z.ZodType }>>(a: A, p: P) => idCmdSchema(a, "stage", p, "stageId");
export const createStageInputSchema = obj({ stageId: idSchema, pipelineId: idSchema, name: stageNameSchema, outcome: stageOutcomeSchema });
export const renameStageInputSchema = obj({ stageId: idSchema, name: stageNameSchema });
export const reorderStagesInputSchema = obj({
  pipelineId: idSchema, stageIds: z.array(idSchema).max(MAX_LIVE_STAGES).refine(unique, "Each stage appears once"),
});
export const archiveStageInputSchema = obj({ stageId: idSchema, moveDealsTo: idSchema.nullable() });
export const restoreStageInputSchema = obj({ stageId: idSchema });
export const createStageCommandSchema = stageCmd("crm.stage.create", createStageInputSchema);
export const renameStageCommandSchema = stageCmd("crm.stage.rename", renameStageInputSchema);
export const reorderStagesCommandSchema = idCmdSchema("crm.stage.reorder", "pipeline", reorderStagesInputSchema, "pipelineId");
export const archiveStageCommandSchema = stageCmd("crm.stage.archive", archiveStageInputSchema);
export const restoreStageCommandSchema = stageCmd("crm.stage.restore", restoreStageInputSchema);
export const createStageRequestSchema = obj({ name: stageNameSchema, outcome: stageOutcomeSchema.default("open") });
export const renameStageRequestSchema = obj({ name: stageNameSchema });
export const reorderStagesRequestSchema = obj({ stageIds: reorderStagesInputSchema.shape.stageIds });
export const archiveStageRequestSchema = obj({ moveDealsTo: idSchema.nullable().default(null) });
export type ArchiveStageCommand = z.infer<typeof archiveStageCommandSchema>;
export type CreateStageCommand = z.infer<typeof createStageCommandSchema>;
export type RenameStageCommand = z.infer<typeof renameStageCommandSchema>;
export type ReorderStagesCommand = z.infer<typeof reorderStagesCommandSchema>;
export type RestoreStageCommand = z.infer<typeof restoreStageCommandSchema>; export type StageOutput = z.infer<typeof stageOutputSchema>;
export type StageSummary = z.infer<typeof stageSummarySchema>;
