// agents.md G-19, G-20, approvals.md A-15: copy and form checks for templated agent kinds.
import { describe, expect, it } from "vitest";
import { TEMPLATE_VARIABLES } from "@zs/contracts";
import {
  CHANNEL_LABELS, currentRevisionOf, ENABLE_NEEDS_REVIEW_LINK, KIND_COPY, kindRunToast, kindState, NEEDS_APPROVAL_NOTE,
  readReviewLink, readTemplateForm, revisionState, timingSentence, toTemplateForm, unknownPlaceholders, UNAPPROVES_WARNING, VARIABLE_HELP,
} from "../src/lib/agents";
import { kindStatus, TEMPLATE_USER, templateRev } from "./dashboard-kit";

const form = (patch: Partial<ReturnType<typeof toTemplateForm>> = {}) => ({
  ...toTemplateForm("appointment_reminder", null), subject: "Your visit",
  body: "Hi {customer_first_name}, see you {booking_start_local}.", ...patch,
});

describe("templated kinds copy and wording form", () => {
  it("describes conditions, warnings, variables, revision/kind states, and run toasts (B-43, B-46)", () => {
    expect(KIND_COPY.review_request.description).toMatch(/after a visit you marked completed/);
    expect(KIND_COPY.review_request.description).not.toMatch(/after a visit,|after every visit/i);
    expect([KIND_COPY.review_request.condition, KIND_COPY.appointment_reminder.condition]).toEqual([
      "Sent only after the visit is marked Completed in the calendar. No-shows, cancelled and unmarked visits get none.", null]);
    for (const k of ["appointment_reminder", "review_request"] as const) {
      expect(KIND_COPY[k].title).toMatch(/\w/); for (const n of TEMPLATE_VARIABLES[k]) expect(VARIABLE_HELP[n]).toMatch(/\w/);
    }
    expect([CHANNEL_LABELS, timingSentence("appointment_reminder", 24), timingSentence("review_request", 1)])
      .toEqual([{ email: "Email", sms: "Text message" }, "24 hours before the appointment", "1 hour after the appointment"]);
    expect(UNAPPROVES_WARNING).toMatch(/un-approves.*until an owner approves/);
    expect(NEEDS_APPROVAL_NOTE).toMatch(/approv/); expect(ENABLE_NEEDS_REVIEW_LINK).toMatch(/review link/);

    const st = { approvalId: TEMPLATE_USER, standing: "approved" as const, expiresAt: "2026-11-19T12:00:00.000Z", sends: 0 };
    expect([revisionState(templateRev()), revisionState(templateRev({ standing: st, approved: true })),
      revisionState(templateRev({ standing: { ...st, standing: "expired" } })),
      revisionState(templateRev({ pendingApprovalId: TEMPLATE_USER })),
      currentRevisionOf({ revisions: [templateRev({ revision: 2 }), templateRev({ current: false })] })?.revision,
      currentRevisionOf({ revisions: [] })]).toEqual([
      { label: "Needs approval", tone: "warn" }, { label: "Approved", tone: "success" }, { label: "Approval ended", tone: "warn" },
      { label: "Waiting for approval", tone: "warn" }, 2, null]);
    const on = kindStatus("appointment_reminder", { settings: { ...kindStatus().settings, enabled: true }, canRun: true, blockedBy: null });
    expect([kindState(kindStatus(), templateRev()), kindState(on, templateRev({ approved: true })), kindState(on, templateRev()),
      kindState(on, null), kindState(on, undefined),
      kindState(kindStatus("appointment_reminder", { globalKilled: true, canRun: false, blockedBy: "global_killed" }),
        templateRev()).label])
      .toEqual([{ label: "Off", tone: "neutral" }, { label: "On", tone: "success" }, { label: "On, needs approval", tone: "warn" },
        { label: "On, needs approval", tone: "warn" }, { label: "On", tone: "success" }, "Paused by support"]);
    const run = { status: "completed" as const, stopReason: null, considered: 0, drafted: 0, skipped: 0 };
    expect([kindRunToast(run), kindRunToast({ ...run, considered: 3, drafted: 2, skipped: 1 }),
      kindRunToast({ ...run, status: "stopped", stopReason: "disabled" }),
      kindRunToast({ ...run, status: "stopped", stopReason: "daily_cap", considered: 4, drafted: 2, skipped: 1 })]).toEqual([
      "Run finished. Nothing to send right now.", "Run finished. Queued 2 messages, skipped 1.",
      "It sent nothing: the agent was turned off.", "Run stopped after queuing 2 messages: it reached the daily draft limit."]);
  });

  it("round-trips form defaults, clears sms subject, checks placeholders/lengths/timing, and validates review link", () => {
    expect([toTemplateForm("review_request", null),
      toTemplateForm("appointment_reminder", templateRev({ channel: "sms", subject: null, timingHours: 6 })),
      readTemplateForm("appointment_reminder", form(), 3)]).toEqual([
      { channel: "email", subject: "", body: "", timingHours: "24" },
      { channel: "sms", subject: "", body: "Hi {customer_first_name}", timingHours: "6" },
      { ok: true, request: { expectedRevision: 3, channel: "email", subject: "Your visit",
        body: "Hi {customer_first_name}, see you {booking_start_local}.", timingHours: 24 } }]);
    const sms = readTemplateForm("appointment_reminder", form({ channel: "sms", subject: "ignored" }), 0);
    expect([sms.ok && sms.request.subject,
      unknownPlaceholders("appointment_reminder", "Hi {customer_first_name} {review_link}", "{nope}"),
      unknownPlaceholders("review_request", "Hi {customer_first_name}, {review_link}")]).toEqual([null, ["review_link", "nope"], []]);
    const bad = readTemplateForm("appointment_reminder", form({ body: "Hi {first_name}, leave a review at {review_link}" }), 1);
    expect(!bad.ok && bad.errors.body).toBe("{first_name} and {review_link} are not variables for appointment reminders. " +
      "Use only {booking_link}, {booking_start_local}, {business_name} and {customer_first_name}.");
    const subj = readTemplateForm("review_request", form({ subject: "Thanks {name}", body: "{review_link}" }), 1);
    expect(!subj.ok && subj.errors.subject).toMatch(/^\{name\} is not a variable for review requests\./);
    const empty = readTemplateForm("appointment_reminder", form({ subject: " ", body: "", timingHours: "169" }), 1);
    expect(!empty.ok && empty.errors).toEqual({
      subject: "Add a subject for the email.", body: "Write the message.", timingHours: "A whole number of hours from 1 to 168.",
    });
    expect([readTemplateForm("review_request", form({ timingHours: "720", body: "{review_link}" }), 1).ok,
      readTemplateForm("review_request", form({ timingHours: "1.5", body: "{review_link}" }), 1).ok]).toEqual([true, false]);
    const long = readTemplateForm("appointment_reminder", form({ channel: "sms", body: `${"x".repeat(1100)} {booking_link}` }), 1);
    expect(!long.ok && long.errors.body).toBe("The message is too long once its variables are filled in. Shorten it.");
    expect([readReviewLink("https://g.page/r/halden/review"), readReviewLink("  "),
      readReviewLink("http://example.com"), readReviewLink("not a link").ok]).toEqual([
      { ok: true, reviewUrl: "https://g.page/r/halden/review" }, { ok: true, reviewUrl: undefined },
      { ok: false, message: "Enter a full link that starts with https://." }, false]);
  });
});
