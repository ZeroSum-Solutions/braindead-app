import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import type { ZsApi } from "../src/lib/api";
import {
  actAs, btn, clickBtn, expectAlert, expectGone, expectNoOverflow, expectStoppedTab, h1, lnk, openAccountItem, openAccountMenu, openPage, pressAfterOtherSignIn, shot, tid, writes,
} from "./helpers";

// data-export.md EX-11: the account menu, the saved ZIP, a connection that drops, and staff.
test("an owner exports the business from the account menu and saves one ZIP", async ({ page }, info) => {
  await page.goto("/");
  await openAccountItem(page, "Export your data");
  await shot(page, "export", info.project.name);
  await clickBtn(page, "Start export");
  await expect(btn(page, "Exporting")).toBeDisabled();
  await expect(page.getByRole("progressbar", { name: "Export progress" })).toBeVisible();
  await expect(tid(page, "export-ready")).toContainText(/Your file is ready, with \d+ rows/);
  await expect(lnk(page, "Save ZIP file")).toBeFocused();
  await expectNoOverflow(page);
  await shot(page, "export-ready", info.project.name);

  const [download] = await Promise.all([page.waitForEvent("download"), lnk(page, "Save ZIP file").click()]);
  expect(download.suggestedFilename()).toMatch(/^business-export-\d{4}-\d{2}-\d{2}\.zip$/);
  const saved = await readFile((await download.path())!);
  expect(saved.subarray(0, 4).toString("latin1")).toBe("PK\u0003\u0004");
  const text = saved.toString("utf8");
  for (const f of ["about.txt", "contacts.csv", "deals.csv", "bookings.csv", "replies.csv", "company-facts.csv", "approvals.csv", "actions.csv"]) {
    expect(text, f).toContain(f);
  }
  expect(text).toContain("Marguerite Okafor,marguerite.okafor@example.com,+12125550142");
  expect(await writes(page, "tenant.export")).toHaveLength(1);

  // "Export again" is a new export, not a replay of the first.
  await clickBtn(page, "Export again");
  await expect(btn(page, "Exporting")).toBeDisabled();
  await expect(tid(page, "export-ready")).toBeVisible();
  expect((await writes(page, "tenant.export")).map((w) => w.outcome)).toEqual(["applied", "applied"]);

  // Leaving the page drops the file.
  await openAccountItem(page, "Settings");
  await openAccountItem(page, "Export your data");
  await expect(btn(page, "Start export")).toBeVisible();
  await expectGone(lnk(page, "Save ZIP file"));
});

test("goes on with the same export after the connection drops", async ({ page }) => {
  await openPage(page, "/account/export", "Export your data");
  await clickBtn(page, "Start export");
  await expect(page.getByRole("status").getByText("Reading", { exact: false })).toBeVisible();
  await page.evaluate(() => window.__zsDemo!.setOffline(true));
  await expectAlert(page.getByRole("main"), "You look offline. Check your connection and try again.");
  await page.evaluate(() => window.__zsDemo!.setOffline(false));
  await clickBtn(page, "Continue export");
  await expect(tid(page, "export-ready")).toBeVisible();
  expect(await writes(page, "tenant.export")).toHaveLength(1);
});

test("a tab whose company changed starts no export, and stops one that is under way", async ({ page }) => {
  await openPage(page, "/account/export", "Export your data");
  await pressAfterOtherSignIn(btn(page, "Start export"));
  await expectStoppedTab(page);
  expect(await writes(page, "tenant.export")).toEqual([]);

  await openPage(page, "/account/export", "Export your data");
  await clickBtn(page, "Start export");
  await expect(page.getByRole("status").getByText("Reading", { exact: false })).toBeVisible();
  await page.evaluate(() => window.__zsDemo!.signInElsewhere());
  await expectStoppedTab(page);
  await expectGone(lnk(page, "Save ZIP file"));
});

test("starts a new export after the first one expired half way", async ({ page }) => {
  await openPage(page, "/account/export", "Export your data");
  await clickBtn(page, "Start export");
  await expect(page.getByRole("status").getByText("Reading", { exact: false })).toBeVisible();
  await page.evaluate(() => window.__zsDemo!.setOffline(true));
  await expect(btn(page, "Continue export")).toBeVisible();
  await page.clock.setFixedTime(new Date(Date.now() + 2 * 3_600_000));
  await page.evaluate(() => window.__zsDemo!.setOffline(false));
  await clickBtn(page, "Continue export");
  await expectAlert(page.getByRole("main"), "This export took longer than an hour, so it stopped. Start a new one.");
  await clickBtn(page, "Start export");
  await expect(tid(page, "export-ready")).toBeVisible();
  expect((await writes(page, "tenant.export")).map((w) => w.outcome)).toEqual(["applied", "applied"]);
});

test("shows the owners-only page when a read is refused", async ({ page }) => {
  await openPage(page, "/account/export", "Export your data");
  await clickBtn(page, "Start export");
  await expect(page.getByRole("status").getByText("Reading", { exact: false })).toBeVisible();
  await page.evaluate(() => window.__zsDemo!.refuseExportReads(true));
  await expect(page.getByRole("main")).toContainText("Only an owner can export the data of this business.");
  await expectGone(btn(page, "Continue export"), btn(page, "Start export"));
  await expect(tid(page, "export-owners-only")).toBeFocused();
});

test("makes no file after the owner left, drops a finished one, and does not wait for a browser that says it is offline", async (
  { page, context }) => {
  await page.addInitScript(() => {
    const made: string[] = [], dropped: string[] = [], [create, revoke] = [URL.createObjectURL, URL.revokeObjectURL];
    URL.createObjectURL = (x) => { const url = create.call(URL, x); made.push(url); return url; };
    URL.revokeObjectURL = (url) => { dropped.push(url); revoke.call(URL, url); };
    Object.assign(window, { files: () => ({ made: [...made], dropped: [...dropped] }) });
  });
  const files = () => page.evaluate(() => (window as unknown as { files(): { made: string[]; dropped: string[] } }).files());
  await openPage(page, "/account/export", "Export your data");
  await clickBtn(page, "Start export");
  await expect(page.getByRole("status").getByText("Reading", { exact: false })).toBeVisible();
  await openAccountItem(page, "Settings");
  await openAccountItem(page, "Export your data");

  // The demo answers without a network, so only a request held back for the connection would keep this from finishing.
  // This export starts after the one above, so by its end the one above would have made its file too.
  await context.setOffline(true);
  await clickBtn(page, "Start export");
  await expect(tid(page, "export-ready")).toBeVisible();
  await context.setOffline(false);
  const { made, dropped } = await files();
  expect([made.length, dropped]).toEqual([1, []]);
  await openAccountItem(page, "Settings");
  expect(await files()).toEqual({ made, dropped: made });
});

test("says so at the daily limit, and staff cannot start an export", async ({ page }) => {
  await openPage(page, "/account/export", "Export your data");
  await page.evaluate(async () => {
    const api = window.__zsDemo as unknown as ZsApi;
    for (let i = 0; i < 5; i += 1) await api.startExport({ idempotencyKey: crypto.randomUUID() });
  });
  await clickBtn(page, "Start export");
  await expectAlert(page.getByRole("main"), "Your business started 5 exports in the last 24 hours. Try again tomorrow.");

  await actAs(page, "staff");
  await expect(h1(page, "Export your data")).toBeVisible();
  await expect(page.getByRole("main")).toContainText("Only an owner can export the data of this business.");
  await expectGone(btn(page, "Start export"));
  await openAccountMenu(page);
  await expectGone(page.getByRole("menuitem", { name: "Export your data" }));
});
