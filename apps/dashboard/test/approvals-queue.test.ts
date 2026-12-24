// The approvals queue screen, its client and its demo (approvals.md A-11, A-12, A-16, A-17; ZSB-25).
import { createElement as h } from "react";
import { describe, expect, it, vi } from "vitest";
import { approvalPageSchema, approveApprovalResponseSchema, type ApprovalView } from "@zs/contracts";
import {
  canRetry, cardTitle, doneMessage, failureText, focusOrder, goneText, noteFailure, payloadRows, queueRows, requesterLabel, retryLabel, settleFailures,
  type Failure, type Failures,
} from "../src/components/approvals/approvals-model";
import { ApprovalsView } from "../src/components/approvals/approvals-view";
import { HomeView } from "../src/components/home/home-view";
import { ApiError } from "../src/lib/api";
import { createIntentKeys } from "../src/lib/intent-key";
import {
  act, approvalRow, conflict, CONTACT_ID, expectCall, expectFail, expectFails, expectHas, expectLacks, FB, httpClient, json, makeDemo, mkKeys,
  NF, pageOf, plainText, uid,
} from "./fixture-kit";
import { demoApp, keys, renderScreen } from "./helpers/render";

vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: () => undefined, replace: () => undefined }), usePathname: () => "/approvals" }));

const [NOW, WEEK] = [new Date("2026-10-23T15:00:00.000Z"), 7 * 86_400_000];
const PERSON = { kind: "person" as const, memberId: uid(7), role: "staff" as const, email: "jo@example.com" };
const row = (n: number, over: Record<string, unknown> = {}, type = "crm.deal.create", target: Record<string, unknown> = {}) =>
  approvalRow(uid(n), type, { tenantId: uid(99), type: "deal", id: uid(50 + n), ...target },
    { send: null, contact: null, requester: PERSON, ...over }) as unknown as ApprovalView;
const send = (n: number, over: Record<string, unknown> = {}, bound: Record<string, unknown> = {}) => row(n, {
  contact: { id: CONTACT_ID, displayName: "Mara Quill" },
  send: { contactId: CONTACT_ID, channel: "email", destination: "mara@example.com", subject: "Your ring", body: "It is ready.", ...bound }, ...over,
}, "inbox.reply.send", { type: "inbox_reply" });
const cards = (html: string) => html.split('data-testid="approval-card"').slice(1);
const show = (items: ApprovalView[], opts: { staff?: boolean; nextCursor?: string; failures?: Failures } = {}) => renderScreen(h(ApprovalsView), {
  staff: opts.staff ?? false,
  fill: (c) => {
    c.setQueryData(keys.approvals, { pages: [{ items, nextCursor: opts.nextCursor ?? null }], pageParams: [null] });
    if (opts.failures) c.setQueryData(keys.approvalDesk, { intents: createIntentKeys(), failures: opts.failures });
  },
});

const failed = (approval: ApprovalView, error: unknown, decision: Failure["decision"] = "approve"): Failure => ({ approval, decision, error });
const err = (reason: string, details = {}) => new ApiError("conflict", "", 409, "Conflict", { reason, ...details });
const OFF = new ApiError("network", "");

describe("the screen", () => {
  it("shows a send whole: name, bound address, channel, full subject and body, who asked and when it expires", () => {
    const body = `${"A long answer. ".repeat(60)}\n\nThe very last line.`;
    const [html] = cards(show([send(1, {}, { body, destination: "bound@example.com" })])), text = plainText(html!);
    expectHas(text, ["Email to Mara Quill", "bound@example.com", "Channel Email", "Subject Your ring", "The very last line.",
      "Asked by jo@example.com", "Expires Tue, Oct 20"]);
    expect(html).toContain(body);
    expectHas(html!, [`href="/customers/${CONTACT_ID}"`, 'aria-label="Approve: Email to Mara Quill"', 'aria-label="Reject: Email to Mara Quill"']);
    expect(html!.match(/min-h-11 px-5/g)).toHaveLength(2);
    // Two sends with one name and one text still sound different: the address is part of what describes the buttons.
    expect(html!.split(`aria-describedby="approval-${uid(1)}-to approval-${uid(1)}-about"`)).toHaveLength(3);
    expect(html).toMatch(new RegExp(`id="approval-${uid(1)}-to"[^>]*>bound@example.com<`));
    const sms = plainText(show([send(2, { contact: null }, { channel: "sms", subject: null, destination: null })]));
    expectHas(sms, ["Text message to a customer", "No name on file", "No address when this was written"]);
    expectLacks(sms, ["Subject"]);
  });

  it("shows any other action by its type, target and whole payload, with the summary marked as the requester's", () => {
    const payload = { title: "Bridal set", value: { amountMinor: 735000, currency: "USD" }, tags: ["ring", "gold"], note: null, open: true };
    const text = plainText(show([row(3, { payload, summary: "Looks harmless" })]));
    expectHas(text, ["Crm deal create", "Action crm.deal.create", `Record Deal ${uid(53)}`, "title Bridal set", "735000", "currency", "USD",
      "ring", "note null", "open true", "Note from who asked Looks harmless"]);
    const detail = show([row(4, { contact: { id: CONTACT_ID, displayName: "Colm Brennan" }, requester: { kind: "system", name: "enrichment" } },
      "contact.profile.apply", { type: "contact", id: CONTACT_ID })]);
    expectHas(plainText(detail), ["Add a company detail for Colm Brennan", "contact.profile.apply", "Asked by Company lookup", "See company details"]);
    expectHas(detail, [`href="/customers/${CONTACT_ID}"`, 'href="/customers/enrichment"']);
  });

  it("offers Approve only on a card that shows everything, so never for a type it does not know (A-12)", () => {
    const [whole, there, nowhere] = ["Approve: ", "Check it on its own screen and approve it there, or reject it here.", "no screen shows it yet. You can only reject it here."];
    expectLacks(show([send(1)]), [there, nowhere]);
    const cases: [type: string, link: string | null][] = [["contact.profile.apply", "/customers/enrichment"], ["media.variant.approve", "/site"],
      ["catalog.intake.apply", "/agents"], ["template.standing.grant", "/agents"], ["outreach.campaign.activate", null], ["crm.contact.create-or-find", null],
      ["booking.create", null], ["made.up.later", null], ["constructor", null]];
    for (const [type, link] of cases) {
      const html = show([row(1, {}, type)]);
      expectHas(html, [link ? there : nowhere, 'aria-label="Reject: ', ...(link ? [`href="${link}"`] : [])]);
      expectLacks(html, [whole, link ? nowhere : there]);
      expectLacks(show([row(1, {}, type)], { staff: true }), [there, nowhere, "Reject: "]);
    }
    // A send whose words the server could not add shows an ID only.
    expectLacks(show([row(2, {}, "inbox.reply.send", { type: "inbox_reply" })]), [whole]);
    expectHas(plainText(show([row(3, {}, "outreach.campaign.activate")])), ["Start an outreach campaign"]);
  });

  it("says that a send was approved and has not run, also when Reject came too late, and offers only to retry the approval", () => {
    const a = send(1), late = (error: unknown) => noteFailure(new Map([[a.id, failed(a, error)]]), failed(a, err("approval_not_pending"), "reject"));
    const [refused, lost] = ["It is approved, but it has not run. When the cause is fixed, retry the approval here.",
      "The answer to your approval was lost, so it may have run already. Retrying the approval never runs it twice."];
    for (const [items, failures, text, rejected] of [
      [[], new Map([[a.id, failed(a, err("no_email"))]]), refused, null], [[], new Map([[a.id, failed(a, OFF)]]), lost, null],
      [[], late(err("no_email")), refused, "This was not rejected: it was already approved."],
      // The list on screen may be older than the answer.
      [[a], late(OFF), lost, "This was not rejected: it was already decided."],
    ] as [ApprovalView[], Failures, string, string | null][]) {
      const html = show(items, { failures });
      expect(cards(html)).toHaveLength(1);
      expectHas(plainText(html), [rejected ? `${rejected} ${text}` : text]);
      if (!rejected) expectLacks(html, ["This was not rejected"]);
      expectHas(html, ['aria-label="Retry approval: Email to Mara Quill"', 'aria-label="Dismiss: Email to Mara Quill"']);
      expectLacks(html, ['aria-label="Approve: ', 'aria-label="Reject: ', "Try again: "]);
    }
  });

  it("offers a decision to owners only, more pages while there are any, and says when nothing waits", () => {
    const staff = show([send(1)], { staff: true });
    expect(cards(staff)).toHaveLength(1);
    expectLacks(staff, ["Approve: ", "Reject: "]);
    expectHas(plainText(staff), ["What you asked for. An owner approves or rejects each one."]);
    // The first paint reloads the list: asking for a page now would cancel that and keep what was decided.
    expect(show([send(1)], { nextCursor: "next" })).toMatch(/<button[^>]* disabled=""[^>]*>Show older/);
    expectHas(plainText(show([])), ["Nothing is waiting"]);
  });
});

describe("what a card says and keeps", () => {
  it("names titles, requesters, payload rows and outcomes", () => {
    const who = (requester: unknown) => requesterLabel(row(1, { requester }));
    expect([cardTitle(send(1, { contact: { id: CONTACT_ID, displayName: null } })), cardTitle(row(1, {}, "constructor")),
      who({ kind: "agent", agent: "inquiry_followup" }), who({ kind: "person", memberId: null, role: null, email: null }),
      payloadRows({}), payloadRows(["a"]), payloadRows(null), doneMessage(send(1), "approve"), doneMessage(send(1), "reject"),
      doneMessage(row(1), "approve"), doneMessage(row(1), "reject")]).toEqual([
      "Email to mara@example.com", "Constructor", "Follow-up agent", "A former member", [], [["value", "[\n  \"a\"\n]"]], [["value", "null"]],
      "Approved. The message is queued to send.", "Rejected. Nothing was sent.", "Approved.", "Rejected. Nothing changed."]);
  });

  it("keeps a failed card in its place once the server stops listing it, and retries only what can still run", () => {
    const at = (n: number) => ({ requestedAt: `2026-10-20T12:0${n}:00.000Z` }), [a, b, c] = [send(1, at(3)), send(2, at(2)), send(3, at(1))];
    const failures = new Map([[b.id, failed(b, err("no_email"))], [c.id, failed(c, err("plan_read_only"))]]);
    expect(queueRows([a, c], failures).map((r) => [r.approval.id, r.failure !== null, r.gone]))
      .toEqual([[a.id, false, false], [b.id, true, true], [c.id, true, false]]);
    expect([err("no_email"), new ApiError("network", ""), err("destination_changed"), err("approval_not_pending"), err("approval_expired")]
      .map((error) => canRetry(failed(b, error)))).toEqual([true, true, false, false, false]);
  });

  it("keeps Reject on a failed card that may only be further down the list, and takes it away once the server said that it is closed", () => {
    const at = (n: number) => ({ requestedAt: `2026-10-20T12:0${n}:00.000Z` }), [a, b, c] = [send(1, at(3)), send(2, at(2)), send(3, at(1))];
    const gone = (items: ApprovalView[], one: Failure, more: boolean) => queueRows(items, new Map([[one.approval.id, one]]), more).find((r) => r.failure)!.gone;
    // Older than the last one loaded: on the next page. Newer than it, or with no next page: decided.
    expect([gone([a, b], failed(c, OFF), true), gone([a, b], failed(c, OFF), false), gone([b, c], failed(a, OFF), true), gone([], failed(a, OFF), true)])
      .toEqual([false, true, true, true]);
    // The answer counts before a list that did not reload, and before one that may go on.
    expect([gone([a, b], failed(b, err("approval_not_pending"), "reject"), false), gone([a, b], failed(c, err("destination_changed")), true),
      gone([a, b], { ...failed(c, OFF), lateReject: true }, true), gone([a, b], failed(b, err("plan_read_only")), false)]).toEqual([true, true, true, false]);
    // Approved and then refused for want of an address: decided, wherever the list ends.
    expect([gone([a, b], failed(c, err("no_email")), true), gone([a, b], failed(b, err("no_email")), false)]).toEqual([true, true]);
  });

  it("moves on to the card itself, then the next ones, then the ones before", () => {
    const rows = queueRows([1, 2, 3, 4].map((n) => send(n, { requestedAt: `2026-10-20T12:0${9 - n}:00.000Z` })), new Map());
    expect([focusOrder(rows, uid(3)), focusOrder(rows, uid(1)), focusOrder([], uid(1))]).toEqual([[3, 4, 2, 1].map((n) => uid(n)), [1, 2, 3, 4].map((n) => uid(n)), []]);
  });

  it("keeps a retry that may still be needed, and drops the old card of a reply that was settled", () => {
    const [a, b] = [send(1), send(2)], lost = new Map([[a.id, failed(a, OFF)]]);
    const decision = (error: unknown, by: Failure["decision"]) => noteFailure(lost, failed(a, error, by)).get(a.id)!.decision;
    expect([decision(err("approval_not_pending"), "reject"), decision(OFF, "reject"), noteFailure(lost, failed(b, OFF)).size])
      .toEqual(["approve", "reject", 2]);
    expect([failed(a, OFF), failed(a, OFF, "reject")].map(retryLabel)).toEqual(["Retry approval", "Try again"]);
    const rebound = { ...send(3), target: a.target }, deal = { ...row(4), target: a.target };
    const kept = settleFailures(new Map([a, b, deal].map((x) => [x.id, failed(x, OFF)])), rebound);
    expect([...kept.keys()]).toEqual([b.id, deal.id]);
  });

  it("says what is true and where to finish", () => {
    const text = (e: unknown) => failureText(failed(send(1), e)), gone = (e: unknown) => goneText(failed(send(1), e)) !== null;
    expect([text(err("no_email")), text(err("destination_changed", { destination: null }))].every((t) => t?.startsWith("Nothing was sent."))).toBe(true);
    expect([text(err("destination_changed", { destination: "new@example.com" })), text(err("plan_read_only")), text(OFF)]).toEqual([undefined, undefined, undefined]);
    expect([gone(err("no_email")), gone(OFF), gone(err("approval_not_pending"))]).toEqual([true, true, false]);
    // A lost rejection may have worked, so the card does not claim that nothing happened.
    expect([OFF, err("plan_read_only")].map((e) => goneText(failed(send(1), e, "reject")) !== null)).toEqual([false, true]);
  });
});

describe("Home's needs you", () => {
  const home = (pending: number | null, staff = false) => renderScreen(h(HomeView), { staff, fill: (c) => {
    c.setQueryData(keys.resources, []);
    if (pending !== null) c.setQueryData(keys.approvalCount, { pending });
  } });

  it("counts pending approvals and links to them, for whoever may decide", () => {
    expectHas(plainText(home(3)), ["3 approvals waiting", "Nothing is sent or changed until you approve it"]);
    expectHas(plainText(home(1)), ["1 approval waiting"]);
    expectHas(plainText(home(0)), ["Nothing to approve"]);
    expectHas(home(3), ['href="/approvals"']);
    expectLacks(home(3, true), ['href="/approvals"', /approvals? waiting|Nothing to approve/]);
  });
});

describe("the HTTP client", () => {
  it("asks for pending approvals by page, the count, and decides under the caller's key", async () => {
    const one = send(1), { api, calls } = httpClient([json(200, pageOf([one], "c2", 20)), json(200, pageOf([], null, 20)),
      json(200, { pending: 4 }), json(200, act(approvalRow(uid(1), "x.y", one.target, { status: "rejected", standing: "rejected" }))),
      conflict({ reason: "approval_expired" })]);
    const page = await api.listApprovals();
    expect([page.items[0], page.nextCursor]).toMatchObject([{ id: one.id, contact: one.contact, requester: PERSON }, "c2"]);
    await api.listApprovals({ cursor: "c2" });
    expect([await api.countApprovals(), (await api.rejectApproval(one.id, { idempotencyKey: "k-1" })).status]).toEqual([{ pending: 4 }, "rejected"]);
    await expectFail(api.approveApproval(one.id, { idempotencyKey: "k-2" }),
      { reason: "approval_expired", message: "This expired before anyone decided it. If you still need it, ask for it again." });
    expectCall(calls[0], "GET", "/api/v1/approvals?status=pending&limit=20", { noKey: true });
    expectCall(calls[1], "GET", "/api/v1/approvals?status=pending&limit=20&cursor=c2");
    expectCall(calls[2], "GET", "/api/v1/approvals/summary");
    expectCall(calls[3], "POST", `/api/v1/approvals/${one.id}/reject`, { body: {}, key: "k-1" });
    expectCall(calls[4], "POST", `/api/v1/approvals/${one.id}/approve`, { body: {}, key: "k-2" });
  });
});

describe("the demo queue", () => {
  const key = mkKeys("queue");
  const kinds = (items: ApprovalView[]) => [...new Set(items.map((a) => a.actionType))].sort();
  const pick = async (api: ReturnType<typeof makeDemo>, name: string) =>
    (await api.listApprovals()).items.find((a) => a.send && a.contact?.displayName === name)!;

  it("lists draft replies and company details newest first, pages them, and shows staff only their own", async () => {
    const api = makeDemo(NOW), all = (await api.listApprovals()).items, times = all.map((a) => a.requestedAt);
    approvalPageSchema.parse({ items: all, nextCursor: null, nextOffset: null, limit: 20, offset: 0 });
    expect([times, kinds(all), await api.countApprovals()])
      .toEqual([[...times].sort().reverse(), ["contact.profile.apply", "inbox.reply.send"], { pending: all.length }]);
    const p1 = await api.listApprovals({ limit: 4 }), p2 = await api.listApprovals({ limit: 100, cursor: p1.nextCursor! });
    expect([...p1.items, ...p2.items].map((a) => a.id)).toEqual(all.map((a) => a.id));
    api.actAs("staff");
    const own = (await api.listApprovals()).items;
    expect([kinds(own), new Set(own.map((a) => a.requester.kind === "person" && a.requester.email)), await api.countApprovals()])
      .toEqual([["inbox.reply.send"], new Set(["jonah@haldenrowe.example"]), { pending: own.length }]);
    await expectFails([[api.approveApproval(own[0]!.id, key()), FB], [api.rejectApproval(own[0]!.id, key()), FB]]);
    api.actAs("owner"); api.advance(2 * WEEK);
    expect((await api.listApprovals()).items.filter((i) => i.send)).toEqual([]);
    await expectFail(api.approveApproval(own[0]!.id, key()), { reason: "approval_expired" });
  });

  it("queues an approved send once, keeps a rejected draft in the Inbox, and decides a company detail", async () => {
    const api = makeDemo(NOW), noor = await pick(api, "Noor Haddad"), before = (await api.countApprovals()).pending, again = key();
    const sent = approveApprovalResponseSchema.parse(await api.approveApproval(noor.id, again));
    expect([sent.approval.result.standing, await api.approveApproval(noor.id, again), (await api.countApprovals()).pending])
      .toEqual(["approved", sent, before - 1]);
    await expectFail(api.approveApproval(noor.id, key()), { reason: "approval_not_pending" });
    const dash = await pick(api, "Dashiell Moreau");
    await expectFail(api.approveApproval(dash.id, key()), { reason: "no_email" });
    // As in the API, the decision stands: the send left the queue, cannot be rejected, and runs again when it is approved again.
    expect([dash.send!.destination, await pick(api, "Dashiell Moreau")]).toEqual([null, undefined]);
    await expectFail(api.rejectApproval(dash.id, key()), { reason: "approval_not_pending" });
    await expectFail(api.approveApproval(dash.id, key()), { reason: "no_email" });
    api.changeEmailElsewhere(dash.contact!.id, "dash@new.example");
    await expectFail(api.approveApproval(dash.id, key()), { reason: "destination_changed" });
    const back = await pick(api, "Dashiell Moreau");
    expect([back.send!.destination, (await api.rejectApproval(back.id, key())).standing]).toEqual(["dash@new.example", "rejected"]);
    expect((await api.listThreads({ limit: 100 })).items.find((t) => t.name === "Dashiell Moreau")!.drafts).toBe(1);
    const detail = (await api.listApprovals()).items.find((a) => a.actionType === "contact.profile.apply")!;
    const left = (await api.listEnrichmentProposals()).length;
    await api.approveApproval(detail.id, key());
    expect((await api.listEnrichmentProposals()).length).toBe(left - 1);
    await expectFail(api.approveApproval(uid(404), key()), NF);
  });

  it("brings a send back bound to the new address when the customer's address changed (A-16)", async () => {
    const api = makeDemo(NOW), noor = await pick(api, "Noor Haddad");
    api.changeEmailElsewhere(noor.contact!.id, "noor@new.example");
    expect((await pick(api, "Noor Haddad")).send!.destination).toBe("noor.haddad@example.net");
    const next = await api.approveApproval(noor.id, key()).then(() => null, (e: ApiError) => e);
    expect(next).toMatchObject({ reason: "destination_changed", details: { destination: "noor@new.example" } });
    const back = await pick(api, "Noor Haddad");
    expect([back.id, back.send!.destination, back.id === noor.id]).toEqual([next!.details.approvalId, "noor@new.example", false]);
    expect((await api.approveApproval(back.id, key())).approval.result.status).toBe("approved");
  });

  it("renders from the demo adapter", async () => {
    const app = await demoApp(NOW), page = await app.api.listApprovals();
    app.queryClient.setQueryData(app.keys.approvals, { pages: [page], pageParams: [null] });
    expect(cards(app.render(h(ApprovalsView)))).toHaveLength(page.items.length);
  });
});
