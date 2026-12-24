// Inbox initial render, draft/conflict notices, role actions (I-6/7, H-6, A-16), focus, composer, sender threads (U1, IE-21, IE-24).
import { createElement as h } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ROLE_PERMISSIONS, roleCan, type ReplyRecord, type ThreadDetail } from "@zs/contracts";
import {
  ADD_ORDER_ADDRESS, composerSubmit, DraftActions, focusAfterStep, InboxView, LOOK_UP_AGAIN, QUEUED_MESSAGE, RedraftAction, REPLY_STATUS, stepNotice,
} from "../src/components/inbox/inbox-view";
import { ApiError, defaultMessage } from "../src/lib/api/errors";
import { APPROVE_REPLIES } from "../src/lib/session";
import { CONTACT_ID, expectHas, expectLacks, stripComments, TENANT_ID, uid } from "./fixture-kit";
import { demoApp, failQuery, type DemoApp } from "./helpers/render";

async function seeded(app: DemoApp) {
  const page = await app.api.listThreads({ limit: 100 });
  app.queryClient.setQueryData(app.keys.threads, { pages: [page], pageParams: [null] });
  app.queryClient.setQueryData(app.keys.resources, await app.api.listResources());
  return page.items;
}
async function open(name: string, app?: DemoApp) {
  const ws = app ?? await demoApp(), summary = (await seeded(ws)).find((i) => i.name === name)!;
  const thread = await ws.api.getThread(summary.id);
  ws.queryClient.setQueryData(ws.keys.thread(summary.id), thread);
  return { html: ws.render(h(InboxView, { selectedId: summary.id })), thread, app: ws };
}
const tagBefore = (html: string, text: string) => {
  const at = html.indexOf(`>${text}`);
  expect(at, `"${text}" is on the page`).toBeGreaterThan(-1);
  return html.slice(html.lastIndexOf("<", at), at + 1);
};
const sn = (reason: string, message: string, t: ThreadDetail | undefined, id: string, details: Record<string, unknown> = {}) =>
  stepNotice(Object.assign(new ApiError("conflict", "", 409, "Conflict", { reason, ...details }), { message }), t, id, null);
const draftOf = (t: ThreadDetail) =>
  t.entries.flatMap((e) => e.type === "reply" ? [e.reply] : []).find((r) => r.status === "draft")!;

describe("InboxView panes, draft actions, and composer", () => {
  it("blocks no-email approve, styles Discard/composer/rows, formats past booking/chip/missing/error states", async () => {
    const dash = await open("Dashiell Moreau"), ai = dash.html.indexOf("Approve and queue");
    expect([dash.thread.email, /\sdisabled=""/.test(dash.html.slice(dash.html.lastIndexOf("<button", ai), ai))]).toEqual([null, true]);
    expectHas(dash.html, ["Add an email address to the customer record to approve it."]);
    expectLacks(dash.html, ["Approving queues it for delivery by email."]);
    expect(dash.html).toMatch(new RegExp(`href="/customers/${dash.thread.contactId}"[^>]*>Open customer record<`));
    const { html } = await open("Noor Haddad"), form = html.slice(html.indexOf("<form"), html.indexOf("</form>"));
    expectHas(html, ["Approve and queue", "Write another reply to Noor Haddad"]);
    expectLacks(html, ["Approve and send"]);
    expect([tagBefore(html, "Discard"), tagBefore(html, "Save draft"), tagBefore(html, "Hi Noor"),
      tagBefore(html, "Website requests, emails and your replies")]).toEqual([
      expect.stringContaining("shadow-[inset_0_0_0_1px_var(--border-strong)]"), expect.stringContaining("ml-auto"),
      expect.stringContaining("[overflow-wrap:anywhere]"), expect.stringContaining("hidden lg:inline")]);
    expect(html).toMatch(/<ul aria-label="Conversations" class="[^"]*grid-cols-1/);
    expect(html).toMatch(/<textarea[^>]*aria-invalid:shadow-\[inset_0_0_0_1px_var\(--danger\)\]/);
    expectLacks(form, [/Halden|Rowe|Jewel/]);
    expect(form).toMatch(/Leave it empty to use “Message from” and your business name\./);
    expect(form).toMatch(/id="reply-subject"[^>]*aria-describedby="reply-subject-help"/);
    const active = html.slice(html.lastIndexOf("<a", html.indexOf('aria-current="true"')), html.indexOf('aria-current="true"') + 200);
    expectHas(active, ["bg-accent-tint"]); expectLacks(active, ["0_0_0_2px_var(--accent)"]);
    const linnea = await open("Linnea Castellanos"), marg = await open("Marguerite Okafor"), vis = await open("M. Okafor");
    const bk = marg.thread.entries.find((e) => e.type === "request" && e.booking)!;
    expectHas(linnea.html, ["Reply to Linnea Castellanos"]); expectLacks(linnea.html, ["Write another reply"]);
    expect(REPLY_STATUS.sent.tone).not.toBe(REPLY_STATUS.approved.tone);
    expect(marg.html).toMatch(/<span class="whitespace-nowrap">\+1 212 555 0142<\/span>/);
    expect(marg.html).toMatch(/<span class="whitespace-nowrap">\d{1,2}:\d{2} [AP]M<\/span>/);
    expect(bk.type === "request" && Date.parse(bk.booking!.startsAt) < Date.now()).toBe(true);
    expectHas(marg.html, [">Past<"]); expectLacks(marg.html, ["Booked Showroom for"]);
    expect(vis.html.slice(vis.html.lastIndexOf('<span class="', vis.html.indexOf("Website visitor")), vis.html.indexOf("Website visitor")))
      .toContain("shadow-[inset_0_0_0_1px_var(--border)]");
    const app = await demoApp(); await seeded(app);
    const missingId = "c_00000000-0000-4000-8000-000000000000";
    failQuery(app.queryClient, app.keys.thread(missingId),
      (await app.api.getThread(missingId).then(() => null, (e: unknown) => e as Error))!);
    const missing = app.render(h(InboxView, { selectedId: missingId }));
    expectHas(missing, ["We could not find that conversation."]); expectLacks(missing, ["Back to all conversations"]);
    expect(missing).toMatch(/<div class="tray[^"]*"[^>]*><div role="alert"/);
    const errApp = await demoApp();
    failQuery(errApp.queryClient, errApp.keys.threads, new ApiError("network", defaultMessage("network")));
    const listErr = errApp.render(h(InboxView, { selectedId: null }));
    expectLacks(listErr, ["Pick a conversation"]); expectHas(listErr, ["Conversations show here once they load."]);
  });

  it("gates Approve by role, offers redraft recovery (A-16), and never calls approved sent", () => {
    const reply: ReplyRecord = { id: "e7f9a1b3-5c7d-4e9f-8a1b-000000000001", tenantId: TENANT_ID, contactId: CONTACT_ID,
      channel: "email", subject: "Hello", body: "Hi", status: "draft",
      draftedBy: { userId: uid(2, "9a1b3c5d-7e9f-4a1b-8c2d"), email: "staff@example.com" },
      createdAt: "2026-10-20T12:00:00.000Z", approvedBy: null, approvedAt: null, discardedAt: null, settledAt: null, deliveryReason: null };
    const r = (role: "owner" | "staff") => stripComments(renderToString(h(DraftActions, { reply,
      canApprove: roleCan(role, APPROVE_REPLIES), canDiscard: roleCan(role, "inbox.drafts"), busy: false, onStep: () => undefined })));
    expectHas(r("owner"), ["Approve and queue", ">Discard<", "Approving queues it for delivery by email."]);
    expect(r("owner")).toMatch(/aria-describedby="draft-note-e7f9a1b3-5c7d-4e9f-8a1b-000000000001"/);
    expect([ROLE_PERMISSIONS.staff.includes(APPROVE_REPLIES), ROLE_PERMISSIONS.owner.includes(APPROVE_REPLIES)]).toEqual([false, true]);
    expectLacks(r("staff"), ["Approve and queue"]);
    expectHas(r("staff"), [">Discard<", "Waiting for an owner to approve it before it is queued to send."]);
    const redraft = stripComments(renderToString(h(RedraftAction, { busy: false, onRedraft: () => undefined })));
    expectHas(redraft, ["Draft again for the new address"]); expectLacks(redraft, ['disabled=""']);
    expect(renderToString(h(RedraftAction, { busy: true, onRedraft: () => undefined }))).toContain('disabled=""');
    expectHas(renderToString(h(RedraftAction, { busy: false, onRedraft: () => undefined, noEmailRecord: "/customers/x" })),
      ['disabled=""', 'href="/customers/x"']);
    expect([REPLY_STATUS.approved.label, /queued for delivery/.test(QUEUED_MESSAGE), /\bsent\b/i.test(QUEUED_MESSAGE)])
      .toEqual(["Approved and queued", true, false]);
  });
});

describe("a reply stopped because the customer's address changed", () => {
  const stopped = async (more: { addressLocked?: true }) => {
    const app = await demoApp(), { thread } = await open("Noor Haddad", app);
    const entries = thread.entries.map((e) => e.type !== "reply" ? e
      : { ...e, ...more, reply: { ...e.reply, status: "failed" as const, deliveryReason: "destination_changed" as const } });
    app.queryClient.setQueryData(app.keys.thread(thread.id), { ...thread, entries });
    return stripComments(app.render(h(InboxView, { selectedId: thread.id }))).replaceAll("&#x27;", "'");
  };
  const NOT_SENT = "Not sent: the customer's address changed after approval.", AGAIN = "Draft again for the new address";
  it("can be drafted again, unless it is an order reply: then the order must be looked up again (connections.md C-33)", async () => {
    const plain = await stopped({}), order = await stopped({ addressLocked: true });
    expectHas(plain, [NOT_SENT, AGAIN]); expectLacks(plain, [LOOK_UP_AGAIN]);
    expectHas(order, [NOT_SENT, LOOK_UP_AGAIN]); expectLacks(order, [AGAIN]);
  });
  it("asks for the order's own address, not for any address, when the customer of an order reply has none", async () => {
    const app = await demoApp(), { thread, html } = await open("Dashiell Moreau", app), ANY = "Add an email address to the customer record to approve it.";
    const entries = thread.entries.map((e) => e.type === "reply" ? { ...e, addressLocked: true as const } : e);
    app.queryClient.setQueryData(app.keys.thread(thread.id), { ...thread, entries });
    const locked = app.render(h(InboxView, { selectedId: thread.id }));
    expectHas(html, [ANY]); expectLacks(html, [ADD_ORDER_ADDRESS]);
    expectHas(locked, [ADD_ORDER_ADDRESS, "Open customer record"]); expectLacks(locked, [ANY]);
  });
});

describe("stepNotice, focusAfterStep, and composerSubmit", () => {
  it("reports reload, approver, discarded, truncated (I-3), and default errors", async () => {
    const dash = await open("Dashiell Moreau"), dId = draftOf(dash.thread).id;
    const app = await demoApp(), { thread: before } = await open("Noor Haddad", app), id = draftOf(before).id;
    app.api.approveReplyElsewhere(id);
    const after = await app.api.getThread(before.id), byOther = sn("not_draft", "No longer a draft.", after, id);
    const trunc: ThreadDetail = { ...after, olderEntries: true,
      entries: after.entries.filter((e) => e.type !== "reply" || e.reply.id !== id) };
    expect([sn("no_email", "Add one.", dash.thread, dId).message.includes("reloaded"),
      sn("approved_by_other", "Another owner already approved this reply.", dash.thread, dId).message,
      sn("not_draft", "This reply is no longer a draft.", before, id),
      sn("not_draft", "x", before, "00000000-0000-4000-8000-00000000dead", { status: "discarded" }),
      byOther.tone, /^Already approved by .+@.+\. It is queued for delivery\.$/.test(byOther.message),
      sn("not_draft", "x", trunc, id, { status: "approved" }), sn("not_draft", "Gone.", trunc, id),
      stepNotice(new ApiError("network", defaultMessage("network")), undefined, "x", null)]).toEqual([
      false, "Another owner already approved this reply. The thread was reloaded.",
      { tone: "danger", message: "This reply is no longer a draft. The thread was reloaded." },
      { tone: "info", message: "Someone discarded this draft first." }, "info", true,
      { tone: "info", message: "Someone already approved this draft. It is queued for delivery." },
      { tone: "danger", message: "Gone. The thread was reloaded." }, { tone: "danger", message: defaultMessage("network") }]);
  });

  it.each([
    ["approve", "a", [["a", "approved"], ["b", "draft"]], { replyId: "a" }],
    ["discard", "a", [["b", "draft"], ["c", "approved"]], { replyId: "b" }],
    ["discard", "a", [["c", "approved"]], "messages"], ["approve", "a", [["a", "draft"]], null], ["discard", "a", [["a", "draft"]], null],
  ] as const)("focusAfterStep(%s, %s)", (action, id, rows, exp) => {
    expect(focusAfterStep(action, id, rows.map(([rid, status]) => ({ type: "reply" as const, reply: { id: rid, status } })))).toEqual(exp);
  });

  it.each([
    [{ body: "Hi", pending: true, justSaved: false }, "ignore"], [{ body: "  ", pending: false, justSaved: true }, "ignore"],
    [{ body: "  ", pending: false, justSaved: false }, "empty"], [{ body: "Hi", pending: false, justSaved: true }, "save"],
  ] as const)("composerSubmit %j -> %s", (input, expected) => expect(composerSubmit(input)).toBe(expected));
});

describe("a sender thread (inbound-email.md IE-21, slice 1)", () => {
  const sender: ThreadDetail = {
    id: "e_00000000-0000-4000-8000-0000000000e1", kind: "sender", contactId: null, intakeItemId: null,
    name: "pat.guest@example.org", email: "pat.guest@example.org", preview: "Question about my booking",
    lastActivityAt: "2026-10-19T08:00:00.000Z", needsReply: false, needsReview: true, drafts: 0, phone: null, olderEntries: false,
    entries: [
      { type: "email", id: "00000000-0000-4000-8000-0000000000a1", at: "2026-10-19T07:00:00.000Z",
        fromAddress: "pat.guest@example.org", fromName: null, subject: "Question about my booking", contentPending: true },
      { type: "email", id: "00000000-0000-4000-8000-0000000000a2", at: "2026-10-19T08:00:00.000Z",
        fromAddress: "pat.guest@example.org", fromName: "Pat Guest", subject: null, contentPending: false },
    ],
  };

  it("shows metadata only without composer and leaves focus to replies", async () => {
    const app = await demoApp(); await seeded(app);
    app.queryClient.setQueryData(app.keys.thread(sender.id), sender);
    const html = app.render(h(InboxView, { selectedId: sender.id }));
    expectHas(html, ['data-thread-kind="sender"', ">Email sender<", "Question about my booking", "No subject", "Pat Guest, ",
      'data-testid="sender-notice"']);
    expect([html.match(/data-entry="email"/g)?.length, html.match(/The message text is not shown yet\./g)?.length,
      html.includes("Save draft"), focusAfterStep("discard", "x", sender.entries)]).toEqual([2, 1, false, "messages"]);
  });
});
