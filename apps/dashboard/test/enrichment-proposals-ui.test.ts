// Enrichment proposal review UI and decision logic (enrichment.md E-14).
import { createElement as h } from "react";
import { describe, expect, it, vi } from "vitest";
import type { EnrichmentProposal } from "@zs/contracts";
import { EnrichmentProposals, FIELD_LABEL, decideProposals, decisionToast } from "../src/components/customers/enrichment-proposals";
import { ApiError } from "../src/lib/api";
import { createIntentKeys } from "../src/lib/intent-key";
import { expectHas, expectLacks, plainText, stripComments, uid } from "./fixture-kit";
import { keys, renderScreen } from "./helpers/render";

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: () => undefined, replace: () => undefined }),
  usePathname: () => "/customers/enrichment",
}));
vi.hoisted(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(2026, 9, 21, 12, 0)); });

const id = (n: number) => uid(n, "3b5d7f91-2c4e-4a6b-8d0f");
const [COLM, CELESTE, fetchedAt] = [id(1), id(2), new Date(Date.now() - 2 * 3_600_000).toISOString()];
const proposal = (n: number, patch: Partial<EnrichmentProposal> = {}): EnrichmentProposal => ({
  approvalId: id(100 + n), status: "pending", contactId: COLM, contactName: "Colm Brennan", resultId: id(200 + n),
  field: "name", currentValue: null, proposedValue: "Brennan Studio", provider: "treg", callId: `call_${n}`, fetchedAt,
  requestedAt: fetchedAt, expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(), ...patch,
});
const PROPOSALS = [proposal(1), proposal(2, { field: "linkedin_url", proposedValue: "https://www.linkedin.com/company/brennan-studio" }),
  proposal(3, { contactId: CELESTE, contactName: "Celeste Vandermeer", field: "industry",
    currentValue: "Art dealer", proposedValue: "Fine art advisory" }),
  proposal(4, { contactId: CELESTE, contactName: "Celeste Vandermeer", field: "founded", proposedValue: "2009", provider: "acme-data" })];
const render = (items: EnrichmentProposal[], staff = false) =>
  stripComments(renderScreen(h(EnrichmentProposals), { staff, fill: (c) => c.setQueryData(keys.enrichmentProposals, items) }));

describe("company details to review", () => {
  it("groups by customer, escapes markup/links, gates staff actions, and handles empty/unnamed/approved", () => {
    const html = render(PROPOSALS), text = plainText(html);
    expect(html).toMatch(/<h1[^>]*>Company details to review<\/h1>/);
    expectHas(html, [`href="/customers/${COLM}"`, `href="/customers/${CELESTE}"`,
      'aria-label="Approve Company for Colm Brennan"', 'aria-label="Reject Industry for Celeste Vandermeer"',
      'aria-label="Select Founded for Celeste Vandermeer"', "Select all"]);
    expect([text.indexOf("Colm Brennan") < text.indexOf("Brennan Studio"),
      text.indexOf("Brennan Studio") < text.indexOf("Celeste Vandermeer")]).toEqual([true, true]);
    expect(text).toMatch(/Company Empty .*Brennan Studio/);
    expect(text).toMatch(/Industry Art dealer .*Fine art advisory/);
    expectHas(text, ["Found by Treg, 2 h ago", "Found by acme-data"]);
    expect(FIELD_LABEL).toEqual({ name: "Company", domain: "Website", industry: "Industry", description: "About",
      employees: "Employees", founded: "Founded", location: "Location", linkedin_url: "LinkedIn" });
    expect(html).toMatch(/<button[^>]*min-h-11/);
    expect(html).toMatch(/<div class="[^"]*sm:hidden[^"]*"><button[^>]*disabled=""[^>]*>Approve selected/);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Reject selected/);
    const escaped = render([proposal(9, { field: "description", proposedValue: '<img src=x onerror="alert(1)">' }), PROPOSALS[1]!]);
    expectLacks(escaped, ["<img", 'href="https://www.linkedin.com']);
    expectHas(escaped, ["&lt;img src=x", "https://www.linkedin.com/company/brennan-studio"]);
    const staffHtml = render(PROPOSALS, true);
    expect(plainText(staffHtml)).toContain("An owner approves or rejects each detail");
    expect(staffHtml).not.toMatch(/aria-label="(Approve|Reject|Select) |Select all|type="checkbox"/);
    const unnamed = render([proposal(5, { contactName: null })]);
    expect([plainText(unnamed).includes("Unnamed customer"),
      unnamed.includes('aria-label="Approve Company for this customer"')]).toEqual([true, true]);
    const retry = render([proposal(6, { status: "approved" }), PROPOSALS[2]!]);
    expect(plainText(retry)).toContain("Approved, but not added yet.");
    expectHas(retry, ['aria-label="Add Company for Colm Brennan again"', 'aria-label="Select Industry for Celeste Vandermeer"']);
    expect(retry).not.toMatch(/aria-label="(Reject|Select) Company for Colm Brennan"/);
    expect(plainText(render([]))).toContain("Nothing to review. New company details appear here after a lookup.");
  });
});

describe("the toast and deciding proposals", () => {
  const [colm, , celeste, founded] = PROPOSALS as [EnrichmentProposal, EnrichmentProposal, EnrichmentProposal, EnrichmentProposal];
  const out = (done: string[], failed: [string, unknown][] = []) => ({ done, failed: new Map(failed) });
  const decided = new ApiError("conflict", "Someone already decided this.", 409);
  it.each([
    [[colm], out([colm.approvalId]), "approve", { message: "Added Company to Colm Brennan's company details.", tone: "success" }],
    [[celeste], out([celeste.approvalId]), "reject", { message: "Rejected Industry for Celeste Vandermeer.", tone: "success" }],
    [[colm], out([], [[colm.approvalId, decided]]), "approve",
      { message: "Company for Colm Brennan: Someone already decided this.", tone: "danger" }],
    [[colm, founded], out([colm.approvalId, founded.approvalId]), "approve", { message: "Approved 2 details.", tone: "success" }],
    [[colm, celeste, founded], out([colm.approvalId], [[celeste.approvalId, decided], [founded.approvalId, decided]]), "reject",
      { message: "Rejected 1 of 3 details. 2 were not decided: Someone already decided this.", tone: "info" }],
    [[colm, founded], out([], [[colm.approvalId, decided], [founded.approvalId, new Error("x")]]), "approve",
      { message: "None of the 2 details were decided: Someone already decided this.", tone: "danger" }],
  ] as const)("formats toast %#", (items, outcome, action, exp) => expect(decisionToast([...items], outcome, action)).toEqual(exp));

  it("decides singly, serially in batches with distinct keys, and reuses key on retry", async () => {
    const keyed = () => { let n = 0; return createIntentKeys(() => `key-${++n}`); };
    const single = vi.fn(async () => undefined), rej = vi.fn(async () => undefined);
    expect(await decideProposals({ decideEnrichmentProposal: single }, [id(101)], "approve", keyed()))
      .toEqual({ done: [id(101)], failed: new Map() });
    await decideProposals({ decideEnrichmentProposal: rej }, [id(103)], "reject", keyed());
    expect(single).toHaveBeenCalledExactlyOnceWith(id(101), "approve", { idempotencyKey: "key-1" });
    expect(rej).toHaveBeenCalledExactlyOnceWith(id(103), "reject", { idempotencyKey: "key-1" });
    const order: string[] = [], conflict = new ApiError("conflict", "Already decided.", 409);
    let running = 0;
    const batch = vi.fn(async (pid: string) => {
      running += 1; expect(running).toBe(1); order.push(pid); await new Promise((r) => setTimeout(r, 1));
      running -= 1; if (pid === id(102)) throw conflict;
    });
    const outBatch = await decideProposals({ decideEnrichmentProposal: batch }, [id(101), id(102), id(103)], "approve", keyed());
    expect([order, batch.mock.calls.map((c) => (c as unknown as [string, string, { idempotencyKey: string }])[2].idempotencyKey),
      outBatch.done, [...outBatch.failed.entries()]]).toEqual([
      [id(101), id(102), id(103)], ["key-1", "key-2", "key-3"], [id(101), id(103)], [[id(102), conflict]]]);
    const intents = keyed();
    const retry = vi.fn().mockRejectedValueOnce(new ApiError("network", "You look offline.")).mockResolvedValueOnce(undefined);
    await decideProposals({ decideEnrichmentProposal: retry }, [id(101)], "approve", intents);
    await decideProposals({ decideEnrichmentProposal: retry }, [id(101)], "approve", intents);
    expect(retry.mock.calls.map((c) => c[2])).toEqual([{ idempotencyKey: "key-1" }, { idempotencyKey: "key-1" }]);
  });
});
