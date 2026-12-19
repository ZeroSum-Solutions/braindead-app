import { expect, test, type Page } from "@playwright/test";
import { actAs, btn, expectGone, expectTids, openPage, region, shot, statusText, tid, writes } from "./helpers";

// agents.md G-14, G-19, G-20, approvals.md A-15 on the demo adapter.
const reminders = (p: Page) => region(p, /^Appointment reminders$/);
const reviews = (p: Page) => region(p, /^Review requests$/);
const tmplWrites = async (p: Page) =>
  (await writes(p)).filter((w) => w.operation.startsWith("template.") || w.operation.startsWith("agent.kind."));
const openAgents = async (p: Page) => {
  await p.clock.setFixedTime(new Date("2026-10-21T19:00:00.000Z"));
  await openPage(p, "/agents", "Agents");
};

test("write wording, approve it, turn it on, and new wording needs approval again", async ({ page }, info) => {
  await openAgents(page);
  const card = reminders(page);
  await expectTids(card, { "reminder-state": "Off", "reminder-none": "No wording yet. Write the message it sends below." });
  await expect(tid(card, "reminder-variables")).toContainText("{customer_first_name} the customer's first name");
  await expect(tid(card, "reminder-variables")).not.toContainText("{review_link}");

  await card.getByLabel("Subject").fill("Your visit to {business_name}");
  const msg = card.getByLabel("Message");
  await msg.fill("Hi {first_name}, see you {booking_start_local}.");
  await btn(card, "Save new wording").click();
  await expect(card.getByRole("alert")).toHaveText("Some of the wording needs another look.");
  await expect(msg).toHaveAttribute("aria-invalid", "true");
  await expect(msg).toBeFocused();
  await expect(msg).toHaveAccessibleDescription(/^\{first_name\} is not a variable for appointment reminders\. Use only \{booking_link\}/);
  expect(await tmplWrites(page)).toEqual([]);

  const body = "Hi {customer_first_name}, see you {booking_start_local}. To change it: {booking_link}";
  await msg.fill(body);
  await card.getByLabel("Hours before the appointment").fill("6");
  await btn(card, "Save new wording").click();
  await expect(statusText(page, "New wording saved as revision 1. Nothing is sent until an owner approves it.")).toBeVisible();
  await expectTids(card, { "reminder-approval": "Needs approval", "reminder-body": body });
  await expect(tid(card, "reminder-current")).toContainText("Email, 6 hours before the appointment");
  await expect(card.getByRole("heading", { name: "Current wording" })).toBeFocused();

  await btn(card, "Approve this wording").click();
  await expect(statusText(page, "Wording approved. It may be sent for the next 30 days.")).toBeVisible();
  await expect(tid(card, "reminder-approval")).toHaveText("Approved");
  await expect(tid(card, "reminder-approved-note")).toContainText("Used for 0 messages so far.");
  await expectGone(btn(card, "Approve this wording"));

  const enabled = card.getByRole("switch", { name: "Send appointment reminders" });
  await enabled.click();
  await expect(statusText(page, /^Appointment reminders turned on\.$/)).toBeVisible();
  await expect(enabled).toHaveAttribute("aria-checked", "true");
  await expect(tid(card, "reminder-state")).toHaveText("On");
  await shot(page, "25-agent-templates", info.project.name);

  const write = btn(card, "Write new wording");
  await expect(write).toHaveAccessibleDescription(/^Saving new wording un-approves sends/);
  await write.click();
  await expect(tid(card, "reminder-unapproves")).toContainText("nothing is sent until an owner approves the new wording");
  await expect(msg).toHaveValue(body);
  await msg.fill("Hi {customer_first_name}, a reminder: {business_name} on {booking_start_local}.");
  await btn(card, "Save new wording").click();
  await expect(statusText(page, "New wording saved as revision 2. Nothing is sent until an owner approves it.")).toBeVisible();
  await expectTids(card, { "reminder-approval": "Needs approval", "reminder-state": "On, needs approval" });
  await expect(card.getByText("Nothing is sent until an owner approves the wording.")).toBeVisible();
  await expect(btn(card, "Approve this wording")).toBeEnabled();

  const log = await tmplWrites(page);
  expect(log.map((e) => [e.operation, e.outcome])).toEqual([
    ["template.revision.create", "applied"], ["template.approve", "applied"],
    ["agent.kind.settings.update", "applied"], ["template.revision.create", "applied"],
  ]);
  expect(log.map((e) => (e.payload as { expectedRevision?: number }).expectedRevision)).toEqual([0, undefined, 0, 1]);
  expect(log[1]!.payload).toMatchObject({
    agentKind: "appointment_reminder", revision: 1, contentDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
  });
  expect(new Set(log.map((e) => e.idempotencyKey)).size).toBe(4);
});

test("review requests need a review link before they turn on, as the server says", async ({ page }) => {
  await openAgents(page);
  const card = reviews(page);
  const enabled = card.getByRole("switch", { name: "Send review requests" });
  await enabled.click();
  await expect(tid(card, "review-settings-problem"))
    .toHaveText("Review requests need your review link. Add it below and save it, then turn them on.");
  await expect(enabled).toHaveAttribute("aria-checked", "false");
  const link = card.getByLabel("Review link");
  await link.fill("http://example.com/review");
  await btn(card, "Save review link").click();
  await expect(link).toHaveAccessibleDescription("Enter a full link that starts with https://.");
  await link.fill("https://g.page/r/halden-rowe/review");
  await btn(card, "Save review link").click();
  await expect(statusText(page, "Review link saved.")).toBeVisible();
  await enabled.click();
  await expect(enabled).toHaveAttribute("aria-checked", "true");
  await expect(tid(card, "review-state")).toHaveText("On, needs approval");
  await expectGone(tid(card, "review-settings-problem"));
  const saves = (await tmplWrites(page)).filter((e) => e.operation === "agent.kind.settings.update");
  expect(saves.map((e) => e.outcome)).toEqual(["rejected", "applied", "applied"]);
  expect(saves[2]!.payload).toMatchObject({ enabled: true, config: { reviewUrl: "https://g.page/r/halden-rowe/review" } });
});

test("Suggest wording fills the form, and goes away on a server without suggestions", async ({ page }) => {
  await openAgents(page);
  const card = reviews(page);
  await btn(card, "Suggest wording").click();
  await expect(card.getByLabel("Subject")).toHaveValue("How was your visit to {business_name}?");
  await expect(card.getByLabel("Message")).toHaveValue(/\{review_link\}/);
  expect((await tmplWrites(page)).map((e) => e.operation)).toEqual(["template.suggest"]);
  await page.evaluate(() => window.__zsDemo!.setTemplateSuggestions(false));
  await btn(card, "Suggest wording").click();
  await expectGone(btn(card, "Suggest wording"), card.getByRole("alert"));
});

test("staff see the switches but not the wording, and cannot change either", async ({ page }) => {
  await openAgents(page);
  await actAs(page, "staff");
  const card = reminders(page);
  await expect(tid(card, "reminder-owner-only")).toHaveText("Only an owner can see and change this wording.");
  const enabled = card.getByRole("switch", { name: "Send appointment reminders" });
  await expect(enabled).toBeDisabled();
  await expect(enabled).toHaveAccessibleDescription(/Only an owner can turn this on or off\./);
  await expectGone(btn(card, "Save new wording"), reviews(page).getByLabel("Review link"));
});
