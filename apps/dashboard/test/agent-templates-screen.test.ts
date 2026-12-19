// agents.md G-19, G-20, approvals.md A-15: templated agent kinds on the Agents screen.
import { createElement as h } from "react";
import { describe, expect, it, vi } from "vitest";
import { TEMPLATE_VARIABLES, type AgentKindStatus, type TemplateRevision, type TemplateState, type TemplatedKind } from "@zs/contracts";
import { AgentsView } from "../src/components/agents/agents-view";
import { NEEDS_APPROVAL_NOTE, UNAPPROVES_WARNING } from "../src/lib/agents";
import {
  btnAttrs, followUpStatus, has, kindStatus, lacks, renderClean, stripHtml, TEMPLATE_USER, templateRev,
} from "./dashboard-kit";
import { keys } from "./helpers/render";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push() {}, replace() {} }), usePathname: () => "/agents", useSearchParams: () => new URLSearchParams(),
}));
const rev = (patch: Partial<TemplateRevision> = {}) => templateRev({
  revision: 2, subject: "See you soon at {business_name}", body: "Hi {customer_first_name}, see you {booking_start_local}.",
  variables: ["booking_start_local", "business_name", "customer_first_name"], ...patch,
});
const tpl = (agentKind: TemplatedKind, revisions: TemplateRevision[]): TemplateState => ({
  agentKind, templateId: "00000000-0000-4000-8000-0000000000a1",
  purpose: agentKind === "review_request" ? "marketing" : "transactional",
  variables: [...TEMPLATE_VARIABLES[agentKind]], currentRevision: revisions.find((i) => i.current)?.revision ?? 0, revisions,
});
const cardOf = (html: string, kind: TemplatedKind) => {
  const start = html.indexOf(`data-testid="kind-${kind}"`); expect(start, `${kind} card`).toBeGreaterThan(-1);
  return html.slice(start, html.indexOf("</section>", start));
};
const renderAgents = (reminder: TemplateRevision[],
  opts: { staff?: boolean; reminderStatus?: AgentKindStatus; review?: TemplateRevision[] } = {}) => {
  const html = renderClean(h(AgentsView), {
    staff: opts.staff ?? false, fill: (c) => {
      c.setQueryData(keys.followUp, followUpStatus());
      c.setQueryData(keys.agentKind("appointment_reminder"), opts.reminderStatus ?? kindStatus("appointment_reminder"));
      c.setQueryData(keys.agentKind("review_request"), kindStatus("review_request"));
      c.setQueryData(keys.template("appointment_reminder"), tpl("appointment_reminder", reminder));
      c.setQueryData(keys.template("review_request"), tpl("review_request", opts.review ?? []));
    },
  });
  return { reminder: cardOf(html, "appointment_reminder"), review: cardOf(html, "review_request") };
};
const onReminder = () => kindStatus("appointment_reminder", {
  settings: { ...kindStatus("appointment_reminder").settings, enabled: true }, revision: 1, canRun: true, blockedBy: null,
});

describe("agents screen: templated kinds", () => {
  it("handles empty forms, unapproved/approved/on-waiting, completed condition, and staff locks (B-43, B-46)", () => {
    const empty = renderAgents([]);
    has(stripHtml(empty.reminder), "Appointment reminders", "No wording yet.", NEEDS_APPROVAL_NOTE);
    has(empty.reminder, "Save new wording", ...TEMPLATE_VARIABLES.appointment_reminder.map((v) => `{${v}}`));
    expect(empty.reminder).not.toMatch(/\{review_link\}|id="review-link"/);
    has(empty.review, "{review_link}", 'type="url"'); lacks(empty.review, "{booking_link}");
    expect(empty.reminder).toMatch(/<label[^>]*for="reminder-body"[^>]*>Message<\/label>/);
    expect(empty.reminder).toMatch(/<label[^>]*for="reminder-timing"[^>]*>Hours before the appointment<\/label>/);
    expect(empty.reminder).toMatch(/<button[^>]*role="switch"[^>]*aria-checked="false"[^>]*id="reminder-enabled"/);
    expect(empty.review).toMatch(/<label[^>]*for="review-link"[^>]*>Review link<\/label>/);

    const unapproved = renderAgents([rev()]).reminder;
    expect(unapproved).toMatch(/data-testid="reminder-approval"[^>]*>Needs approval</);
    has(stripHtml(unapproved), "See you soon at {business_name}", "Hi {customer_first_name}, see you {booking_start_local}.",
      "24 hours before the appointment", "Revision 2");
    expect(btnAttrs(unapproved, "Approve this wording")).not.toMatch(/disabled=""/);
    expect(btnAttrs(unapproved, "Write new wording")).toMatch(/aria-expanded="false"/); lacks(unapproved, "Save new wording");

    const standing = { approvalId: TEMPLATE_USER, standing: "approved" as const, expiresAt: "2026-11-19T12:00:00.000Z", sends: 3 };
    const approved = renderAgents([rev({ approved: true, standing })], { reminderStatus: onReminder() }).reminder;
    expect(approved).toMatch(/data-testid="reminder-approval"[^>]*>Approved</);
    expect(approved).toMatch(/data-testid="reminder-state"[^>]*>On</);
    expect(btnAttrs(approved, "Approve this wording")).toBeNull();
    has(stripHtml(approved), UNAPPROVES_WARNING); expect(stripHtml(approved)).toMatch(/Approved until .*Used for 3 messages so far\./);

    const waiting = renderAgents([rev()], { reminderStatus: onReminder() }).reminder;
    expect(waiting).toMatch(/data-testid="reminder-state"[^>]*>On, needs approval</);
    has(stripHtml(waiting), "Nothing is sent until an owner approves the wording.");

    const both = renderAgents([rev()], { review: [rev({
      id: "00000000-0000-4000-8000-000000000102", body: "Hi {customer_first_name}, review us: {review_link}",
      variables: ["customer_first_name", "review_link"],
    })] });
    expect(both.review).toMatch(/data-testid="review-condition"[^>]*>Sent only after the visit is marked Completed in the calendar\./);
    has(stripHtml(both.review), "after a visit you marked completed"); lacks(both.reminder, 'data-testid="reminder-condition"');

    const staff = renderAgents([rev()], { staff: true }).reminder;
    has(stripHtml(staff), "Only an owner can see and change this wording.", "Only an owner can turn this on or off.");
    expect(staff).toMatch(/<button[^>]*role="switch"[^>]*disabled=""/);
    expect(staff).not.toMatch(/Approve this wording|Hi \{customer_first_name\}, see you/);
  });
});
