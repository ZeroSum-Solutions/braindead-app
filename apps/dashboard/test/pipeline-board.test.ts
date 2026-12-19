// Audit W4, W7, U2-9, V-14..V-17, V-21: pipeline board renders every API state cleanly.
import { createElement as h } from "react";
import { describe, expect, it } from "vitest";
import { PipelineBoard, staleDealMessage } from "../src/components/customers/pipeline-board";
import type { ContactRecord, DealRecord, PipelineSummary } from "../src/lib/api";
import { DEMO_TENANT_ID } from "../src/lib/api/demo/seed";
import { keys, renderScreen } from "./helpers/render";

const uuid = (n: number) => `2a4c6e80-1b3d-4f5a-9c7e-${String(n).padStart(12, "0")}`;
const sales: PipelineSummary = { id: uuid(1), name: "Sales", stages: [ { id: uuid(11), name: "Inquiry", position: 0, outcome: "open" },
    { id: uuid(12), name: "Won", position: 1, outcome: "won" }, ], archivedStages: [], };
const repairs: PipelineSummary = { id: uuid(2), name: "Repairs",
  stages: [{ id: uuid(21), name: "Received", position: 0, outcome: "open" }], archivedStages: [], };
const customer: ContactRecord = {
  id: uuid(31), tenantId: DEMO_TENANT_ID, displayName: "Maren Ashby", email: null, phone: "+16465550100",
  consent: { email: null, sms: null }, createdAt: "2026-10-01T12:00:00.000Z", updatedAt: "2026-10-01T12:00:00.000Z", };
const deal: DealRecord = { id: uuid(41), tenantId: DEMO_TENANT_ID, contactId: customer.id, pipelineId: sales.id, stageId: uuid(12),
  title: "Signet ring", revision: 3, createdAt: "2026-10-01T12:00:00.000Z", updatedAt: "2026-10-02T12:00:00.000Z", };
const render = (pipelines: PipelineSummary[], deals?: { items: DealRecord[]; incomplete: boolean; loaded: number }, contact = false) =>
  renderScreen(h(PipelineBoard), { fill: (c) => { c.setQueryData(keys.pipelines, pipelines);
      if (deals) c.setQueryData(keys.deals({ pipelineId: pipelines[0]!.id }), deals);
      if (contact) c.setQueryData(keys.contactNames([customer.id]), [customer]);
    }, }).replaceAll("<!-- -->", "");

describe("pipeline board", () => {
  it("renders empty, stageless, single, multi-pipeline, incomplete, wide, and V-14..V-21 states", () => {
    const none = render([]);
    expect([none.includes("No pipeline yet"), none.includes("Loading pipeline")]).toEqual([true, false]);
    const stageless = render([{ id: uuid(3), name: "Sales", stages: [], archivedStages: [] }]);
    expect([stageless.includes("Sales has no stages yet"), stageless.includes("pipeline-choice")]).toEqual([true, false]);
    const multi = render([sales, repairs], { items: [deal], incomplete: false, loaded: 1 }, true);
    expect(multi).toMatch(/<label[^>]*for="pipeline-choice"[^>]*>Pipeline<\/label>/);
    expect(multi).toMatch(/<option value="2a4c6e80-1b3d-4f5a-9c7e-000000000001" selected="">Sales<\/option>/);
    for (const s of [">Repairs</option>", 'data-stage="Inquiry"', 'data-stage="Won"', "Signet ring", "Maren Ashby"]) {
      expect(multi).toContain(s);
    }
    expect(multi).not.toContain('data-stage="Received"');
    const solo = render([repairs], { items: [], incomplete: false, loaded: 0 });
    expect([solo.includes("pipeline-choice"), solo.includes('data-stage="Received"'), solo.includes("No deals here.")])
      .toEqual([false, true, true]);
    const inc = render([sales], { items: [deal], incomplete: true, loaded: 2000 }, true);
    expect([inc.includes("No deals here."), inc.includes("List incomplete — showing first 2,000.")]).toEqual([true, true]);
    const six: PipelineSummary = { id: uuid(4), name: "Sales", archivedStages: [],
      stages: Array.from({ length: 6 }, (_, i) => ({ id: uuid(70 + i), name: `Step ${i + 1}`, position: i, outcome: "open" as const })),
    };
    const wide = render([six], { items: [], incomplete: false, loaded: 0 });
    expect([wide.includes("lg:grid-cols-5"), wide.includes("--stages:6")]).toEqual([false, true]);
    const won = { ...deal, updatedAt: new Date().toISOString(), wonAt: "2026-10-02T12:00:00.000Z" };
    const board = render([sales], { items: [won], incomplete: false, loaded: 1 }, true);
    expect(board).toMatch(/<label for="stage-[^"]+"[^>]*>Stage<span class="sr-only"> of Signet ring<\/span><\/label>/);
    expect(board).toMatch(/role="group" aria-label="Stage" class="[^"]*flex-wrap/);
    expect(board).toMatch(/<span class="(?![^"]*text-(success|accent))[^"]*" data-testid="deal-won">/);
    expect(board).toContain("Updated just now");
    expect(staleDealMessage("Signet ring")).toBe("Someone changed Signet ring. Reloaded.");
  });
});
