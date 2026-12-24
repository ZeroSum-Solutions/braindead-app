import { readFile } from "node:fs/promises";
import type { Page } from "@playwright/test";
import {
  btn, clickBtn, clickLnk, expectStatus, expectStoppedTab, expectTids, h1, lnk, openAccountItem, openPage, tid,
} from "../helpers";
import { LIVE, SECOND_COMPANY } from "./env";
import { expect, signInThroughPage, test } from "./fixtures";
import { clickSignOut } from "./helpers";

/** The tab gets no word of the new sign-in, as when a phone had put it to sleep and the first tap comes at once. */
const asleep = (page: Page) => page.addInitScript(() => {
  Object.assign(window, { BroadcastChannel: undefined });
  for (const type of ["focus", "pageshow", "visibilitychange"]) window.addEventListener(type, (e) => e.stopImmediatePropagation(), true);
});
const answers = (page: Page, path: string) => {
  const seen: number[] = [];
  page.on("response", (r) => { if (r.request().method() === "POST" && r.url() === `${LIVE.webUrl}/api/v1/${path}`) seen.push(r.status()); });
  return seen;
};

test("an export pressed after another tab changed the company starts nothing, and the next one names the right business", async (
  { page, context }) => {
  await asleep(page);
  await openPage(page, "/account/export", "Export your data");
  const [other, started] = [await context.newPage(), answers(page, "exports")];
  await signInThroughPage(other, "/", SECOND_COMPANY.email);
  const exportsThere = async () => {
    const log = await other.request.get(`${LIVE.webUrl}/api/v1/actions`);
    expect(log.status()).toBe(200);
    return JSON.stringify(await log.json()).split("tenant.export").length;
  };
  const before = await exportsThere(); // Both projects share one database.
  await expect(btn(page, "Start export")).toBeVisible(); // The tab still shows the first company.
  await clickBtn(page, "Start export");
  await expectStoppedTab(page);
  expect(started).toEqual([401]);
  expect(await exportsThere()).toBe(before);

  await clickLnk(page, "Continue with the new sign-in");
  await expect(h1(page, "This week")).toBeVisible();
  await openAccountItem(page, "Export your data");
  await clickBtn(page, "Start export");
  await expect(tid(page, "export-ready")).toBeVisible();
  const [file] = await Promise.all([page.waitForEvent("download"), lnk(page, "Save ZIP file").click()]);
  const text = (await readFile((await file.path())!)).toString("utf8");
  expect([text.includes(`Business: ${SECOND_COMPANY.name}`), text.includes("Maren Ashby")]).toEqual([true, false]);
  expect(await exportsThere()).toBeGreaterThan(before);
});

test("a setup pressed after another tab changed the company is not saved there", async ({ page, context }, info) => {
  const openTemplate = async () => {
    await openPage(page, "/setup", "Setup");
    await clickBtn(tid(page, "template-fitness"), "See the full preview");
    await expect(h1(page, "Gym or personal trainer")).toBeFocused();
  };
  await asleep(page);
  await openTemplate();
  const [other, sent] = [await context.newPage(), answers(page, "setup/apply")];
  await signInThroughPage(other, "/", SECOND_COMPANY.email);
  await clickBtn(page, "Set up with this template");
  await expectStoppedTab(page);
  expect(sent).toEqual([401]);
  await openPage(other, "/setup", "Setup");
  await expect(tid(other, "template-fitness")).toBeVisible();

  // A setup cannot be undone, and both projects share one database. So only the last one goes through with it.
  if (info.project.name !== "desktop") return;
  await openTemplate();
  await clickBtn(page, "Set up with this template");
  await expectStatus(page, "Set up with Gym or personal trainer.");
  expect(sent).toEqual([401, 201]);
  await openAccountItem(page, "Setup");
  await expectTids(page, { "applied-template": "Gym or personal trainer" }, true);
});

test("a sign-out pressed after another tab changed the company does not sign that tab out", async ({ page, context }) => {
  await asleep(page);
  await openPage(page, "/", "This week");
  const other = await context.newPage();
  await signInThroughPage(other, "/", SECOND_COMPANY.email);
  await clickSignOut(page);
  await expectStoppedTab(page);
  expect((await other.request.get(`${LIVE.webUrl}/api/session`)).status()).toBe(200);
  await openAccountItem(other, "Settings");
});
