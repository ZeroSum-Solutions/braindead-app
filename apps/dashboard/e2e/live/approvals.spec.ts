// The approvals queue against the real API: another person asks, the owner decides (approvals.md A-11, A-12, A-17).
import { randomUUID } from "node:crypto";
import type { APIRequestContext } from "@playwright/test";
import {
  btn, clickBtn, clickLnk, expectGone, expectIdle, expectNoOverflow, expectStatus, expectTids, h1, lnk, openPage, seriousAxe, shot, tid,
} from "../helpers";
import { LIVE } from "./env";
import { expect, lastSignInLink, ownerEmail, STAFF_EMAIL, test } from "./fixtures";
import { bearer, LIVE_PREFIX, postAsOther, requestSignInLink } from "./helpers";

const TOBIAS = { name: "Tobias Wren", email: "tobias.wren@example.com" };
async function tobiasId(request: APIRequestContext) {
  const res = await request.get(`${LIVE.apiUrl}/v1/crm/contacts?limit=100`, { headers: bearer(process.env.ZS_LIVE_OTHER_TOKEN!) });
  const found = ((await res.json()) as { items: { id: string; email: string | null }[] }).items.find((c) => c.email === TOBIAS.email);
  if (!found) throw new Error(`No seeded customer ${TOBIAS.name}`);
  return found.id;
}

test("an owner approves a colleague's reply and rejects another request from the queue", async ({ page, request }, info) => {
  await openPage(page, "/", "This week");
  await expect(lnk(page, /Nothing to approve/)).toBeVisible();

  const [contactId, bookingId, tag] = [await tobiasId(request), randomUUID(), randomUUID().slice(0, 6)];
  const [subject, body] = [`Your signet ring (${tag})`, `Hi Tobias,\n\nthe engraving is done. Come by any day this week. (${tag})`];
  expect((await postAsOther(request, "/v1/inbox/replies", { contactId, subject, body })).status()).toBe(201);
  const payload = { bookingId, resourceId: randomUUID(), startsAt: "2030-01-07T15:00:00.000Z" };
  expect((await postAsOther(request, "/v1/approvals", {
    action: { actionType: "booking.create", target: { type: "booking", id: bookingId }, payload }, summary: `Hold a slot (${tag})`,
  })).status()).toBe(201);

  await page.reload();
  await clickLnk(page, /2 approvals waiting/);
  await expect(h1(page, "Approvals")).toBeVisible();
  await expectIdle(page);
  const cards = tid(page, "approval-card");
  await expect(cards).toHaveCount(2);
  const [booking, send] = [cards.nth(0), cards.nth(1)];
  await expectTids(send, { "approval-channel": "Email", "approval-subject": subject });
  await expectTids(send, { "approval-to": TOBIAS.name, "approval-body": body, "approval-requester": STAFF_EMAIL }, true);
  await expect(tid(send, "approval-to")).toContainText(TOBIAS.email);
  await expectTids(booking, { "approval-action": "booking.create" });
  await expectTids(booking, { "approval-target": bookingId, "approval-payload": payload.resourceId, "approval-summary": tag }, true);
  await expectGone(btn(booking, /^Approve/));
  await expect(booking).toContainText("no screen shows it yet. You can only reject it here.");
  await expectNoOverflow(page);
  expect(await seriousAxe(page)).toEqual([]);
  await shot(page, "24-approvals", info.project.name, LIVE_PREFIX);

  await clickBtn(send, /^Approve/);
  await expectStatus(page, "Approved. The message is queued to send.");
  await expect(cards).toHaveCount(1);
  await clickBtn(cards, /^Reject/);
  await expectStatus(page, "Rejected. Nothing changed.");
  await expectGone(cards);
  await openPage(page, "/", "This week");
  await expect(lnk(page, /Nothing to approve/)).toBeVisible();
  await openPage(page, `/inbox/c_${contactId}`, "Inbox");
  await expect(tid(page.locator("[data-entry=reply]").filter({ hasText: tag }), "reply-status")).toHaveText("Approved and queued");
});

test("the link of an alert opens its approval after the owner signs in", async ({ anonymousPage: page, request }) => {
  const ids: string[] = [];
  for (let i = 0; i < 2; i += 1) {
    const bookingId = randomUUID(), res = await postAsOther(request, "/v1/approvals", {
      action: { actionType: "booking.create", target: { type: "booking", id: bookingId }, payload: { bookingId, resourceId: randomUUID(), startsAt: "2030-01-07T15:00:00.000Z" } },
      summary: `Hold slot ${i}` });
    expect(res.status()).toBe(201);
    ids.push(((await res.json()) as { result: { id: string } }).result.id);
  }
  await page.goto(`/approvals?approval=${ids[0]}`);
  await expect(h1(page, "You are signed out")).toBeVisible();
  await clickLnk(page, "Sign in", true);
  await expect(h1(page, /^Sign in$/)).toBeVisible();
  await requestSignInLink(page, ownerEmail());
  await page.goto((await lastSignInLink())!);
  await expect(page).toHaveURL(new RegExp(`/approvals\\?approval=${ids[0]}$`));
  const cards = tid(page, "approval-card");
  await expect(cards).toHaveCount(2);
  await expect(cards.first()).toHaveAttribute("data-approval", ids[0]!);
  await expect(cards.first()).toBeFocused();
});
