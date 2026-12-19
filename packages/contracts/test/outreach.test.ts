import { describe, expect, it } from "vitest";
import * as C from "../src/index.js";
import { badAll, chk, paths } from "./helpers.js";

const id = "0b5f6f7e-1d6b-4a52-9b8a-0a7d5a1c9e11";
const camp = {
  name: "First", window: { start: "08:00", end: "10:30" }, mailboxIds: [id],
  steps: [{ subject: "Hello {{first_name}}", body: "Body", delayBusinessDays: 0 }, { body: "Follow up", delayBusinessDays: 3 }],
};

describe("outreach contracts (OS-1, OS-4, OS-5, OS-7)", () => {
  it("validates campaign defaults, windows, and every refusal path", () => {
    expect(C.createOutreachCampaignRequestSchema.parse(camp).dailyCapPerMailbox).toBeUndefined();
    chk(C.outreachWindowSchema, [{ start: "08:00", end: "08:30" }], [{ start: "8:00", end: "10:30" }, { start: "08:00", end: "24:00" }]);
    const s0 = camp.steps[0];
    for (const [label, change, path] of [
      ["no subject on step 1", { steps: [{ body: "B", delayBusinessDays: 0 }] }, "steps.0.subject"],
      ["delay on step 1", { steps: [{ subject: "S", body: "B", delayBusinessDays: 1 }] }, "steps.0.delayBusinessDays"],
      ["subject on step 2", { steps: [s0, { subject: "S", body: "B", delayBusinessDays: 2 }] }, "steps.1.subject"],
      ["no delay on step 2", { steps: [s0, { body: "B", delayBusinessDays: 0 }] }, "steps.1.delayBusinessDays"],
      ["delay over 30", { steps: [s0, { body: "B", delayBusinessDays: 31 }] }, "steps.1.delayBusinessDays"],
      ["newline in subject", { steps: [{ subject: "A\nB", body: "B", delayBusinessDays: 0 }] }, "steps.0.subject"],
      ["subject over 150", { steps: [{ subject: "a".repeat(151), body: "B", delayBusinessDays: 0 }] }, "steps.0.subject"],
      ["empty body", { steps: [{ subject: "S", body: "", delayBusinessDays: 0 }] }, "steps.0.body"],
      ["six steps", { steps: [s0, ...Array.from({ length: 5 }, () => ({ body: "B", delayBusinessDays: 1 }))] }, "steps"],
      ["window <30m", { window: { start: "08:00", end: "08:20" } }, "window.end"],
      ["inverted window", { window: { start: "10:00", end: "09:00" } }, "window.end"],
      ["cap 0", { dailyCapPerMailbox: 0 }, "dailyCapPerMailbox"],
      ["cap 51", { dailyCapPerMailbox: 51 }, "dailyCapPerMailbox"],
      ["no mailbox", { mailboxIds: [] }, "mailboxIds"],
      ["duplicate mailbox", { mailboxIds: [id, id] }, "mailboxIds"],
      ["six mailboxes", { mailboxIds: Array.from({ length: 6 }, (_, n) => `0b5f6f7e-1d6b-4a52-9b8a-0a7d5a1c9e0${n}`) }, "mailboxIds"],
      ["name over 120", { name: "n".repeat(121) }, "name"],
    ] as const) expect(paths(C.createOutreachCampaignRequestSchema, { ...camp, ...change }), label).toContain(path);
  });
  it("validates imports, openers, legacy records, owner permission, prefix, and error codes", () => {
    const row = { email: "a@b.example", firstName: "A", company: "B" };
    chk(C.importOutreachProspectsRequestSchema, [
      { prospects: [{ ...row, email: "not an email" }] }, { prospects: [row] },
      { prospects: [{ ...row, excluded: true, opener: "two\nlines" }, { ...row, opener: "x".repeat(300) }] },
      ...["Read your post on boilers.", "x", "x".repeat(300), ` ${"x".repeat(300)} `, "", "   ", "Loved {{company}}", "tab\there"]
        .map((opener) => ({ prospects: [{ ...row, opener }] })),
    ], [
      { prospects: [] }, { prospects: Array.from({ length: 501 }, () => row) },
      ...["x".repeat(301), "x".repeat(1201), "two\nlines", "two\rlines", "crlf\r\n", 5, null]
        .map((opener) => ({ prospects: [{ ...row, opener }] })),
    ]);
    expect(paths(C.importOutreachProspectsRequestSchema, { prospects: [{ ...row, opener: "two\nlines" }] }))
      .toEqual(["prospects.0.opener"]);
    expect(C.OUTREACH_VARIABLES).toEqual(["first_name", "company", "industry", "opener"]);
    const stored = { id, campaignId: id, mailboxId: id, email: "a@b.example", firstName: "A", lastName: null, company: "B",
      industry: null, website: null, status: "stopped", nextStep: null, nextDueOn: null, stoppedAt: null,
      createdAt: "2026-11-09T10:00:00.000Z", updatedAt: "2026-11-09T10:00:00.000Z" };
    expect([C.outreachProspectRecordSchema.parse(stored).opener, C.outreachProspectRecordSchema.parse({ ...stored, opener: "Hi" }).opener])
      .toEqual([null, "Hi"]);
    expect(C.permissionSchema.options).toContain("outreach");
    expect(C.ROLE_PERMISSIONS.owner).toContain("outreach");
    expect(C.ROLE_PERMISSIONS.staff).not.toContain("outreach");
    badAll(C.idempotencyKeySchema, ["outreach:bounce:1", "OUTREACH:x"]);
    for (const code of ["invalid_email", "role_address", "missing_field", "hard_suppressed", "suppressed", "consent_denied", "duplicate",
      "mailbox_not_in_campaign", "render_too_long", "campaign_not_activatable", "campaign_changed", "no_prospects", "mailbox_unavailable",
      "time_zone_missing", "postal_address_missing", "postal_address_placeholder", "template_placeholder", "campaign_active",
      "unknown_variable"]) expect(C.OUTREACH_ERROR_CODES).toContain(code);
  });
});
