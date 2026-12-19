import { expect, test, type Page, type Route } from "@playwright/test";
import {
  BOOKER_ORIGIN, fillBookerDetails, jsonResp, makeBookerKey, pickFirstTime, serveBookerStatic, slotsAfter,
} from "./booker-helper";

const KEY = makeBookerKey("Qx7_-");
const RESOURCE_ID = "6f1c2b8e-3d4a-4e5f-9a6b-7c8d9e0f1a2b";
const REQUEST_ID = "0b9e8d7c-6f5a-4b3c-8d2e-1f0a9b8c7d6e";
interface Posted { key: string | null; body: string }

function deferred() {
  let resolve!: () => void;
  return { promise: new Promise<void>((done) => { resolve = done; }), resolve };
}

async function mockBooker(page: Page, replies: ((route: Route, posted: Posted) => Promise<void>)[]) {
  const posted: Posted[] = [];
  const taken = new Set<string>();
  let slotFetches = 0;
  let slotsHold: Promise<void> | null = null;
  const failNext = { page: false, slots: false };
  const replyJson = (r: Route, status: number, body: unknown) => r.fulfill(jsonResp(status, body));
  const conflict = (r: Route, reason: string) =>
    replyJson(r, 409, { error: { code: "Conflict", message: "Request conflicts with the current state", details: { reason } } });

  await page.route(`${BOOKER_ORIGIN}/**`, async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const hit = serveBookerStatic(route, KEY, url.pathname);
    if (hit) return hit;
    if (url.pathname === `/public/v1/pages/${KEY}`) {
      if (failNext.page) { failNext.page = false; return route.abort("connectionreset"); }
      return replyJson(route, 200, {
        businessName: "Halden & Rowe", title: "Book a fitting", description: null,
        resources: [{ id: RESOURCE_ID, name: "Fitting", timeZone: "UTC", slotLengthMinutes: 60 }],
        disclosure: { version: "2026-10-01", text: "We may send updates about this booking." },
      });
    }
    if (url.pathname === `/public/v1/pages/${KEY}/slots`) {
      slotFetches += 1;
      if (failNext.slots) { failNext.slots = false; return route.abort("connectionreset"); }
      if (slotsHold) { const hold = slotsHold; slotsHold = null; await hold; }
      const slots = slotsAfter(url.searchParams.get("from")!, [9, 10, 11], [1, 2], 3_600_000, { taken, localStart: true });
      return replyJson(route, 200, { resourceId: RESOURCE_ID, timeZone: "UTC", zone: "UTC", slots });
    }
    if (url.pathname === `/public/v1/pages/${KEY}/requests` && req.method() === "POST") {
      const entry = { key: req.headers()["idempotency-key"] ?? null, body: req.postData() ?? "" };
      posted.push(entry);
      const reply = replies[posted.length - 1];
      if (!reply) throw new Error(`unexpected POST #${posted.length}`);
      return reply(route, entry);
    }
    return route.fulfill({ status: 404, body: "" });
  });

  return {
    posted,
    slotFetches: () => slotFetches,
    holdNextSlots: () => { const g = deferred(); slotsHold = g.promise; return g.resolve; },
    failNextRead: (kind: "page" | "slots") => { failNext[kind] = true; },
    take: (startsAt: string) => taken.add(startsAt),
    conflict,
    confirmed: (r: Route, entry: Posted) => {
      const { resourceId, startsAt } = JSON.parse(entry.body) as { resourceId: string; startsAt: string };
      taken.add(startsAt);
      const endsAt = new Date(Date.parse(startsAt) + 3_600_000).toISOString();
      return replyJson(r, 201, { requestId: REQUEST_ID, status: "confirmed", resourceId, startsAt, endsAt });
    },
    slotUnavailable: (r: Route, entry: Posted) => {
      taken.add((JSON.parse(entry.body) as { startsAt: string }).startsAt);
      return conflict(r, "slot_unavailable");
    },
  };
}

async function startAttempt(page: Page) {
  await page.goto(`${BOOKER_ORIGIN}/book/${KEY}`);
  await pickFirstTime(page);
  await fillBookerDetails(page, "Ines Varga", "ines.varga@example.com", { updates: true });
}

test.use({ timezoneId: "UTC" });

// API 503 covers commit_unknown and in_progress from the server deadline.
for (const failure of ["gateway 502", "lost connection", "API 503"] as const) {
  test(`retries a committed request after a ${failure} with the same key and body`, async ({ page }) => {
    const mock = await mockBooker(page, [
      async (route, entry) => {
        mock.take((JSON.parse(entry.body) as { startsAt: string }).startsAt);
        if (failure === "gateway 502") return route.fulfill({ status: 502, contentType: "text/html", body: "<h1>Bad gateway</h1>" });
        if (failure === "API 503") {
          return route.fulfill({
            ...jsonResp(503, { error: { code: "Unavailable", message: "Service unavailable", details: {} } }),
            headers: { "Retry-After": "1" },
          });
        }
        return route.abort("connectionreset");
      },
      (route, entry) => mock.confirmed(route, entry),
    ]);
    await startAttempt(page);
    await page.getByRole("button", { name: "Confirm booking" }).click();

    const retry = page.getByRole("button", { name: "Try again" });
    await expect(retry).toBeVisible();
    await expect(page.getByRole("alert")).toContainText("may already have gone through");
    await expect(page.getByRole("alert")).toContainText("will not book you twice");
    await expect(page.getByText("Name: Ines Varga")).toBeVisible();
    await expect(page.getByLabel("Name", { exact: true })).toHaveCount(0);

    const fetchesBefore = mock.slotFetches();
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.waitForTimeout(500);
    await expect(page.getByRole("heading", { name: "That time is no longer available" })).toHaveCount(0);
    expect(mock.slotFetches()).toBe(fetchesBefore);
    await expect(retry).toBeVisible();

    await retry.click();
    await expect(page.getByRole("heading", { name: "You're booked" })).toBeVisible();
    expect(mock.posted).toHaveLength(2);
    expect(mock.posted[0]!.key).toMatch(/^[0-9a-f-]{36}$/);
    expect(mock.posted[1]).toEqual(mock.posted[0]);
  });
}

test("a definitive slot_unavailable ends the attempt; the next time gets a new key", async ({ page }) => {
  const mock = await mockBooker(page, [
    (route, entry) => mock.slotUnavailable(route, entry),
    (route, entry) => mock.confirmed(route, entry),
  ]);
  await startAttempt(page);
  await page.getByRole("button", { name: "Confirm booking" }).click();
  await expect(page.getByRole("heading", { name: "That time is no longer available" })).toBeVisible();
  await page.getByRole("button", { name: "See free times" }).click();
  await pickFirstTime(page);
  await page.getByRole("button", { name: "Confirm booking" }).click();
  await expect(page.getByRole("heading", { name: "You're booked" })).toBeVisible();
  const [first, second] = mock.posted.map((e) => ({ key: e.key, startsAt: (JSON.parse(e.body) as { startsAt: string }).startsAt }));
  expect(mock.posted).toHaveLength(2);
  expect(second!.key).toMatch(/^[0-9a-f-]{36}$/);
  expect(second!.key).not.toBe(first!.key);
  expect(second!.startsAt).not.toBe(first!.startsAt);
});

test("a refresh in flight during submit cannot strand the attempt after a 502", async ({ page }) => {
  const postArrived = deferred();
  const postRelease = deferred();
  const mock = await mockBooker(page, [
    async (route, entry) => {
      mock.take((JSON.parse(entry.body) as { startsAt: string }).startsAt);
      postArrived.resolve();
      await postRelease.promise;
      await route.fulfill({ status: 502, contentType: "text/html", body: "<h1>Bad gateway</h1>" });
    },
    (route, entry) => mock.confirmed(route, entry),
  ]);
  await startAttempt(page);
  const fetchesBefore = mock.slotFetches();
  const releaseSlots = mock.holdNextSlots();
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect.poll(() => mock.slotFetches()).toBe(fetchesBefore + 1);
  await page.getByRole("button", { name: "Confirm booking" }).click();
  await postArrived.promise;

  const slotsAnswered = page.waitForResponse((res) => res.url().includes("/slots?"));
  releaseSlots();
  await slotsAnswered;
  await page.waitForTimeout(300);
  await page.getByRole("button", { name: /^(See free times|Choose another time)$/ }).click({ force: true });
  postRelease.resolve();

  const retry = page.getByRole("button", { name: "Try again" });
  await expect(retry).toBeVisible();
  await expect(page.getByRole("alert")).toContainText("may already have gone through");
  await expect(page.getByRole("heading", { name: "Pick a day" })).toHaveCount(0);
  await retry.click();
  await expect(page.getByRole("heading", { name: "You're booked" })).toBeVisible();
  expect(mock.posted).toHaveLength(2);
  expect(mock.posted[1]).toEqual(mock.posted[0]);
});

for (const reason of ["slot_unavailable", "disclosure_changed"] as const) {
  test(`a failed read after a definitive ${reason} still leaves a form that can be sent again`, async ({ page }) => {
    const mock = await mockBooker(page, [
      (route) => {
        mock.failNextRead(reason === "slot_unavailable" ? "slots" : "page");
        return mock.conflict(route, reason);
      },
      (route, entry) => mock.confirmed(route, entry),
    ]);
    await startAttempt(page);
    await page.getByRole("button", { name: "Confirm booking" }).click();
    await expect(page.getByText("We could not reach the booking service. Check your connection and try again.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Booking…" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Choose another time" })).toBeEnabled();
    const confirm = page.getByRole("button", { name: "Confirm booking" });
    await expect(confirm).toBeEnabled();
    await confirm.click();
    await expect(page.getByRole("heading", { name: "You're booked" })).toBeVisible();
    expect(mock.posted).toHaveLength(2);
    expect(mock.posted[1]!.key).not.toBe(mock.posted[0]!.key);
  });
}
