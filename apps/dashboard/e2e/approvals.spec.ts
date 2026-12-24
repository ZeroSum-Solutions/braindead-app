// The approvals queue on the demo adapter, at 390x844 and 1440x900 (approvals.md A-11, A-12, A-16, A-17; ZSB-25).
import { expect, test, type Page } from "@playwright/test";
import {
  actAs, btn, clickBtn, clickLnk, expectAlert, expectGone, expectIdle, expectNoOverflow, expectStatus, expectTids, expectVisible,
  expectWriteOutcomes, h1, lnk, OFFLINE_MSG, openPage, shot, tid, writes,
} from "./helpers";

const cards = (page: Page) => tid(page, "approval-card");
const card = (page: Page, title: string) => cards(page).filter({ has: page.getByRole("heading", { level: 2, name: title, exact: true }) });
const homeRow = (page: Page) => lnk(page, /\d+ approvals? waiting/);
const homeCount = async (page: Page) => {
  await openPage(page, "/", "This week");
  return Number(/(\d+) approvals? waiting/.exec((await homeRow(page).textContent())!)![1]);
};
const NOOR = "Email to Noor Haddad";
/** The card after, or else before, the one with this title: it takes the focus when that one leaves. */
const neighbour = async (page: Page, title: string) => {
  const ids = await cards(page).evaluateAll((all) => all.map((c) => c.getAttribute("data-approval")!));
  const at = ids.indexOf((await card(page, title).getAttribute("data-approval"))!);
  return page.locator(`[data-approval="${ids[at + 1] ?? ids[at - 1]}"]`);
};

test("Home counts what waits, and an owner reads and approves a send from the queue", async ({ page }, info) => {
  const before = await homeCount(page);
  await expect(page.getByRole("main")).toContainText(/(One|Two|Three|Four) things? needs? you today\./);
  await homeRow(page).click();
  await expect(h1(page, "Approvals")).toBeVisible();
  await expectIdle(page);
  await expect(page).toHaveURL(/\/approvals$/);
  await expect(cards(page)).toHaveCount(before);
  const noor = card(page, NOOR);
  await expectTids(noor, { "approval-channel": "Email", "approval-subject": "Message from Halden & Rowe Fine Jewelry",
    "approval-body": "Hi Noor, we'd be glad to. We'll lay out hand and machine engraving samples for your consultation." });
  await expectTids(noor, { "approval-to": /Noor Haddad\s*noor\.haddad@example\.net/, "approval-requester": "jonah@haldenrowe.example",
    "approval-expires": /[A-Z][a-z]{2}, [A-Z][a-z]{2} \d/ }, true);
  for (const name of ["Approve", "Reject"]) {
    const box = (await btn(noor, `${name}: ${NOOR}`).boundingBox())!;
    expect([box.height >= 44, box.width >= 44], `${name} is at least 44px`).toEqual([true, true]);
  }
  await expect(btn(noor, `Approve: ${NOOR}`)).toHaveAccessibleDescription(/^noor\.haddad@example\.net Hi Noor, we'd be glad to\./);
  await expectNoOverflow(page);
  await shot(page, "24-approvals", info.project.name);

  const next = await neighbour(page, NOOR);
  await clickBtn(noor, `Approve: ${NOOR}`);
  await expectStatus(page, "Approved. The message is queued to send.");
  await expectGone(noor);
  await expect(next).toBeFocused();
  await expect(cards(page)).toHaveCount(before - 1);
  await expectWriteOutcomes(page, "approval.approve", ["applied"]);
  await clickLnk(page, /, home$/);
  await expect(homeRow(page)).toContainText(`${before - 1} approvals waiting`);
});

test("any other action shows its type, target and real payload, and can be rejected here but approved only on its own screen", async ({ page }) => {
  await openPage(page, "/approvals", "Approvals");
  const summary = "Save the company industry found for this contact";
  const detail = card(page, "Add a company detail for Colm Brennan").filter({ hasText: summary });
  await expectTids(detail, { "approval-action": "contact.profile.apply", "approval-summary": summary });
  await expectTids(detail, { "approval-target": /Colm Brennan\s*[0-9a-f-]{36}/, "approval-payload": /contactId[0-9a-f-]{36}resultId[0-9a-f-]{36}/,
    "approval-requester": "Company lookup" }, true);
  await expectTids(detail, { "approval-elsewhere": "Check it on its own screen and approve it there, or reject it here." }, true);
  await expectGone(btn(detail, /^Approve/));
  await expect(btn(detail, /^Reject/)).toHaveAccessibleDescription(summary);
  await clickLnk(detail, "See company details");
  await expect(page).toHaveURL(/\/customers\/enrichment$/);
  await expect(btn(page, /^Approve/).first()).toBeVisible();
  await page.goBack();
  await clickBtn(detail, /^Reject/);
  await expectStatus(page, "Rejected. Nothing changed.");
  await expectGone(detail);
  expect(await writes(page, "enrichment.proposal.reject")).toHaveLength(1);
});

test("a decision whose answer was lost keeps its card and is sent again under the same key", async ({ page }) => {
  await openPage(page, "/approvals", "Approvals");
  await page.evaluate(() => window.__zsDemo!.loseNextResponse());
  const noor = card(page, NOOR);
  await clickBtn(noor, `Approve: ${NOOR}`);
  await expectAlert(noor, OFFLINE_MSG);
  await expect(noor).toContainText("it may have run already. Retrying the approval never runs it twice.");
  await clickBtn(noor, `Retry approval: ${NOOR}`);
  await expectStatus(page, "Approved. The message is queued to send.");
  await expectGone(noor);
  await expectWriteOutcomes(page, "approval.approve", ["applied", "replayed"], true);
});

test("a decided card leaves, also when the list cannot reload after it", async ({ page }) => {
  await openPage(page, "/approvals", "Approvals");
  const noor = card(page, NOOR), before = await cards(page).count();
  // The connection drops while the decision is on its way, so its answer arrives and the reload does not.
  await btn(noor, `Approve: ${NOOR}`).evaluate((button) => {
    window.__zsDemo!.delayNextWrite(1_000); (button as HTMLButtonElement).click(); setTimeout(() => window.__zsDemo!.setOffline(true), 600);
  });
  await expectStatus(page, "Approved. The message is queued to send.");
  await expectAlert(page.getByRole("main"), OFFLINE_MSG, true);
  await expectGone(noor);
  await expect(cards(page)).toHaveCount(before - 1);
});

test("Reject after an approval whose answer was lost says that it came too late, and only the approval can be retried", async ({ page }) => {
  await openPage(page, "/approvals", "Approvals");
  await page.evaluate(() => window.__zsDemo!.loseNextResponse({ goOffline: true }));
  const noor = card(page, NOOR);
  await clickBtn(noor, `Approve: ${NOOR}`);
  await expectAlert(noor, OFFLINE_MSG);
  await expectIdle(page);
  // The list could not reload either, so the card still offers both.
  await page.evaluate(() => window.__zsDemo!.setOffline(false));
  await clickBtn(noor, `Reject: ${NOOR}`);
  await expect(noor).toContainText("This was not rejected: it was already decided.");
  await expectGone(btn(noor, /^(Approve|Reject|Try again)/));
  await clickBtn(noor, `Retry approval: ${NOOR}`);
  await expectStatus(page, "Approved. The message is queued to send.");
  await expectGone(noor);
  await expectWriteOutcomes(page, "approval.approve", ["applied", "replayed"], true);
});

test("a send whose address changed is not sent and comes back with the new address", async ({ page }) => {
  await openPage(page, "/approvals", "Approvals");
  const noor = card(page, NOOR), before = await cards(page).count();
  const contactId = (await lnk(noor, "Noor Haddad").getAttribute("href"))!.split("/").at(-1)!;
  await page.evaluate((id) => window.__zsDemo!.changeEmailElsewhere(id, "noor@new.example"), contactId);
  await clickBtn(noor, `Approve: ${NOOR}`);
  const [old, next] = [noor.filter({ hasText: "noor.haddad@example.net" }), noor.filter({ hasText: "noor@new.example" })];
  await expectVisible(old, next);
  await expectAlert(old, "Nothing was sent. Check the new address, then approve again.", true);
  await expectGone(btn(old, /^(Approve|Retry)/));
  await expect(old).toBeFocused();
  await clickBtn(next, `Approve: ${NOOR}`);
  await expectStatus(page, "Approved. The message is queued to send.");
  // The note about the old address would be untrue now.
  await expectGone(old);
  await expect(cards(page)).toHaveCount(before - 1);
});

test("a send refused for want of an address keeps its card through the trip to add one", async ({ page }) => {
  const DASH = "Email to Dashiell Moreau", dash = card(page, DASH);
  await openPage(page, "/approvals", "Approvals");
  const before = await cards(page).count();
  await expectTids(dash, { "approval-to": "No address when this was written" }, true);
  await clickBtn(dash, `Approve: ${DASH}`);
  await expectAlert(dash, "Nothing was sent. This customer has no email address. Add one in Customers, then come back here.");
  await expect(dash).toContainText("It is approved, but it has not run. When the cause is fixed, retry the approval here.");
  await expectGone(btn(dash, /^Reject/));
  const link = lnk(dash, "Dashiell Moreau"), id = (await link.getAttribute("href"))!.split("/").at(-1)!;
  await link.click();
  await expect(h1(page, "Dashiell Moreau")).toBeVisible();
  await page.evaluate((contactId) => window.__zsDemo!.changeEmailElsewhere(contactId, "dash@new.example"), id);
  await page.goBack();
  await expect(h1(page, "Approvals")).toBeVisible();
  await clickBtn(dash, `Retry approval: ${DASH}`);
  const next = dash.filter({ hasText: "dash@new.example" });
  await expect(next).toBeVisible();
  await expect(cards(page)).toHaveCount(before + 1);
  const focused = page.locator("[data-approval]:focus");
  await clickBtn(dash, `Dismiss: ${DASH}`);
  await expect(dash).toHaveCount(1);
  await expect(focused).toHaveCount(1);
  await expect(focused).not.toHaveAttribute("data-approval", (await next.getAttribute("data-approval"))!);
  await expect(btn(next, `Approve: ${DASH}`)).toBeEnabled();
  await expectWriteOutcomes(page, "approval.approve", ["rejected", "rejected"]);
});

test("a decision made offline fails at once and is not sent when the connection comes back", async ({ page }) => {
  await openPage(page, "/approvals", "Approvals");
  const noor = card(page, NOOR), signal = (name: "offline" | "online") => page.evaluate((event) => {
    window.__zsDemo!.setOffline(event === "offline"); window.dispatchEvent(new Event(event));
  }, name);
  await signal("offline");
  await clickBtn(noor, `Approve: ${NOOR}`);
  await expectAlert(noor, OFFLINE_MSG);
  await signal("online");
  await expectIdle(page);
  await expect(btn(noor, `Approve: ${NOOR}`)).toBeEnabled();
  expect(await writes(page, "approval.approve")).toEqual([]);
});

test("staff see only what they asked for, without a decision", async ({ page }) => {
  await openPage(page, "/approvals", "Approvals");
  await clickLnk(page, /, home$/);
  await expect(h1(page, "This week")).toBeVisible();
  await actAs(page, "staff");
  await expectGone(homeRow(page));
  await page.goBack();
  await expect(page.getByText("What you asked for. An owner approves or rejects each one.")).toBeVisible();
  await expect(card(page, NOOR)).toBeVisible();
  await expectGone(btn(page, /^(Approve|Reject)/), cards(page).filter({ hasText: "contact.profile.apply" }));
  await clickLnk(page, /, home$/);
  await expect(h1(page, "This week")).toBeVisible();
  await expectIdle(page);
  await expectGone(lnk(page, /approvals? waiting|Nothing to approve/));
});
