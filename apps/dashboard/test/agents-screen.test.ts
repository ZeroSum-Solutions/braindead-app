// UI audit U3, agents.md G-1..G-20, approvals.md A-10..A-15, connections.md C-1..C-5: Agents & Connections screens/copy.
import { createElement as h } from "react";
import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_FOLLOW_UP_SETTINGS, followUpSkipReasonSchema, followUpStopReasonSchema, TEMPLATE_VARIABLES,
  type AgentKindStatus, type FollowUpStatus, type TemplateRevision, type TemplateState, type TemplatedKind,
} from "@zs/contracts";
import { agentActorId as coreAgentActorId } from "@zs/core";
import { ConnectionsView } from "../src/components/account/connections-view";
import { AgentsView, runCounts, runToast } from "../src/components/agents/agents-view";
import { actorName, AGENT_AUTHOR } from "../src/components/inbox/inbox-view";
import { agentActorId } from "../src/lib/agent-actor";
import {
  agentState, blockedSentence, CHANNEL_LABELS, companyCostLine, costLine, currentRevisionOf, dollars, ENABLE_NEEDS_REVIEW_LINK,
  KIND_COPY, kindRunToast, kindState, minuteLabel, NEEDS_APPROVAL_NOTE, quietHoursLabel, readReviewLink,
  readSettingsForm, readTemplateForm, revisionState, SKIP_REASONS, STOP_REASONS, timeToMinute, timeZoneChoices,
  timingSentence, toSettingsForm, toTemplateForm, UNAPPROVES_WARNING, unknownPlaceholders, VARIABLE_HELP, zoneName,
} from "../src/lib/agents";
import type { ResourceSummary } from "../src/lib/api";
import { DEMO_AGENT_ACTOR_ID, DEMO_TENANT_ID } from "../src/lib/api/demo/seed";
import { singleFlight } from "../src/lib/single-flight";
import {
  AGENT_ID, btnAttrs, followUpStatus as fu, has, kindStatus as ks, lacks, lacksRe, matches, renderData, stripHtml,
  TEMPLATE_USER, templateRev as tr,
} from "./dashboard-kit";
import { keys } from "./helpers/render";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push() {}, replace() {} }), usePathname: () => "/agents", useSearchParams: () => new URLSearchParams(),
}));
const killed = { at: "2026-10-20T12:00:00.000Z", by: AGENT_ID, note: null };
const renderAgents = (next: FollowUpStatus, staff = false) => renderData(h(AgentsView), [[keys.followUp, next]], { staff });
const rev = (patch: Partial<TemplateRevision> = {}) => tr({
  revision: 2, subject: "See you soon at {business_name}", body: "Hi {customer_first_name}, see you {booking_start_local}.",
  variables: ["booking_start_local", "business_name", "customer_first_name"], ...patch,
});
const tpl = (agentKind: TemplatedKind, revisions: TemplateRevision[]): TemplateState => ({
  agentKind, templateId: "00000000-0000-4000-8000-0000000000a1", purpose: agentKind === "review_request" ? "marketing" : "transactional",
  variables: [...TEMPLATE_VARIABLES[agentKind]], currentRevision: revisions.find((i) => i.current)?.revision ?? 0, revisions,
});
const cardOf = (html: string, kind: TemplatedKind) => {
  const start = html.indexOf(`data-testid="kind-${kind}"`); expect(start, `${kind} card`).toBeGreaterThan(-1);
  return html.slice(start, html.indexOf("</section>", start));
};
const renderKinds = (reminder: TemplateRevision[], opts: { staff?: boolean; reminderStatus?: AgentKindStatus;
  review?: TemplateRevision[] } = {}) => {
  const html = renderData(h(AgentsView), [
    [keys.followUp, fu()], [keys.agentKind("appointment_reminder"), opts.reminderStatus ?? ks("appointment_reminder")],
    [keys.agentKind("review_request"), ks("review_request")],
    [keys.template("appointment_reminder"), tpl("appointment_reminder", reminder)],
    [keys.template("review_request"), tpl("review_request", opts.review ?? [])],
  ], { staff: opts.staff ?? false });
  return { reminder: cardOf(html, "appointment_reminder"), review: cardOf(html, "review_request") };
};
const tForm = (patch: Partial<ReturnType<typeof toTemplateForm>> = {}) => ({
  ...toTemplateForm("appointment_reminder", null), subject: "Your visit",
  body: "Hi {customer_first_name}, see you {booking_start_local}.", ...patch,
});

describe("agents & connections screens, copy, forms, and actor ID", () => {
  it("singleFlight, follow-up/templated screens, staff locks, and Connections screen", async () => {
    let calls = 0, finish = () => undefined as void;
    const guard = singleFlight(), task = () => new Promise<void>((r) => { calls += 1; finish = r; });
    expect([guard(task), guard(task), calls]).toEqual([true, false, 1]);
    finish(); await Promise.resolve(); await Promise.resolve();
    const failing = singleFlight();
    expect([guard(task), calls, failing(() => Promise.reject(new Error("offline")))]).toEqual([true, 2, true]);
    await new Promise((r) => setTimeout(r, 0));
    expect(failing(() => Promise.resolve())).toBe(true);

    const on = renderAgents(fu()), paused = fu({ globalKilled: true, canDraft: false, blockedBy: "global_killed" });
    const pt = stripHtml(renderAgents(paused));
    const offStatus = fu({ settings: { ...fu().settings, enabled: false }, canDraft: false, blockedBy: "disabled" });
    const off = renderAgents(offStatus), quiet = renderAgents(fu({ canDraft: false, blockedBy: "quiet_hours" }));
    const longStop = fu({ killed: { ...killed, note: "x".repeat(400) }, canDraft: false, blockedBy: "tenant_killed" });
    const longHtml = renderAgents(longStop), stopped = fu({ killed, canDraft: false, blockedBy: "tenant_killed" });
    expect(zoneName("Europe/Kiev")).toBe("Eastern European Time (Kiev)"); // Not the Moscow time of 1970.
    expect([zoneName("America/New_York"), zoneName("UTC"),
      quietHoursLabel({ quietStartMinute: 1260, quietEndMinute: 480, timeZone: "America/New_York" }),
      agentState(paused), agentState(fu(), { runnable: false }), blockedSentence(fu(), { runnable: false }),
      agentState(offStatus, { runnable: false }).label, agentState(longStop), blockedSentence(longStop), STOP_REASONS.tenant_killed])
      .toEqual(["Eastern Time (New York)", "UTC", "9:00 PM to 8:00 AM, Eastern Time (New York)",
        { label: "Paused by support", tone: "warn" }, { label: "Can't draft yet", tone: "warn" },
        "No writing service is connected yet, so it drafts nothing.", "Off",
        { label: "Stopped", tone: "warn" }, "It is stopped. Nothing is drafted until an owner resumes it.", "the team stopped the agent"]);
    has(on, '<option value="America/New_York" selected="">Eastern Time (New York)</option>'); lacks(on, "America/New York");
    matches(on, /<fieldset[^>]*><legend[^>]*>Per customer<\/legend>.*Drafts at most.*Within this many hours.*<\/fieldset>/);
    lacksRe(btnAttrs(on, "Stop the agent")!, /disabled=""/); lacksRe(btnAttrs(on, "Run now")!, /disabled=""/);
    has(pt, "Paused by support", "Why it can't draft right now: Support paused it. Nothing is drafted until support turns it back on.");
    lacksRe(pt, /It can draft now|>On</);
    for (const w of [pt, blockedSentence(paused)!, STOP_REASONS.global_killed]) lacksRe(w, /every business|all businesses|this service/i);
    lacksRe(btnAttrs(off, "Stop the agent")!, /disabled=""/); matches(btnAttrs(off, "Stop the agent")!, /aria-describedby="stop-help"/);
    matches(btnAttrs(off, "Run now")!, /disabled=""/, /aria-describedby="run-reason"/);
    has(stripHtml(off), "Run now works when the agent can draft. See why above.");
    lacksRe(btnAttrs(quiet, "Stop the agent")!, /disabled=""/); matches(btnAttrs(quiet, "Run now")!, /disabled=""/);
    matches(longHtml, /<q [^>]*class="[^"]*line-clamp-3[^"]*"/); has(longHtml, "Show the whole note");
    const shortStop = fu({ killed: { ...killed, note: "Back Monday" }, canDraft: false, blockedBy: "tenant_killed" });
    lacks(renderAgents(shortStop), "Show the whole note");
    lacksRe(btnAttrs(renderAgents(stopped, true), "Resume")!, /bg-primary/);
    matches(btnAttrs(renderAgents(stopped, false), "Resume")!, /bg-primary/);

    const res: ResourceSummary[] = [
      { id: "0b7e5c1a-9d2f-4a3b-8c6d-1e2f3a4b5c61", name: "Front desk", timeZone: "America/New_York", slotLengthMinutes: 30 },
      { id: "0b7e5c1a-9d2f-4a3b-8c6d-1e2f3a4b5c62", name: "Studio", timeZone: "America/New_York", slotLengthMinutes: 30 },
    ];
    const conn = stripHtml(renderData(h(ConnectionsView),
      [[keys.resources, res], [keys.calendarConnections, []], [keys.calendarPending, null]]));
    has(conn, "Connect Google Calendar and Shopify here.");
    lacksRe(conn,
      /Fix anything marked here|The other accounts can't be changed here yet\.|You can't change this here yet\.|Instagram|go live/);
    for (const live of [true, false]) {
      const html = renderData(h(ConnectionsView), [[keys.managedConnections, []], [keys.managedPending, null]], { live });
      if (live) has(html, 'data-testid="shopify-card"');
      lacksRe(html, /other-accounts-title|data-testid="sample-badge"/);
      lacksRe(stripHtml(html), /Other accounts|sample data|Instagram|Stripe|Google Business|Domain|can't be changed here yet/i);
    }

    const empty = renderKinds([]), onRem = ks("appointment_reminder", {
      settings: { ...ks("appointment_reminder").settings, enabled: true }, revision: 1, canRun: true, blockedBy: null,
    });
    has(stripHtml(empty.reminder), "Appointment reminders", "No wording yet.", NEEDS_APPROVAL_NOTE);
    has(empty.reminder, "Save new wording", ...TEMPLATE_VARIABLES.appointment_reminder.map((v) => `{${v}}`));
    lacksRe(empty.reminder, /\{review_link\}|id="review-link"/);
    has(empty.review, "{review_link}", 'type="url"'); lacks(empty.review, "{booking_link}");
    matches(empty.reminder, /<label[^>]*for="reminder-body"[^>]*>Message<\/label>/,
      /<label[^>]*for="reminder-timing"[^>]*>Hours before the appointment<\/label>/,
      /<button[^>]*role="switch"[^>]*aria-checked="false"[^>]*id="reminder-enabled"/);
    matches(empty.review, /<label[^>]*for="review-link"[^>]*>Review link<\/label>/);
    const unapproved = renderKinds([rev()]).reminder;
    matches(unapproved, /data-testid="reminder-approval"[^>]*>Needs approval</);
    has(stripHtml(unapproved), "See you soon at {business_name}", "Hi {customer_first_name}, see you {booking_start_local}.",
      "24 hours before the appointment", "Revision 2");
    lacksRe(btnAttrs(unapproved, "Approve this wording")!, /disabled=""/);
    matches(btnAttrs(unapproved, "Write new wording")!, /aria-expanded="false"/); lacks(unapproved, "Save new wording");
    const standing = { approvalId: TEMPLATE_USER, standing: "approved" as const, expiresAt: "2026-11-19T12:00:00.000Z", sends: 3 };
    const approved = renderKinds([rev({ approved: true, standing })], { reminderStatus: onRem }).reminder;
    matches(approved, /data-testid="reminder-approval"[^>]*>Approved</, /data-testid="reminder-state"[^>]*>On</);
    expect(btnAttrs(approved, "Approve this wording")).toBeNull();
    has(stripHtml(approved), UNAPPROVES_WARNING); matches(stripHtml(approved), /Approved until .*Used for 3 messages so far\./);
    const waiting = renderKinds([rev()], { reminderStatus: onRem }).reminder;
    matches(waiting, /data-testid="reminder-state"[^>]*>On, needs approval</);
    has(stripHtml(waiting), "Nothing is sent until an owner approves the wording.");
    const both = renderKinds([rev()], { review: [rev({
      id: "00000000-0000-4000-8000-000000000102", body: "Hi {customer_first_name}, review us: {review_link}",
      variables: ["customer_first_name", "review_link"],
    })] });
    matches(both.review, /data-testid="review-condition"[^>]*>Sent only after the visit is marked Completed in the calendar\./);
    has(stripHtml(both.review), "after a visit you marked completed"); lacks(both.reminder, 'data-testid="reminder-condition"');
    const staff = renderKinds([rev()], { staff: true }).reminder;
    has(stripHtml(staff), "Only an owner can see and change this wording.", "Only an owner can turn this on or off.");
    matches(staff, /<button[^>]*role="switch"[^>]*disabled=""/); lacksRe(staff, /Approve this wording|Hi \{customer_first_name\}, see you/);
  });

  it("words follow-up & templated copy/forms, Inbox authors, and agentActorId parity (G-1, G-15, B-43, B-46)", async () => {
    for (const r of followUpStopReasonSchema.options) expect(STOP_REASONS[r]).toMatch(/\w/);
    for (const r of followUpSkipReasonSchema.options) expect(SKIP_REASONS[r]).toMatch(/\w/);
    for (const k of ["appointment_reminder", "review_request"] as const) {
      expect(KIND_COPY[k].title).toMatch(/\w/); for (const n of TEMPLATE_VARIABLES[k]) expect(VARIABLE_HELP[n]).toMatch(/\w/);
    }
    matches(KIND_COPY.review_request.description, /after a visit you marked completed/);
    lacksRe(KIND_COPY.review_request.description, /after a visit,|after every visit/i);
    matches(UNAPPROVES_WARNING, /un-approves.*until an owner approves/);
    matches(NEEDS_APPROVAL_NOTE, /approv/); matches(ENABLE_NEEDS_REVIEW_LINK, /review link/);
    const other = "9a1b3c5d-7e9f-4a1b-8c2d-000000000009", an = actorName, rf = readTemplateForm, kt = kindRunToast;
    const bs = blockedSentence, as = agentState, rs = revisionState, kd = kindState;
    const offS = fu({ settings: { ...fu().settings, enabled: false }, canDraft: false, blockedBy: "disabled" });
    const settings = { ...DEFAULT_FOLLOW_UP_SETTINGS, quietStartMinute: 1290, timeZone: "Europe/Berlin" }, form = toSettingsForm(settings);
    const badS = readSettingsForm({ ...toSettingsForm(DEFAULT_FOLLOW_UP_SETTINGS), maxDraftsPerDay: "0", maxDraftsPerContact: "11",
      contactWindowHours: "1.5", waitHours: "", lookbackDays: "91", quietStart: "", quietEnd: "25:00", timeZone: "Mars/Base" });
    const zones = timeZoneChoices("America/New_York");
    const st = { approvalId: TEMPLATE_USER, standing: "approved" as const, expiresAt: "2026-11-19T12:00:00.000Z", sends: 0 };
    const on = ks("appointment_reminder", { settings: { ...ks().settings, enabled: true }, canRun: true, blockedBy: null });
    const run = { status: "completed" as const, stopReason: null, considered: 0, drafted: 0, skipped: 0 };
    const sms = rf("appointment_reminder", tForm({ channel: "sms", subject: "ignored" }), 0);
    const bad = rf("appointment_reminder", tForm({ body: "Hi {first_name}, leave a review at {review_link}" }), 1);
    const subj = rf("review_request", tForm({ subject: "Thanks {name}", body: "{review_link}" }), 1);
    const empty = rf("appointment_reminder", tForm({ subject: " ", body: "", timingHours: "169" }), 1);
    const long = rf("appointment_reminder", tForm({ channel: "sms", body: `${"x".repeat(1100)} {booking_link}` }), 1);
    expect(form).toMatchObject({ quietStart: "21:30", quietEnd: "08:00", maxDraftsPerDay: "10" });
    expect([
      as(fu()), as(fu({ canDraft: false, blockedBy: "quiet_hours" })).label, as(offS).label,
      as(fu({ killed, canDraft: false, blockedBy: "tenant_killed" })).label,
      as(fu({ killed, globalKilled: true, canDraft: false, blockedBy: "global_killed" })).label,
      bs(fu()), bs(fu({ canDraft: false, blockedBy: "quiet_hours" })),
      quietHoursLabel({ quietStartMinute: 600, quietEndMinute: 600, timeZone: "UTC" }), [0, 59, 720, 1439, 1440].map(minuteLabel),
      [0, 1, 87, 10_000, 10_001, 250_000, 1_000_000, 12_340_000].map(dollars), costLine(fu()),
      costLine(fu({ costSpentMicros: 800_000, costWarning: true })),
      bs(fu({ canDraft: false, blockedBy: "cost_cap", costSpentMicros: 1_000_000 })),
      runCounts({ considered: 0, drafted: 0, skipped: 0 }), runCounts({ considered: 3, drafted: 1, skipped: 2 }),
      runCounts({ considered: 2, drafted: 2, skipped: 0 }),
      runToast({ status: "running", stopReason: null, considered: 0, drafted: 0, skipped: 0 }),
      an({ userId: AGENT_ID, email: "mara@haldenrowe.example" }, AGENT_ID), an({ userId: AGENT_ID, email: null }, AGENT_ID),
      an({ userId: other, email: null }, AGENT_ID), an({ userId: AGENT_ID, email: null }, null), an(null, AGENT_ID),
      an({ userId: TEMPLATE_USER, email: "viewer@example.test" }, AGENT_ID, TEMPLATE_USER),
      an({ userId: TEMPLATE_USER, email: null }, null, TEMPLATE_USER),
      an({ userId: AGENT_ID, email: "mara@haldenrowe.example" }, AGENT_ID, TEMPLATE_USER),
      an({ userId: AGENT_ID, email: null }, AGENT_ID, TEMPLATE_USER), an(null, AGENT_ID, TEMPLATE_USER),
      readSettingsForm(form), !badS.ok && badS.fields.sort(), timeToMinute("00:00"), timeToMinute("23:59"), timeToMinute("9:00"),
      zones[0], zones.includes("America/New_York"), zones.every((z) => z === "UTC" || z.includes("/")),
      KIND_COPY.review_request.condition, KIND_COPY.appointment_reminder.condition, CHANNEL_LABELS,
      timingSentence("appointment_reminder", 24), timingSentence("review_request", 1),
      rs(tr()), rs(tr({ standing: st, approved: true })), rs(tr({ standing: { ...st, standing: "expired" } })),
      rs(tr({ pendingApprovalId: TEMPLATE_USER })),
      currentRevisionOf({ revisions: [tr({ revision: 2 }), tr({ current: false })] })?.revision, currentRevisionOf({ revisions: [] }),
      kd(ks(), tr()), kd(on, tr({ approved: true })), kd(on, tr()), kd(on, null), kd(on, undefined),
      kd(ks("appointment_reminder", { globalKilled: true, canRun: false, blockedBy: "global_killed" }), tr()).label,
      kt(run), kt({ ...run, considered: 3, drafted: 2, skipped: 1 }), kt({ ...run, status: "stopped", stopReason: "disabled" }),
      kt({ ...run, status: "stopped", stopReason: "daily_cap", considered: 4, drafted: 2, skipped: 1 }),
      toTemplateForm("review_request", null), toTemplateForm("appointment_reminder", tr({ channel: "sms", subject: null, timingHours: 6 })),
      rf("appointment_reminder", tForm(), 3), sms.ok && sms.request.subject,
      unknownPlaceholders("appointment_reminder", "Hi {customer_first_name} {review_link}", "{nope}"),
      unknownPlaceholders("review_request", "Hi {customer_first_name}, {review_link}"), !bad.ok && bad.errors.body,
      !empty.ok && empty.errors, rf("review_request", tForm({ timingHours: "720", body: "{review_link}" }), 1).ok,
      rf("review_request", tForm({ timingHours: "1.5", body: "{review_link}" }), 1).ok, !long.ok && long.errors.body,
      readReviewLink("https://g.page/r/halden/review"), readReviewLink("  "), readReviewLink("http://example.com"),
      readReviewLink("not a link").ok,
    ]).toEqual([
      { label: "On", tone: "success" }, "On, waiting", "Off", "Stopped", "Paused by support", null,
      "It is quiet hours (9:00 PM to 8:00 AM, Eastern Time (New York)). It drafts again when they end.", "No quiet hours",
      ["12:00 AM", "12:59 AM", "12:00 PM", "11:59 PM", "12:00 AM"], ["$0.00", "$0.01", "$0.01", "$0.01", "$0.02", "$0.25", "$1.00", "$12.34"],
      { text: "Writing service cost in the last 24 hours: $0.00 of $1.00.", warning: false },
      { text: "Writing service cost in the last 24 hours: $0.80 of $1.00. That is 80% of the limit or more.", warning: true },
      "The writing service cost $1.00 in the last 24 hours, its daily limit of $1.00. It drafts again as that cost drops.",
      "Nothing to follow up.", "Drafted 1 follow-up, skipped 2.", "Drafted 2 follow-ups, skipped 0.",
      "This run is not finished yet. It goes on by itself, and its drafts will wait in the Inbox.",
      "mara@haldenrowe.example", AGENT_AUTHOR, "a former team member", "a former team member", "a former team member",
      "you", "you", "mara@haldenrowe.example", AGENT_AUTHOR, "a former team member",
      { ok: true, settings }, ["contactWindowHours", "lookbackDays", "maxDraftsPerContact", "maxDraftsPerDay",
        "quietEnd", "quietStart", "timeZone", "waitHours"], 0, 1439, Number.NaN, "UTC", true, true,
      "Sent only after the visit is marked Completed in the calendar. No-shows, cancelled and unmarked visits get none.", null,
      { email: "Email", sms: "Text message" }, "24 hours before the appointment", "1 hour after the appointment",
      { label: "Needs approval", tone: "warn" }, { label: "Approved", tone: "success" }, { label: "Approval ended", tone: "warn" },
      { label: "Waiting for approval", tone: "warn" }, 2, null, { label: "Off", tone: "neutral" }, { label: "On", tone: "success" },
      { label: "On, needs approval", tone: "warn" }, { label: "On, needs approval", tone: "warn" }, { label: "On", tone: "success" },
      "Paused by support", "Run finished. Nothing to send right now.", "Run finished. Queued 2 messages, skipped 1.",
      "It sent nothing: the agent was turned off.", "Run stopped after queuing 2 messages: it reached the daily draft limit.",
      { channel: "email", subject: "", body: "", timingHours: "24" },
      { channel: "sms", subject: "", body: "Hi {customer_first_name}", timingHours: "6" },
      { ok: true, request: { expectedRevision: 3, channel: "email", subject: "Your visit",
        body: "Hi {customer_first_name}, see you {booking_start_local}.", timingHours: 24 } }, null, ["review_link", "nope"], [],
      "{first_name} and {review_link} are not variables for appointment reminders. " +
        "Use only {booking_link}, {booking_start_local}, {business_name} and {customer_first_name}.",
      { subject: "Add a subject for the email.", body: "Write the message.", timingHours: "A whole number of hours from 1 to 168." },
      true, false, "The message is too long once its variables are filled in. Shorten it.",
      { ok: true, reviewUrl: "https://g.page/r/halden/review" }, { ok: true, reviewUrl: undefined },
      { ok: false, message: "Enter a full link that starts with https://." }, false,
    ]);
    const budget = (spentMicros: number, warning = false) => ({ companyBudget: { spentMicros, capMicros: 3_000_000, warning } });
    const full = { canDraft: false, blockedBy: "company_budget" as const };
    expect([companyCostLine(fu()), companyCostLine(fu(budget(870))), companyCostLine(fu(budget(2_400_000, true))),
      bs(fu({ ...full, ...budget(3_000_000, true) })), bs(fu(full)), kindRunToast({ ...run, status: "stopped", stopReason: "company_budget" })]).toEqual([
      null, { text: "Your agents and website tasks together, last 24 hours: $0.01 of the company's daily limit of $3.00.", warning: false },
      { text: "Your agents and website tasks together, last 24 hours: $2.40 of the company's daily limit of $3.00. That is 80% of the limit or more.", warning: true },
      "Your agents and website tasks together used the company's daily limit of $3.00. It drafts again as that cost drops.",
      "Your agents and website tasks together used the company's daily limit. It drafts again as that cost drops.",
      "It sent nothing: your agents and website tasks together reached the company's daily limit.",
    ]);
    const locked = fu({ canDraft: false, blockedBy: "cost_cap", companyBudget: { spentMicros: 0, capMicros: 0, warning: false } });
    expect([bs(locked), companyCostLine(locked)]).toEqual(["Your business is read-only until billing is fixed. Open Account, then Plan.", null]);
    const noPlan = fu({ canDraft: false, blockedBy: "cost_cap", costCapMicros: 0, companyBudget: { spentMicros: 0, capMicros: 50_000, warning: false } });
    expect(bs(noPlan)).toBe("It has no budget for the writing service, so it drafts nothing. AI drafts need a plan, and the agent's own daily limit must be above zero.");
    const shown = renderAgents(fu(budget(2_400_000, true)));
    expect([stripHtml(shown).includes("Your agents and website tasks together, last 24 hours: $2.40 of the company's daily limit of $3.00."), renderAgents(fu()).includes("company-cost")])
      .toEqual([true, false]);
    matches(bs(fu({ canDraft: false, blockedBy: "daily_cap" }))!, /^It drafted 10 follow-ups in the last 24 hours/);
    expect(!subj.ok && subj.errors.subject).toMatch(/^\{name\} is not a variable for review requests\./);
    for (const t of [DEMO_TENANT_ID, "00000000-0000-4000-8000-000000000001", "f47ac10b-58cc-4372-a567-0e02b2c3d479"]) {
      expect(await agentActorId(t), t).toBe(coreAgentActorId(t));
    }
    expect([await agentActorId(DEMO_TENANT_ID), await agentActorId(DEMO_TENANT_ID, null)]).toEqual([DEMO_AGENT_ACTOR_ID, null]);
  });
});
