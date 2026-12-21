// Price-list intake demo & UI (document-intake.md DL-12..DL-14).
import { createElement as h } from "react";
import { describe, expect, it, vi } from "vitest";
import { intakeJobDetailSchema, intakeJobListSchema } from "@zs/contracts";
import {
  createDemoDocumentIntake, DEMO_APPLIED_JOB_ID, DEMO_FAILED_JOB_ID, DEMO_REVIEW_JOB_ID,
} from "../src/lib/api/demo/document-intake";
import { countsLine, IntakeCard, ReviewBody } from "../src/components/agents/intake-review";
import { isApiError } from "../src/lib/api";
import { expectHas, mkKeys, stripComments, ZERO_ID } from "./fixture-kit";
import { keys, renderScreen } from "./helpers/render";

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: () => undefined, replace: () => undefined }),
  usePathname: () => "/agents",
}));
const fresh = () => createDemoDocumentIntake({ clock: { now: () => new Date("2026-10-23T15:00:00.000Z") } });
const key = mkKeys("intake-ui");

describe("demo document intake & price lists UI", () => {
  it("lists newest-first, validates provenance/404, approves into applied, rejects stale/invalid", async () => {
    const api = fresh(), list = await api.listIntakeJobs();
    expect([intakeJobListSchema.safeParse({ items: list }).success, list.map((j) => j.id), list[0]!.counts]).toEqual([
      true, [DEMO_REVIEW_JOB_ID, DEMO_APPLIED_JOB_ID, DEMO_FAILED_JOB_ID], { insert: 1, update: 1, unchanged: 1, invalid: 1 }]);
    const detail = await api.getIntakeJob(DEMO_REVIEW_JOB_ID);
    expect([intakeJobDetailSchema.safeParse(detail).success, detail.rows.every((r) => r.pageNo >= 1 && r.sourceSnippet.length > 0)])
      .toEqual([true, true]);
    await expect(api.getIntakeJob(ZERO_ID)).rejects.toSatisfy((e) => isApiError(e, "not_found"));
    const insert = detail.rows.find((r) => r.diffOp === "insert")!, invalid = detail.rows.find((r) => r.diffOp === "invalid")!;
    await expect(api.proposeIntakeApply(DEMO_REVIEW_JOB_ID, { includedRowIds: [insert.id], diffDigest: "0".repeat(64) }, key()))
      .rejects.toSatisfy((e) => isApiError(e, "conflict") && e.reason === "intake_changed");
    await expect(api.proposeIntakeApply(DEMO_REVIEW_JOB_ID, { includedRowIds: [invalid.id], diffDigest: detail.diffDigest! }, key()))
      .rejects.toSatisfy((e) => isApiError(e, "validation"));
    const ids = detail.rows.filter((r) => r.included).map((r) => r.id);
    const { approvalId } = await api.proposeIntakeApply(DEMO_REVIEW_JOB_ID, { includedRowIds: ids, diffDigest: detail.diffDigest! }, key());
    expect((await api.getIntakeJob(DEMO_REVIEW_JOB_ID)).status).toBe("review");
    await api.approveIntakeApply(approvalId, key());
    expect((await api.getIntakeJob(DEMO_REVIEW_JOB_ID)).status).toBe("applied");
    await expect(api.discardIntakeJob(DEMO_REVIEW_JOB_ID, key()))
      .rejects.toSatisfy((e) => isApiError(e, "conflict") && e.reason === "intake_not_in_review");
  });

  it("renders IntakeCard (owner-only), countsLine, and ReviewBody provenance/bbox/currency units (DL-12)", async () => {
    const api = fresh(), items = await api.listIntakeJobs();
    expectHas(stripComments(renderScreen(h(IntakeCard), { fill: (c) => { c.setQueryData(keys.intakeJobs, items); } })), [
      "Ready to review", "Added to the catalog", "The file has more than 50 pages",
      "1 new, 1 changed, 1 the same, 1 skipped", `data-job="${DEMO_FAILED_JOB_ID}"`, "Review rows"]);
    expect(renderScreen(h(IntakeCard), { staff: true, fill: (c) => { c.setQueryData(keys.intakeJobs, items); } }))
      .not.toContain("Price lists");
    expect([countsLine({ counts: { insert: 0, update: 0, unchanged: 0, invalid: 0 } }),
      countsLine({ counts: { insert: 2, update: 0, unchanged: 0, invalid: 1 } })]).toEqual(["No rows", "2 new, 1 skipped"]);
    const detail = await api.getIntakeJob(DEMO_REVIEW_JOB_ID), base = stripComments(renderScreen(h(ReviewBody, { detail })));
    expectHas(base, ["Page 1", "HR-2002 | Wool scarf | Hand finished | $42.00 | Grey", "Price: now $38.50, list says $42.00",
      "No item number", "Ask to add 2 rows", "Discard this list"]);
    expect([base.match(/type="checkbox"[^>]*checked/g)?.length, base.match(/type="checkbox"/g)?.length]).toEqual([2, 2]);
    const update = detail.rows.find((r) => r.diffOp === "update")!, insert = detail.rows.find((r) => r.diffOp === "insert")!;
    const yen = { ...update.current!, currency: "JPY", priceMinor: 1500, description: "Old note", attributes: { Color: "Grey" } };
    const rows = detail.rows.map((r) => r.id === update.id ? { ...r, current: yen,
      proposed: { ...yen, priceMinor: 1800, description: "New note", attributes: { Color: "Sand", Fit: "Slim" } },
      changedFields: ["priceMinor", "description", "attributes"], bbox: [0.1, 0.25, 0.9, 0.3] as [number, number, number, number] }
      : r.id === insert.id ? { ...r, proposed: { ...r.proposed!, description: "Relaxed fit", currency: "KWD",
        priceMinor: 12500, attributes: { Color: "Sand" } } } : r);
    const html = stripComments(renderScreen(h(ReviewBody, { detail: { ...detail, rows } }))).replaceAll("\u00a0", " ");
    expectHas(html, ["Price: now ¥1,500, list says ¥1,800", "Description: now Old note, list says New note",
      "Details: now Color: Grey, list says Color: Sand, Fit: Slim", "Description: Relaxed fit",
      "Price: KWD 12.500", "Details: Color: Sand", "Page 1, box 0.1, 0.25 to 0.9, 0.3"]);
    expect(html).not.toContain("¥15.00");
  });
});
