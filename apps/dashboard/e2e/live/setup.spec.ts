import { btn, clickBtn, expectAlert, expectStatus, expectTids, h1, openAccountItem, openPage, tid } from "../helpers";
import { LIVE } from "./env";
import { expect, test } from "./fixtures";

const SESSION = `${LIVE.webUrl}/api/session`;

test("a setup asks the server which company is signed in before it is sent", async ({ page }, info) => {
  const sent: string[] = [];
  page.on("request", (r) => { if (r.url().endsWith("/v1/setup/apply")) sent.push(r.method()); });
  const openTemplate = async () => {
    await openPage(page, "/setup", "Setup");
    await clickBtn(tid(page, "template-fitness"), "See the full preview");
    await expect(h1(page, "Gym or personal trainer")).toBeFocused();
  };
  await openTemplate();
  // Another tab signed in to another company: only the answer about the session tells it.
  await page.route(SESSION, async (route) => {
    const answer = await route.fetch();
    await route.fulfill({ response: answer, json: { ...((await answer.json()) as object), tenantId: "another-company" } });
  });
  await clickBtn(page, "Set up with this template");
  await expectAlert(page.getByRole("main"), "You signed in to another company in another tab.", true);
  await page.unroute(SESSION);
  await clickBtn(page, "Set up with this template");
  await expect(btn(page, "Set up with this template")).toHaveAttribute("aria-busy", "false");
  await expect(btn(page.getByRole("main"), "Reload the page")).toBeVisible();
  expect(sent).toEqual([]);

  // A setup cannot be undone, and both projects share one database. So only the last one goes through with it.
  if (info.project.name !== "desktop") return;
  await openTemplate();
  await clickBtn(page, "Set up with this template");
  await expectStatus(page, "Set up with Gym or personal trainer.");
  expect(sent).toEqual(["POST"]);
  await openAccountItem(page, "Setup");
  await expectTids(page, { "applied-template": "Gym or personal trainer" }, true);
});
