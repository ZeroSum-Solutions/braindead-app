// Backlog B05: owner's Activity screen, receipt links, labels, and staff lock.
import { createElement as h } from "react";
import { describe, expect, it, vi } from "vitest";
import { actionLogEntrySchema } from "@zs/contracts";
import { ActivityView, ACTIVITY_OWNER_ONLY, ReceiptView, receiptHref } from "../src/components/account/activity-view";
import { createDemoActions, DEMO_APPROVED_ACTION_ID } from "../src/lib/api/demo/actions";
import { actionLabel, actorLabel, approvalBadge, recordHref } from "../src/lib/action-log";
import { isApiError } from "../src/lib/api";
import { has, lacks, renderClean } from "./dashboard-kit";
import { keys } from "./helpers/render";

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(), useRouter: () => ({ push() {}, replace() {} }), usePathname: () => "/account/activity",
}));
const api = createDemoActions({ clock: { now: () => new Date("2026-11-20T15:00:00.000Z") } }), id = DEMO_APPROVED_ACTION_ID;

describe("activity log and screen (B05)", () => {
  it("pages newest first, validates cursors/IDs, formats labels, and renders list/receipts/staff lock", async () => {
    const first = await api.listActions({ limit: 3 });
    expect(first.items).toHaveLength(3);
    for (const item of first.items) expect(actionLogEntrySchema.parse(item)).toEqual(item);
    const rest = await api.listActions({ cursor: first.nextCursor!, limit: 10 }), all = [...first.items, ...rest.items];
    expect([rest.nextCursor, new Set(all.map((i) => i.id)).size]).toEqual([null, all.length]);
    expect(all.map((i) => i.createdAt)).toEqual([...all.map((i) => i.createdAt)].sort().reverse());
    const zero = "00000000-0000-4000-8000-000000000000";
    await expect(api.getAction(zero)).rejects.toSatisfy((e) => isApiError(e, "not_found"));
    for (const cursor of ["", zero]) await expect(api.listActions({ cursor })).rejects.toSatisfy((e) => isApiError(e, "validation"));

    expect([
      actorLabel({ kind: "agent", agent: "inquiry_followup" }), actorLabel({ kind: "system", name: "public_intake" }),
      actorLabel({ kind: "person", memberId: null, role: null }), actorLabel({ kind: "person", memberId: id, role: "staff" }),
      actionLabel("inbox.reply.send"), approvalBadge({ id, status: "approved" }), approvalBadge({ id, status: "expired" }).label,
      approvalBadge({ id, status: "revoked" }).label, recordHref({ type: "contact", id }), recordHref({ type: "booking", id }),
    ]).toEqual([
      "Follow-up agent", "Your booking page", "A former member", "Staff", "Inbox reply send",
      { label: "Approved", tone: "success" }, "Approval expired", "Approval revoked", `/customers/${id}`, null,
    ]);

    const page = await api.listActions();
    const list = renderClean(h(ActivityView), { fill: (c) => c.setQueryData(keys.actions, { pages: [page], pageParams: [null] }) });
    has(list, "Activity", "Follow-up agent", `href="${receiptHref(id)}"`);
    const cards = [...list.matchAll(/<a [^>]*data-approval-card=""[^>]*>/g)].map((m) => m[0]);
    expect(cards.length).toBe(page.items.filter((i) => i.approval).length);
    for (const card of cards) expect(card).toMatch(/href="\/account\/activity\/[0-9a-f-]{36}"/);
    const entry = await api.getAction(id);
    has(renderClean(h(ReceiptView, { id: entry.id }), { fill: (c) => c.setQueryData(keys.action(entry.id), entry) }),
      `data-receipt="${entry.id}"`, entry.target.id, entry.approval!.id, "Approved");
    const ce = (await api.listActions({ limit: 20 })).items.find((i) => i.target.type === "contact")!;
    const ch = renderClean(h(ReceiptView, { id: ce.id }), { fill: (c) => c.setQueryData(keys.action(ce.id), ce) });
    has(ch, `>${ce.id}<`, `href="/customers/${ce.target.id}"`); expect(ch).toMatch(/<time dateTime="/i);
    const staff = renderClean(h(ActivityView), { staff: true });
    has(staff, ACTIVITY_OWNER_ONLY); lacks(staff, "data-action=");
  });
});
