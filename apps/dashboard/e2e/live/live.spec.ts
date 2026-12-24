import { randomUUID } from "node:crypto";
import type { CalendarConnection, ManagedConnection } from "../../src/lib/api";
import { CALENDAR_UNAVAILABLE, defaultMessage, demoErrorBody } from "../../src/lib/api/errors";
import { connectionChecklist } from "../../src/lib/connection-rows";
import {
  bookFirstSlot, btn, clickBtn, clickLnk, dealCard, dlg, expectAddAndDuplicateCustomer, expectAlert, expectBookingConflict,
  expectDealMoveConflict, expectDialogInset, expectFetched, expectGone, expectInvalid, expectNoSample, expectStatus, expectTexts,
  expectVisible, h1, lnk, mainNav, navTo, OFFLINE_MSG, openBookingOnFirstOpenDay, openPage, openPipeline, region, seriousAxe, shot,
  tid, viewportShot,
} from "../helpers";
import { LIVE } from "./env";
import { expect, lastSignInLink, ownerEmail, signInRequest, signInThroughPage, STAFF_EMAIL, test } from "./fixtures";
import {
  apiError, bearer, clickSignOut, errCode, findDeal, hasAuthCookie, LIVE_PREFIX, pipeAlert, postAsOther, requestSignInLink, waitDeals,
} from "./helpers";

test("renders all six areas from the live API", async ({ page }, info) => {
  const [apiCalls, withAuth] = [[] as string[], [] as string[]];
  let proxied = 0;
  page.on("request", (req) => {
    if (req.url().startsWith(LIVE.apiUrl)) apiCalls.push(req.url());
    if (req.headers().authorization) withAuth.push(req.url());
  });
  page.on("response", (res) => { if (res.url().startsWith(`${LIVE.webUrl}/api/v1/`) && res.ok()) proxied += 1; });
  await openPage(page, "/", "This week");
  await expect(page.getByRole("heading", { name: "Next appointments" })).toBeVisible();
  await shot(page, "01-home", info.project.name, LIVE_PREFIX);
  for (const [link, file] of [
    ["Inbox", "02-inbox"], ["Calendar", "03-calendar"], ["Customers", "04-customers"], ["Site", "05-site"], ["Agents", "06-agents"],
  ] as const) {
    await navTo(page, link);
    await expect(lnk(mainNav(page), link)).toHaveAttribute("aria-current", "page");
    if (link === "Calendar") await expectVisible(btn(page, "Showroom", true), btn(page, "Repair intake", true));
    if (link === "Customers") await expect(lnk(page, /Maren Ashby/)).toBeVisible();
    await shot(page, file, info.project.name, LIVE_PREFIX);
  }
  await navTo(page, "Customers"); await clickLnk(page, "Pipeline");
  for (const stage of ["Inquiry", "Consultation", "Design", "Deposit", "Delivered"]) {
    await expect(region(page, "Pipeline").getByText(stage, { exact: true }).first()).toBeAttached();
  }
  await shot(page, "08-pipeline", info.project.name, LIVE_PREFIX);
  expect(proxied, "reads went through the same-origin proxy").toBeGreaterThan(0);
  expect(apiCalls, "direct calls to the API").toEqual([]);
  expect(withAuth, "browser requests with an Authorization header").toEqual([]);
  expect(await page.content()).not.toContain(process.env.ZS_LIVE_TOKEN!);
});

test("refuses anonymous callers and old pilot cookies with 401, and never spends a token for them", async ({ request }, info) => {
  test.skip(info.project.name !== "desktop", "API-only check; one project is enough");
  for (const path of ["/api/v1/crm/contacts", "/api/v1/booking/resources", "/api/v1/crm/deals", "/api/v1/members"]) {
    const res = await request.get(`${LIVE.webUrl}${path}`);
    expect([res.status(), await errCode(res)], path).toEqual([401, "Unauthorized"]);
  }
  expect((await request.get(`${LIVE.webUrl}/api/session`)).status()).toBe(401);
  const pilot = await request.get(`${LIVE.webUrl}/api/v1/crm/contacts`, {
    headers: { Cookie: "zs_dashboard_session=v1.9999999999.abc.def" },
  });
  expect(pilot.status()).toBe(401);
  expect(pilot.headers()["set-cookie"]).toMatch(/zs_dashboard_session=;.*Max-Age=0/);
  expect((await request.get(`${LIVE.webUrl}/api/v1/crm/contacts`, { headers: bearer(process.env.ZS_LIVE_TOKEN!) })).status()).toBe(401);
  const unknown = await request.post(`${LIVE.webUrl}/api/sign-in`, {
    headers: { Origin: LIVE.webUrl }, data: { email: "nobody@example.com" },
  });
  expect(unknown.status()).toBe(204);
  expect(unknown.headers()["set-cookie"] ?? "", "no session cookie").not.toMatch(/(^|\n)zs-auth(\.\d+)?=[^;]/);
  expect(await lastSignInLink("nobody@example.com")).toBeNull();
  await signInRequest(request);
  expect((await request.get(`${LIVE.webUrl}/api/v1/crm/contacts`)).status()).toBe(200);
  const session = await request.get(`${LIVE.webUrl}/api/session`);
  expect(session.status()).toBe(200);
  expect(await session.json()).toMatchObject({ role: "owner", businessName: "Halden & Rowe Fine Jewelry", email: ownerEmail() });
});

test("signs an anonymous visitor in by email link, and out again for good", async ({ anonymousPage: page }, info) => {
  await page.goto("/customers");
  await expect(h1(page, "You are signed out")).toBeVisible();
  await expectGone(lnk(page, /Maren Ashby/));
  const link = lnk(page, "Sign in", true);
  await expect(link).toHaveAttribute("href", "/sign-in?next=%2Fcustomers");
  await link.click();
  await expect(h1(page, /^Sign in$/)).toBeVisible();
  await expect(page.getByRole("main")).not.toContainText("Halden");
  await expectGone(page.getByRole("navigation", { name: "Main" }));
  await shot(page, "18-sign-in", info.project.name, LIVE_PREFIX);
  expect(await seriousAxe(page)).toEqual([]);

  await page.getByLabel("Email").fill("not an email"); await clickBtn(page, "Email me a sign-in link");
  const msg = "Enter your email address, like name@example.com.";
  await expectAlert(page.getByRole("main"), msg);
  await expectInvalid(page.getByLabel("Email"), msg);
  expect(await seriousAxe(page)).toEqual([]);

  await requestSignInLink(page, "nobody@example.com");
  await expect(page.getByRole("main").getByRole("status")).toContainText("nobody@example.com");
  expect([await lastSignInLink("nobody@example.com"), await seriousAxe(page)]).toEqual([null, []]);
  await clickBtn(page, "Use a different email");

  const before = await lastSignInLink();
  await requestSignInLink(page, ownerEmail());
  const emailed = await lastSignInLink();
  expect(emailed).not.toBe(before);
  expect(new URL(emailed!).pathname).toBe("/auth/confirm");
  await page.goto(emailed!);
  await expect(page).toHaveURL(/\/customers$/);
  await expect(lnk(page, /Maren Ashby/)).toBeVisible();
  const cookies = (await page.context().cookies()).filter((c) => c.name.startsWith("zs-auth"));
  expect(cookies.length).toBeGreaterThan(0);
  for (const c of cookies) expect([c.httpOnly, c.sameSite, c.path], c.name).toEqual([true, "Strict", "/"]);
  expect(await page.evaluate(() => document.cookie)).not.toContain("zs-auth");

  await page.goto(emailed!);
  await expect(page).toHaveURL(/\/sign-in\?error=link/);
  await expectAlert(page.getByRole("main"), "That sign-in link has expired or was already used. Ask for a new one below.");
  await page.goto("/customers"); await expect(lnk(page, /Maren Ashby/)).toBeVisible();

  await clickSignOut(page);
  await expect(h1(page, "You are signed out")).toBeVisible();
  await expect.poll(() => hasAuthCookie(page)).toBe(false);
  expect((await page.request.get("/api/v1/crm/contacts")).status()).toBe(401);
  const replay = await page.request.get("/api/v1/crm/contacts", {
    headers: { Cookie: cookies.map((c) => `${c.name}=${c.value}`).join("; ") },
  });
  expect(replay.status()).toBe(401);
  await page.reload(); await expect(h1(page, "You are signed out")).toBeVisible();

  await page.goto(`/sign-in?next=${encodeURIComponent("/\t/evil.example/")}`);
  await requestSignInLink(page, ownerEmail());
  await page.goto((await lastSignInLink())!);
  await page.waitForURL(`${LIVE.webUrl}/`);
  await expect(h1(page, "This week")).toBeVisible();
});

test("never follows next off the site, even when it resolves to a path of two slashes", async ({ anonymousPage: page }) => {
  const offSite: string[] = [];
  await page.context().route((u) => u.origin !== LIVE.webUrl, (r) => { offSite.push(r.request().url()); return r.abort(); });
  for (const next of ["/.//evil.example/", "/foo/..//evil.example/", "/%2e//evil.example/"]) {
    await page.goto(`/sign-in?next=${next}`);
    await requestSignInLink(page, ownerEmail());
    const emailed = new URL((await lastSignInLink())!);
    expect([emailed.origin, emailed.pathname], next).toEqual([LIVE.webUrl, "/auth/confirm"]);
    await page.goto(emailed.href);
    await page.waitForURL((u) => !u.pathname.startsWith("/auth/"));
    const landed = new URL(page.url());
    expect(landed.origin, next).toBe(LIVE.webUrl);
    expect(landed.pathname, next).not.toMatch(/^[/\\]{2}/);
    emailed.searchParams.set("next", next);
    await page.goto(emailed.href);
    expect(new URL(page.url()).origin, next).toBe(LIVE.webUrl);
  }
  expect(offSite).toEqual([]);
});

test("books a slot, then shows the conflict when another person took the time", async ({ page, request }, info) => {
  await page.goto("/calendar"); await bookFirstSlot(page);
  await expectBookingConflict(
    page, async (resourceId, startsAt) => {
      expect((await postAsOther(request, "/v1/booking/bookings", { resourceId, startsAt })).status()).toBe(201);
    }, "13-booking-conflict", info.project.name, LIVE_PREFIX,
  );
});

test("adds a customer, then finds the existing record for a duplicate email", async ({ page }, info) => {
  const phone = info.project.name === "phone";
  const name = phone ? "Lior Benzaquen" : "Ottilie Marchand";
  await expectAddAndDuplicateCustomer(page, {
    name, email: `${name.toLowerCase().replace(" ", ".")}@example.com`, phone: phone ? "+1 646 555 0177" : "+1 646 555 0178",
    search: name.split(" ")[1]!.slice(0, 5), dupName: "M. Ashby", dupEmail: "Maren.Ashby@example.com",
    existingName: "Maren Ashby", existingText: /^Already a customer\./, project: info.project.name, prefix: LIVE_PREFIX,
  });
});

test("moves a deal, and reloads when someone else changed it", async ({ page, request }, info) => {
  const phone = info.project.name === "phone";
  const moving = phone
    ? { title: "Engagement ring, oval sapphire halo", from: "Design" }
    : { title: "Signet ring with family crest", from: "Design" };
  const stale = phone
    ? { title: "Heirloom brooch restoration", from: "Deposit" }
    : { title: "Pearl strand restring and clasp", from: "Consultation" };
  await openPipeline(page, phone, moving.from);
  const refetched = waitDeals(page);
  await dealCard(page, moving.title).getByRole("combobox").selectOption({ label: "Deposit" });
  await expectStatus(page, "Moved to Deposit."); await refetched;
  await expectDealMoveConflict(page, {
    title: stale.title, from: stale.from, to: "Delivered", phone, project: info.project.name, prefix: LIVE_PREFIX,
    conflict: async () => {
      const deal = await findDeal(request, stale.title);
      expect((await postAsOther(request, `/v1/crm/deals/${deal.id}/stage`, {
        pipelineId: deal.pipelineId, stageId: deal.stageId, expectedRevision: deal.revision,
      })).status()).toBe(200);
    },
  });
});

test("refuses tokens with the wrong role, no issuer, too long a lifetime, an ended session or no membership", async ({ request }, info) => {
  test.skip(info.project.name !== "desktop", "API-only check; one project is enough");
  const refused = JSON.parse(process.env.ZS_LIVE_REFUSED_TOKENS ?? "{}") as Record<string, string>;
  expect(Object.keys(refused).sort()).toEqual(["anonRole", "noIssuedAt", "noIssuer", "seedSevenDay", "signedOut", "tooLong"]);
  const resources = (tok: string) => request.get(`${LIVE.apiUrl}/v1/booking/resources`, { headers: bearer(tok) });
  for (const [name, tok] of Object.entries(refused)) {
    const res = await resources(tok);
    expect([res.status(), await errCode(res)], name).toEqual([401, "Unauthorized"]);
  }
  expect((await resources(process.env.ZS_LIVE_TOKEN!)).status()).toBe(200);
  const outsider = await resources(process.env.ZS_LIVE_OUTSIDER_TOKEN!);
  expect([outsider.status(), await errCode(outsider)]).toEqual([403, "Forbidden"]);
  expect((await resources(process.env.ZS_LIVE_OTHER_TOKEN!)).status()).toBe(200);
  expect((await request.get(`${LIVE.apiUrl}/v1/members`, { headers: bearer(process.env.ZS_LIVE_OTHER_TOKEN!) })).status()).toBe(403);
  await signInRequest(request);
  for (const h of [{ Origin: "https://evil.example" }, { Origin: "https://evil.example", "X-Forwarded-Host": "evil.example" }]) {
    expect((await request.post(`${LIVE.webUrl}/api/v1/crm/contacts`, {
      headers: { ...h, "Content-Type": "application/json", "Idempotency-Key": randomUUID() }, data: { email: "evil@example.com" },
    })).status()).toBe(403);
  }
  expect((await request.get(`${LIVE.webUrl}/api/v1/booking/resources`)).status()).toBe(200);
});

test("answers slots for an unknown calendar with 403 and says so in the booking sheet", async ({ page, request }, info) => {
  const unknown = randomUUID();
  const res = await request.get(`${LIVE.apiUrl}/v1/booking/slots`, {
    headers: bearer(process.env.ZS_LIVE_TOKEN!),
    params: { resourceId: unknown, from: "2026-10-20T00:00:00.000Z", to: "2026-10-21T00:00:00.000Z" },
  });
  expect([res.status(), await res.json()]).toEqual([403, demoErrorBody("Forbidden")]);
  await page.route(`${LIVE.webUrl}/api/v1/booking/slots?*`, (route) => {
    const url = new URL(route.request().url()); url.searchParams.set("resourceId", unknown); return route.continue({ url: url.toString() });
  });
  await page.goto("/calendar");
  // The calendar opens on Week when nothing is booked today, and on Day otherwise.
  for (const view of ["Week", "Day"]) {
    await clickBtn(page, view, true);
    await expect(btn(page, `Previous ${view.toLowerCase()}`)).toBeVisible();
    await expectAlert(page.getByRole("main"), CALENDAR_UNAVAILABLE); await expectGone(btn(page, "Try again"));
  }
  await clickBtn(page, "Book appointment");
  const dialog = dlg(page, "Book an appointment");
  await expectAlert(dialog, CALENDAR_UNAVAILABLE); await expectGone(btn(page, "Try again"));
  await expectDialogInset(page);
  await dialog.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)));
  await viewportShot(page, "17-calendar-unavailable", info.project.name, LIVE_PREFIX);
});

test("says when a week's open times could not load, and shows them after another try", async ({ page }, info) => {
  const slots = `${LIVE.webUrl}/api/v1/booking/slots?*`;
  await page.route(slots, (route) => route.fulfill({ status: 500, json: demoErrorBody("Internal") }));
  await page.goto("/calendar"); await clickBtn(page, "Week", true); await clickBtn(page, "Next week");
  const main = page.getByRole("main"), openDays = main.locator('[data-day-status="Open"]');
  // The page tries a 500 three times over 3 seconds before it says so.
  await expect(main.getByRole("alert")).toHaveText(/^Open times could not load\. Something went wrong on our side\. Try again\./, { timeout: 10_000 });
  await expectGone(openDays); expect(await seriousAxe(page)).toEqual([]);
  await viewportShot(page, "23-week-open-times-failed", info.project.name, LIVE_PREFIX);
  await page.unroute(slots);
  await clickBtn(main, "Try again");
  await expect(openDays.first()).toBeVisible(); await expectGone(main.getByRole("alert"));
});

test("retries a booking whose answer was lost with the same key, and the API replays it", async ({ page }) => {
  const keys: string[] = [];
  let dropped = false;
  await page.route(`${LIVE.webUrl}/api/v1/booking/bookings`, async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    keys.push(route.request().headers()["idempotency-key"] ?? "");
    if (dropped) return route.continue();
    dropped = true; expect((await route.fetch()).status()).toBe(201); return route.abort("connectionreset");
  });
  await page.goto("/calendar");
  const { dialog, slots } = await openBookingOnFirstOpenDay(page);
  await slots.first().click(); await clickBtn(dialog, /^Book /);
  await expect(dialog.getByText(OFFLINE_MSG)).toBeVisible();
  await clickBtn(dialog, /^Book /); await expectStatus(page, /^Booked /);
  expect(keys).toHaveLength(2); expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/); expect(keys[1]).toBe(keys[0]);
});

test("shows no sample data anywhere and turns off writes that would not reach the API", async ({ page }) => {
  const read = (p: string) => page.waitForResponse((r) => r.request().method() === "GET" && new URL(r.url()).pathname === `/api${p}`);
  const [walletRead, calendarRead, storesRead] = [read("/v1/wallet"), read("/v1/calendar/connections"), read("/v1/connections")];
  await openPage(page, "/", "This week");
  const walletRes = await walletRead; expect(walletRes.status()).toBe(200);
  const w = (await walletRes.json()) as { currency: string; balance: number; reserved: number; available: number };
  const wr = region(page, "Wallet");
  if (w.balance === 0) await expect(wr.getByText("No money in the wallet yet")).toBeVisible();
  else {
    const fmt = new Intl.NumberFormat("en-US", { style: "currency", currency: w.currency.toUpperCase() });
    const money = (m: number) => fmt.format(m / 10 ** (fmt.resolvedOptions().maximumFractionDigits ?? 2));
    await expect(tid(wr, "wallet-balance")).toContainText(money(w.available));
    if (w.reserved > 0) {
      await expect(tid(wr, "wallet-balance")).toContainText(`${money(w.reserved)} held for jobs in progress, of ${money(w.balance)}`);
    }
  }
  const [calRes, storesRes] = [await calendarRead, await storesRead];
  expect(calRes.status()).toBe(200);
  if (storesRes.status() !== 404) expect(storesRes.status()).toBe(200);
  const stores = storesRes.status() === 404 ? null : ((await storesRes.json()) as { items: ManagedConnection[] }).items;
  const checklist = region(page, "Connections");
  for (const r of connectionChecklist(((await calRes.json()) as { items: CalendarConnection[] }).items, stores)) {
    await expectTexts(tid(checklist, `checklist-${r.id}`), [r.badge, r.detail]);
  }
  if (stores === null) await expectGone(tid(checklist, "checklist-shopify"));
  await expectGone(tid(page, "sample-badge"), tid(page, "demo-note"), region(page, "Wallet and usage"), page.getByText(/sample data/i));

  for (const p of ["/calendar", "/customers", "/inbox", "/agents", "/site"]) {
    await page.goto(p); await expect(page.getByRole("heading", { level: 1 })).toBeVisible(); await expectNoSample(page.getByRole("main"));
  }
  const hdr = (n: string) => page.getByRole("main").locator("header").filter({ has: h1(page, n) });
  await page.goto("/account/connections");
  await expectGone(tid(hdr("Connections"), "sample-badge"), tid(tid(page, "gcal-card"), "sample-badge"), region(page, "Other accounts"));
  await page.goto("/account/settings"); await expectGone(tid(hdr("Settings"), "sample-badge"), page.getByText("Coming soon"));
  await page.goto("/account/plan"); await expectNoSample(hdr("Plan"));
  await expect(btn(page, /^(Choose Studio|Opening Stripe…|Manage billing)$/)).toBeVisible();
  await page.goto("/agents");
  const fu = region(page, "Inquiry follow-up");
  await expect(tid(fu, "followup-state")).toBeVisible();
  await expect(tid(fu, "approval-note")).toContainText("Nothing is sent to a customer without it.");
  await expect(btn(fu, /^(Stop the agent|Resume)$/)).toBeEnabled();
  await page.goto("/account/settings");
  const business = region(page, "Business");
  await expect(business.getByLabel("Business name")).toBeEnabled();
  await expect(business.getByLabel("Business name")).not.toHaveValue("");
  await expect(btn(business, "Save changes")).toBeDisabled();
  // The opening hours save through the API with "Save changes" (business-profile.md BP-16); no other switch may appear here.
  await expect(page.getByRole("switch")).toHaveCount(7);
  await expect(page.getByRole("switch", { name: /^Open on (Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day$/ })).toHaveCount(7);
});

test("reloads and allows a retry when the API reports a concurrent update", async ({ page }, info) => {
  const title = info.project.name === "phone" ? "Engagement ring, oval sapphire halo" : "Signet ring with family crest";
  const stage = `${LIVE.webUrl}/api/v1/crm/deals/*/stage`;
  await page.route(stage, (r) => r.fulfill({ status: 409, json: apiError("Conflict", { reason: "concurrent_update" }) }));
  await openPipeline(page, info.project.name === "phone", "Design");
  const card = dealCard(page, title);
  const reloaded = waitDeals(page);
  await card.getByRole("combobox").selectOption({ label: "Deposit" }); await reloaded;
  await expect(pipeAlert(page)).toHaveText(`Someone changed ${title}. Reloaded.`);
  await expect(card.locator("option:checked")).toHaveText("Design");
  await expect(card.getByRole("combobox")).toBeEnabled();
  await page.unroute(stage);
  await card.getByRole("combobox").selectOption({ label: "Deposit" });
  await expectStatus(page, "Moved to Deposit.");
});

test("keeps a deal unmovable, and says so, when the reload after a conflict fails", async ({ page }, info) => {
  const title = info.project.name === "phone" ? "Engagement ring, oval sapphire halo" : "Signet ring with family crest";
  const stage = `${LIVE.webUrl}/api/v1/crm/deals/*/stage`;
  await page.route(stage, (r) => r.fulfill({ status: 409, json: apiError("Conflict", { reason: "stale_revision" }) }));
  await openPipeline(page, info.project.name === "phone", "Design");
  const card = dealCard(page, title);
  await expect(card).toBeVisible(); // Only the reload may fail: on desktop the first load can still be on its way here.
  let abort = true;
  await page.route(`${LIVE.webUrl}/api/v1/crm/deals?*`, (r) => (abort ? r.abort("connectionreset") : r.continue()));
  await card.getByRole("combobox").selectOption({ label: "Deposit" });
  const note = page.locator("#deal-reload-needed");
  await expect(note).toContainText("Someone changed this deal, but the board could not reload.", { timeout: 10_000 });
  await expectGone(page.getByText(/^Someone changed .+\. Reloaded\.$/));
  await expect(card.getByRole("combobox")).toBeDisabled();
  await expect(card.locator("option:checked")).toHaveText("Design");
  abort = false; await page.unroute(stage); await clickBtn(note, "Try again");
  await expect(pipeAlert(page)).toHaveText(`Someone changed ${title}. Reloaded.`);
  await expect(card.getByRole("combobox")).toBeEnabled(); await expectFetched(page);
  await card.getByRole("combobox").selectOption({ label: "Deposit" }); await expectStatus(page, "Moved to Deposit.");
});

test("does not retry a 429 and asks the owner to wait", async ({ page }) => {
  let calls = 0;
  await page.route(`${LIVE.webUrl}/api/v1/crm/contacts?*`, (r) => {
    calls += 1; return r.fulfill({ status: 429, json: apiError("Internal") });
  });
  await page.goto("/customers");
  await expectAlert(page.getByRole("main"), defaultMessage("rate_limited"), true);
  await page.waitForTimeout(1_500); expect(calls).toBe(1);
});

test("shows a signed-out screen, not Try again, when the API answers 401", async ({ page }) => {
  await page.route(`${LIVE.webUrl}/api/v1/**`, (r) => r.fulfill({ status: 401, json: apiError("Unauthorized") }));
  await page.goto("/customers");
  await expect(h1(page, "Your session ended")).toBeVisible();
  await expectGone(btn(page, "Try again"), lnk(page, /Maren Ashby/));
});

test("a tab stops when another tab signs in as someone else, and goes on only as the new person", async ({ page, context }, info) => {
  await page.goto("/customers");
  await expect(lnk(page, /Maren Ashby/)).toBeVisible();
  const other = await context.newPage();
  await signInThroughPage(other, "/", STAFF_EMAIL);
  // Nobody touches the first tab.
  await expect(h1(page, "This tab has stopped")).toBeVisible();
  await expectAlert(page.getByRole("main"), `as ${STAFF_EMAIL}. Nothing from the earlier session is kept here.`, true);
  await expectGone(lnk(page, /Maren Ashby/));
  await shot(page, "25-stopped-tab", info.project.name, LIVE_PREFIX);
  expect(await seriousAxe(page)).toEqual([]);
  await clickLnk(page, "Continue with the new sign-in");
  await expect(h1(page, "This week")).toBeVisible();
  await expect(h1(other, "This week")).toBeVisible();
});

test("a tab that comes back looks who is signed in, and only another company or person stops it", async ({ page }) => {
  await page.goto("/customers");
  await expect(lnk(page, /Maren Ashby/)).toBeVisible();
  const session = `${LIVE.webUrl}/api/session`, mine = await (await page.request.get(session)).json() as Record<string, unknown>;
  const comeBack = async () => {
    const looked = page.waitForResponse(session);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await looked;
  };
  for (const answer of [{ json: mine }, { status: 502, json: { error: "unavailable" } }]) {
    await page.route(session, (r) => r.fulfill(answer)); await comeBack(); await page.unroute(session);
    await expect(lnk(page, /Maren Ashby/)).toBeVisible();
  }
  await page.route(session, (r) => r.fulfill({ json: { ...mine, tenantId: randomUUID(), businessName: "Second Company" } }));
  await comeBack();
  await expect(h1(page, "This tab has stopped")).toBeVisible();
  await expectAlert(page.getByRole("main"), "Another tab signed in to Second Company", true);
});

test("pages a long customer list, searches all of it, and opens a customer it has not loaded", async ({ page }) => {
  const tenantId = "7a1c2b3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
  const fake = (i: number) => ({
    id: `5e0c1a2b-7d3f-4c8a-9b1e-${String(i).padStart(12, "0")}`, tenantId, displayName: `Customer ${String(i).padStart(4, "0")}`,
    email: null, phone: "+16465550100", consent: { email: null, sms: null },
    createdAt: "2026-10-01T12:00:00.000Z", updatedAt: "2026-10-01T12:00:00.000Z",
  });
  const searches: string[] = [];
  await page.route(`${LIVE.webUrl}/api/v1/crm/contacts?*`, (route) => {
    const u = new URL(route.request().url());
    const search = u.searchParams.get("search") ?? ""; searches.push(search);
    const [start, limit] = [Number(u.searchParams.get("cursor") ?? 0), Number(u.searchParams.get("limit") ?? 50)];
    const all = Array.from({ length: 2_500 }, (_, i) => fake(i + 1)).filter((x) => x.displayName.includes(search));
    const nextCursor = start + limit < all.length ? String(start + limit) : null;
    return route.fulfill({ json: { items: all.slice(start, start + limit), limit, offset: 0, nextOffset: null, nextCursor } });
  });
  await page.goto("/customers");
  const rows = page.getByRole("main").getByRole("listitem");
  await expect(rows).toHaveCount(50);
  await clickBtn(page, "Show more customers"); await expect(rows).toHaveCount(100);
  await page.getByLabel("Search customers").pressSequentially("2499", { delay: 40 });
  await expect(lnk(page, /Customer 2499/)).toBeVisible(); await expect(rows).toHaveCount(1);
  expect(searches.filter(Boolean)).toEqual(["2499"]);
  await page.goto(`/customers/${randomUUID()}`);
  await expect(h1(page, "Customer not found")).toBeVisible(); await expectGone(btn(page.getByRole("main"), "Try again"));
});

test("says sign-out did not finish and offers Try again until the server confirms it, and a 401 posts nothing", async ({ page }) => {
  const posts: string[] = [];
  let release = () => {};
  const held = new Promise<void>((r) => { release = r; });
  await page.route(`${LIVE.webUrl}/api/sign-out`, async (route) => {
    posts.push(route.request().method());
    if (posts.length === 1) { await held; return route.fulfill({ status: 502, json: { error: "unavailable" } }); }
    return posts.length === 2 ? route.abort("failed") : route.continue();
  });
  const unauthorized = `${LIVE.webUrl}/api/v1/**`;
  await page.route(unauthorized, (r) => r.fulfill({ status: 401, json: apiError("Unauthorized") }));
  await page.goto("/customers"); await expect(h1(page, "Your session ended")).toBeVisible();
  await page.waitForTimeout(500); expect(posts).toEqual([]);
  await page.unroute(unauthorized); await page.reload(); await expect(lnk(page, /Maren Ashby/)).toBeVisible();

  await clickSignOut(page);
  await expect(h1(page, "Signing out")).toBeVisible();
  await expect(page.getByRole("main").getByRole("status")).toHaveText("Ending your session…");
  await expect(btn(page, "Signing out…")).toHaveAttribute("aria-disabled", "true");
  await expectGone(lnk(page, /Maren Ashby/), tid(page, "signed-out"));
  expect(posts).toEqual(["POST"]); release();

  const alert = page.getByRole("main").getByRole("alert");
  await expect(alert).toHaveText("Sign-out did not finish. Try again.");
  await expectGone(h1(page, "You are signed out"), tid(page, "signed-out"));
  expect(await seriousAxe(page)).toEqual([]);

  const tryAgain = btn(page, "Try again");
  await tryAgain.click(); await expect.poll(() => posts.length).toBe(2);
  await expect(alert).toHaveText("Sign-out did not finish. Try again.");
  await expect(tryAgain).toBeFocused(); await expectGone(tid(page, "signed-out"));
  expect((await page.request.get("/api/session")).status()).toBe(200);

  const answered = page.waitForResponse((r) => r.url() === `${LIVE.webUrl}/api/sign-out`);
  await tryAgain.click(); expect((await answered).status()).toBe(204);
  await expect(h1(page, "You are signed out")).toBeVisible();
  await expectGone(tid(page, "signing-out"), alert);
  expect(posts).toEqual(["POST", "POST", "POST"]);
  await expect.poll(() => hasAuthCookie(page)).toBe(false);
  expect((await page.request.get("/api/v1/crm/contacts")).status()).toBe(401);
});
