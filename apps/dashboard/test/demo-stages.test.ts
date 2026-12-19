// Demo stage editor rules (crm.md C-25..C-32).
import { describe, expect, it } from "vitest";
import { MAX_LIVE_STAGES } from "@zs/contracts";
import { DEMO_PIPELINE } from "../src/lib/api/demo/seed";
import { expectFail, expectFails, makeDemo, mkKeys } from "./fixture-kit";

const [adapter, key, PIPELINE] = [() => makeDemo(new Date("2026-10-18T13:00:00.000Z")), mkKeys("stage"), DEMO_PIPELINE.id];
const names = (stages: { name: string }[]) => stages.map((s) => s.name);

describe("demo adapter: stage editor", () => {
  it("adds, replays, checks uniqueness, renames, hits limit, reorders, archives, restores, and keeps last", async () => {
    const api = adapter(), opts = key(), input = { pipelineId: PIPELINE, name: "  Quote sent ", outcome: "open" } as const;
    const made = await api.createStage(input, opts);
    expect([names(made.stages), await api.createStage(input, opts), (await api.listPipelines())[0]!.stages.length])
      .toEqual([[...names(DEMO_PIPELINE.stages), "Quote sent"], made, DEMO_PIPELINE.stages.length + 1]);
    await expectFail(api.createStage({ pipelineId: PIPELINE, name: "QUOTE SENT" }, key()), { kind: "conflict", reason: "name_in_use" });
    expect((await api.renameStage({ stageId: DEMO_PIPELINE.stages[0]!.id, name: "Enquiry" }, key())).stages[0]!.name).toBe("Enquiry");
    await expectFail(api.renameStage({ stageId: DEMO_PIPELINE.stages[1]!.id, name: "enquiry" }, key()), { reason: "name_in_use" });

    const capped = adapter();
    for (let n = DEMO_PIPELINE.stages.length; n < MAX_LIVE_STAGES; n++) {
      await capped.createStage({ pipelineId: PIPELINE, name: `Extra ${n}` }, key());
    }
    await expectFail(capped.createStage({ pipelineId: PIPELINE, name: "One too many" }, key()),
      { kind: "conflict", reason: "stage_limit" });

    const ord = adapter(), ids = DEMO_PIPELINE.stages.map((s) => s.id);
    const done = await ord.reorderStages({ pipelineId: PIPELINE, stageIds: [ids[1]!, ids[0]!, ...ids.slice(2)] }, key());
    expect([names(done.stages).slice(0, 2), done.stages.map((s) => s.position)]).toEqual([["Consultation", "Inquiry"], [0, 1, 2, 3, 4]]);
    await expectFail(ord.reorderStages({ pipelineId: PIPELINE, stageIds: ids.slice(1) }, key()), { reason: "stage_set_changed" });

    const scratch = (await ord.createStage({ pipelineId: PIPELINE, name: "Scratch" }, key())).stages.at(-1)!;
    const archived = await ord.archiveStage({ stageId: scratch.id, moveDealsTo: null }, key());
    expect([names(archived.archivedStages), names(archived.stages).includes("Scratch")]).toEqual([["Scratch"], false]);
    const [inquiry, target] = DEMO_PIPELINE.stages;
    const before = (await ord.listDeals({ pipelineId: PIPELINE })).items.filter((d) => d.stageId === inquiry!.id);
    expect(before.length).toBeGreaterThan(0);
    await expectFail(ord.archiveStage({ stageId: inquiry!.id, moveDealsTo: null }, key()), { reason: "stage_has_deals" });
    await ord.archiveStage({ stageId: inquiry!.id, moveDealsTo: target!.id }, key());
    const after = await ord.listDeals({ pipelineId: PIPELINE });
    for (const d of before) expect(after.items.find((i) => i.id === d.id)).toMatchObject({ stageId: target!.id, revision: d.revision + 1 });
    const restored = await ord.restoreStage({ stageId: scratch.id }, key());
    expect([restored.stages.at(-1)!.name, names(restored.archivedStages)]).toEqual(["Scratch", ["Inquiry"]]);

    const last = adapter(), [first, ...rest] = DEMO_PIPELINE.stages;
    for (const s of rest) await last.archiveStage({ stageId: s.id, moveDealsTo: first!.id }, key());
    const contactId = (await last.listDeals({ pipelineId: PIPELINE })).items[0]!.contactId;
    await expectFails([
      [last.archiveStage({ stageId: first!.id, moveDealsTo: null }, key()), { reason: "last_stage" }],
      [last.createDeal({ contactId, pipelineId: PIPELINE, stageId: rest[0]!.id, title: "Late" }, key()), { reason: "stage_archived" }],
    ]);
  });
});
