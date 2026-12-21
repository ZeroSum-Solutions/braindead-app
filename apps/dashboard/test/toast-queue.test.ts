// Toast queue rules (README "Toasts").
import { describe, expect, it } from "vitest";
import {
  MAX_TOASTS, TOAST_MS, addToast, afterRouteChange, afterScreenChange, afterSheetClosed,
  afterSheetOpened, clearTopic, pageKey, shownToasts, type ToastItem, } from "../src/components/ui/toast";

let nextId = 0;
const item = (message: string, change: Partial<ToastItem> = {}): ToastItem =>
  ({ id: ++nextId, tone: "success", message, sheet: null, ...change });
const msgs = (items: readonly ToastItem[]) => items.map((e) => e.message);
const push = (list: ToastItem[], ...entries: ToastItem[]) => entries.reduce((acc, e) => addToast(acc, e), list);

describe("toast queue", () => { it("keeps reading time, collapses duplicates, caps visible, preserves/restores errors", () => {
    expect(TOAST_MS).toBe(10_000);
    const again = item("Version 1 is live again.");
    const list = push([], item("Version 1 is live again."), again);
    expect([list.length, list[0]!.id, addToast(list, item("Version 1 is live again.", { tone: "info" })).length]).toEqual([1, again.id, 2]);
    const err = item("Could not copy. Select the link and copy it by hand.", { tone: "danger" });
    const capped = push([err], item("Moved to Deposit."), item("Moved to Design."), item("Moved to Delivered."));
    expect([capped.length, msgs(capped), shownToasts(capped, null).toasts])
      .toEqual([MAX_TOASTS, [err.message, "Moved to Delivered."], capped]);
    const two = push([], item("E1", { tone: "danger" }), item("E2", { tone: "danger" }), item("Copied."));
    expect([msgs(two), msgs(shownToasts(two, null).toasts), shownToasts(two, null).waiting])
      .toEqual([["E1", "E2", "Copied."], ["E2", "Copied."], 1]);
    const errors = [1, 2, 3].map((n) => item(`Error ${n}.`, { tone: "danger" }));
    const stacked = push([], ...errors);
    expect([stacked, shownToasts(stacked, null)]).toEqual([errors, { toasts: [errors[1], errors[2]], waiting: 1 }]);
    expect(shownToasts(stacked.filter((e) => e !== errors[2]), null)).toEqual({ toasts: [errors[0], errors[1]], waiting: 0 });
  });

  it("handles topics, route changes, pageKey, sheets, and phone screens", () => {
    const tList = push([], item("Live now.", { topic: "site" }), item("Moved."), item("V1 live.", { topic: "site" }));
    expect([msgs(tList), msgs(clearTopic(tList, "site"))]).toEqual([["Moved.", "V1 live."], ["Moved."]]);
    const moved = item("Moved to Deposit.");
    const design = item("Moved to Design.");
    const err = item("Copy failed.", { tone: "danger" });
    const arrived = afterRouteChange([moved, err, item("Added Teo Marsh.", { keepOnNavigate: true })]);
    expect([afterRouteChange([moved]), msgs(arrived), afterRouteChange(arrived)]).toEqual([[], ["Added Teo Marsh."], []]);
    expect(pageKey("/customers", "view=pipeline")).not.toBe(pageKey("/customers", ""));
    expect(pageKey("/customers/ines", "existing=1")).not.toBe(pageKey("/customers/ines", ""));
    expect(pageKey("/customers", "view=pipeline")).toBe(pageKey("/customers", "view=pipeline"));
    const inSheet = item("Published.", { sheet: "editor" });
    expect([ msgs(afterSheetOpened([moved, err])),
      afterSheetClosed([err, inSheet], "editor", null).map((e) => e.sheet), afterSheetClosed([inSheet], "editor", "history")[0]!.sheet,
    ]).toEqual([[err.message], [null, null], "history"]);
    const mixed = push( [], err, item("Taken.", { sheet: "booking", tone: "info" }),
      item("Booked 11.", { sheet: "booking" }), item("Booked 2.", { sheet: "booking" }), );
    expect([mixed.filter((e) => e.sheet === null), msgs(mixed.filter((e) => e.sheet === "booking"))]).toEqual([[err], ["Booked 2."]]);
    expect([msgs(addToast(addToast([], moved, true), design, true)), msgs(push([], moved, design))])
      .toEqual([["Moved to Design."], ["Moved to Deposit.", "Moved to Design."]]);
    expect(msgs(push([], item("Saved A.", { sheet: "editor" }), item("Saved B.", { sheet: "editor" })))).toEqual(["Saved B."]);
    const phone = addToast(addToast([], err, true), design, true);
    expect([phone, shownToasts(phone, null, true)]).toEqual([[err, design], { toasts: [design], waiting: 1 }]);
    expect(afterScreenChange([moved, err, design], true)).toEqual([err, design]);
    expect(msgs(afterSheetClosed([moved, { ...design, sheet: "editor" }], "editor", null, true))).toEqual(["Moved to Design."]);
  });
});
