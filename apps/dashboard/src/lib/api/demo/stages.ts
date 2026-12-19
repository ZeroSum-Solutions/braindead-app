/** Demo pipeline stage editor (crm.md C-25..C-32). */
import * as C from "@zs/contracts";
import type { z } from "zod";
import { demoError } from "../errors";
import type { WriteOptions } from "../types";
import * as S from "./shared";

interface StagesCtx extends Omit<S.DemoCtx, "actor"> {
  pipelines(): C.PipelineSummary[]; setPipelines(next: C.PipelineSummary[]): void; deals: Map<string, C.DealSummary>;
}

export function createDemoStages(ctx: StagesCtx) {
  const nextPosition = (p: C.PipelineSummary) =>
    Math.max(-1, ...p.stages.map((s) => s.position), ...p.archivedStages.map((s) => s.position)) + 1;
  const pipelineOf = (id: string) => {
    const p = ctx.pipelines().find((i) => i.id === id);
    if (!p) throw S.forbidden();
    return S.clone(p);
  };
  const locate = (stageId: string): { pipeline: C.PipelineSummary; stage: C.StageSummary; archived: boolean } => {
    for (const pipeline of ctx.pipelines()) {
      const live = pipeline.stages.find((i) => i.id === stageId);
      if (live) return { pipeline, stage: live, archived: false };
      const gone = pipeline.archivedStages.find((i) => i.id === stageId);
      if (gone) return { pipeline, stage: gone, archived: true };
    }
    throw S.forbidden();
  };
  const requireFreeName = (p: C.PipelineSummary, name: string, exceptId: string | null) => {
    if (p.stages.some((i) => i.id !== exceptId && i.name.toLowerCase() === name.toLowerCase())) throw S.conflict("name_in_use");
  };
  const requireRoom = (p: C.PipelineSummary, total = false) => {
    if ((total ? p.stages.length + p.archivedStages.length : p.stages.length) >= (total ? C.MAX_TOTAL_STAGES : C.MAX_LIVE_STAGES)) {
      throw S.conflict("stage_limit");
    }
  };
  const commit = (p: C.PipelineSummary) => { ctx.setPipelines(ctx.pipelines().map((i) => (i.id === p.id ? p : i))); return S.clone(p); };
  const badMove = (message: string) => demoError("ValidationFailed", { issues: [{ path: "moveDealsTo", message }] });
  const stageOp = <Sch extends z.ZodType, K extends string>(
    op: string, idKey: K, input: Record<K, string> & object, opts: WriteOptions,
    schema: Sch, fn: (id: string, req: z.output<Sch>) => C.PipelineSummary,
  ) => ctx.idempotent(op, input, opts, () => { const { [idKey]: id, ...body } = input; return fn(id, ctx.parse(schema, body)); });
  return {
    createStage: (input: { pipelineId: string; name: string; outcome?: C.StageOutcome }, opts: WriteOptions) =>
      stageOp("crm.stage.create", "pipelineId", input, opts, C.createStageRequestSchema, (pid, req) => {
        const p = pipelineOf(pid);
        requireFreeName(p, req.name, null); requireRoom(p); requireRoom(p, true);
        p.stages.push({ id: ctx.newId(), name: req.name, position: nextPosition(p), outcome: req.outcome });
        return commit(p);
      }),
    renameStage: (input: { stageId: string; name: string }, opts: WriteOptions) =>
      stageOp("crm.stage.rename", "stageId", input, opts, C.renameStageRequestSchema, (sid, req) => {
        const found = locate(sid);
        if (found.archived) throw S.conflict("stage_archived");
        const p = S.clone(found.pipeline), stage = p.stages.find((i) => i.id === sid)!;
        if (stage.name !== req.name) { requireFreeName(p, req.name, sid); stage.name = req.name; }
        return commit(p);
      }),
    reorderStages: (input: { pipelineId: string; stageIds: string[] }, opts: WriteOptions) =>
      stageOp("crm.stage.reorder", "pipelineId", input, opts, C.reorderStagesRequestSchema, (pid, req) => {
        const p = pipelineOf(pid), live = new Set(p.stages.map((i) => i.id));
        if (live.size !== req.stageIds.length || req.stageIds.some((id) => !live.has(id))) throw S.conflict("stage_set_changed");
        const byId = new Map(p.stages.map((i) => [i.id, i]));
        p.stages = req.stageIds.map((id, i) => ({ ...byId.get(id)!, position: i }));
        p.archivedStages = p.archivedStages.map((s, i) => ({ ...s, position: req.stageIds.length + i }));
        return commit(p);
      }),
    archiveStage: (input: { stageId: string; moveDealsTo: string | null }, opts: WriteOptions) =>
      stageOp("crm.stage.archive", "stageId", input, opts, C.archiveStageRequestSchema, (sid, req) => {
        const found = locate(sid), p = S.clone(found.pipeline);
        if (found.archived) return S.clone(p);
        const to = req.moveDealsTo;
        if (to === sid) throw badMove("Deals cannot move to the stage being archived");
        if (to !== null) {
          const target = locate(to);
          if (target.pipeline.id !== p.id) throw badMove("The destination stage does not belong to the pipeline");
          if (target.archived) throw S.conflict("stage_archived");
        }
        if (p.stages.length <= 1) throw S.conflict("last_stage");
        const held = [...ctx.deals.values()].filter((d) => d.stageId === sid);
        if (held.length > 0) {
          if (to === null) throw S.conflict("stage_has_deals", { dealCount: held.length });
          const at = ctx.now().toISOString(), won = p.stages.find((i) => i.id === to)?.outcome === "won";
          for (const d of held) {
            ctx.deals.set(d.id, { ...d, stageId: to, revision: d.revision + 1, updatedAt: at, wonAt: won ? (d.wonAt ?? at) : null });
          }
        }
        const stage = p.stages.find((i) => i.id === sid)!;
        p.stages = p.stages.filter((i) => i.id !== sid);
        p.archivedStages = [...p.archivedStages, stage].sort((a, b) => a.position - b.position);
        return commit(p);
      }),
    restoreStage: (input: { stageId: string }, opts: WriteOptions) => ctx.idempotent("crm.stage.restore", input, opts, () => {
      const found = locate(input.stageId), p = S.clone(found.pipeline);
      if (!found.archived) return S.clone(p);
      requireRoom(p); requireFreeName(p, found.stage.name, null);
      p.archivedStages = p.archivedStages.filter((i) => i.id !== input.stageId);
      p.stages.push({ ...found.stage, position: nextPosition(p) });
      return commit(p);
    }),
  };
}
