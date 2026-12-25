import { expect, test } from "@playwright/test";

// The live test stack has sign-up off. Stub just the two dashboard replies to exercise the real provider and gate.
for (const asleep of [false, true]) {
  test(`pending sign-up stops on a different user ${asleep ? "at retry" : "on focus"}`, async ({ page }) => {
    let userId = "first";
    const sent: (string | undefined)[] = [];
    await page.route("**/api/session", (route) => route.fulfill({ status: 403, json: { error: "no_workspace", userId } }));
    await page.route("**/api/sign-up/finish", (route) => {
      sent.push(route.request().headers()["x-zs-sign-up-user"]);
      return route.fulfill({ status: sent.length === 1 ? 502 : 412, json: {} });
    });
    await page.goto("/sign-in");
    const retry = page.getByRole("button", { name: "Finish signing up" });
    await expect(retry).toBeEnabled();
    userId = "second";
    if (asleep) await retry.click();
    else await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(page.getByTestId("switched")).toBeVisible();
    expect(sent).toEqual(asleep ? ["first", "first"] : ["first"]);
  });
}
