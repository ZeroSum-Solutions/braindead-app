import { describe, expect, it } from "vitest";
import { FakeGmail } from "../../src/outreach/fake-gmail.js";
import { GmailRequestFailed } from "../../src/outreach/gmail-port.js";
import { buildRawMessage, type RawMessageInput } from "../../src/outreach/mime.js";

const clock = { now: () => new Date("2026-11-09T16:05:00.000Z") };
const msg = (change: Partial<RawMessageInput> = {}) => buildRawMessage({
  fromName: "Sam", fromAddress: "sam@sender.example", to: "pat@acme.example", subject: "Quick idea",
  body: "Hello\n", date: clock.now(), sendId: "send-1", unsubscribeUrl: "https://hub.example/u/t", ...change,
});
async function setup() {
  const fake = new FakeGmail(clock);
  const refresh = fake.addMailbox("sam@sender.example");
  return { fake, refresh, token: (await fake.oauth.refreshAccessToken(refresh)).accessToken };
}

describe("FakeGmail", () => {
  it("records sends with decoded headers/body and allows repeats (no idempotency key)", async () => {
    const { fake, token } = await setup();
    await fake.send(token, { raw: msg() }); await fake.send(token, { raw: msg() });
    expect(fake.sent).toHaveLength(2);
    expect(fake.sent[0]).toMatchObject({ mailbox: "sam@sender.example", to: "pat@acme.example", subject: "Quick idea", body: "Hello\n" });
    expect(fake.sent[0]!.headers["x-zs-ref"]).toBe("send-1");
    expect(fake.sent[0]!.headers["message-id"]).toMatch(/^<fake-\d+@mail\.fake\.example>$/);
  });

  it("joins a thread only with threadId, In-Reply-To, References, and matching subject", async () => {
    const { fake, token } = await setup();
    const first = await fake.send(token, { raw: msg() });
    const id = fake.sent[0]!.headers["message-id"]!;
    const re = (change: Partial<RawMessageInput>) => msg({ subject: "Re: Quick idea", inReplyTo: id, references: [id], ...change });
    expect((await fake.send(token, { raw: re({}), threadId: first.threadId })).threadId).toBe(first.threadId);
    for (const req of [
      { raw: re({}) }, { raw: re({ subject: "Re: Another" }), threadId: first.threadId },
      { raw: msg({ subject: "Re: Quick idea" }), threadId: first.threadId },
    ]) expect((await fake.send(token, req)).threadId).not.toBe(first.threadId);
  });

  it("plays scripted errors, timeout_before, and timeout_after", async () => {
    const { fake, token } = await setup();
    fake.script("sam@sender.example", "send",
      { status: 429 }, { status: 403, reason: "dailyLimitExceeded" }, "timeout_before", "timeout_after");
    for (const code of ["google_429", "google_403_dailylimitexceeded", "gmail_network"]) {
      await expect(fake.send(token, { raw: msg() })).rejects.toMatchObject({ code });
    }
    expect(fake.sent).toHaveLength(0);
    await expect(fake.send(token, { raw: msg() })).rejects.toBeInstanceOf(GmailRequestFailed);
    expect(fake.sent).toHaveLength(1);
    await fake.send(token, { raw: msg() });
    expect(fake.sent).toHaveLength(2);
  });

  it("pages history, expires cursors, filters headers, checks 401, scripts refresh and revoke", async () => {
    const { fake, refresh, token } = await setup();
    const start = fake.currentHistoryId("sam@sender.example");
    fake.setHistoryPageSize("sam@sender.example", 2);
    for (let n = 0; n < 5; n += 1) fake.receive("sam@sender.example", { from: `p${n}@acme.example` });
    const ids: string[] = [];
    let page = await fake.listHistory(token, { startHistoryId: start });
    for (;; ) {
      ids.push(...page.messages.map((m) => m.id));
      if (!page.nextPageToken) break;
      page = await fake.listHistory(token, { startHistoryId: start, pageToken: page.nextPageToken });
    }
    expect(ids).toHaveLength(5);
    expect((await fake.listHistory(token, { startHistoryId: page.historyId })).messages).toEqual([]);
    fake.expireHistoryThrough("sam@sender.example", Number(start) + 1);
    await expect(fake.listHistory(token, { startHistoryId: start })).rejects.toMatchObject({ code: "history_expired", status: 404 });

    const sent = await fake.send(token, { raw: msg() });
    const meta = await fake.getMessageHeaders(token, sent.id, ["X-Zs-Ref", "Message-ID"]);
    expect([Object.keys(meta!.headers).sort(), meta!.labelIds]).toEqual([["message-id", "x-zs-ref"], ["SENT"]]);
    expect(await fake.getMessageHeaders(token, "nope", ["From"])).toBeNull();
    expect(await fake.getThreadHeaders(token, "nope", ["From"])).toBeNull();
    expect(await fake.getThreadHeaders(token, sent.threadId, ["From"])).toHaveLength(1);
    await expect(fake.send("stale-token", { raw: msg() })).rejects.toMatchObject({ status: 401 });
    expect(await fake.getProfile(token)).toMatchObject({ emailAddress: "sam@sender.example" });

    fake.script("sam@sender.example", "refresh", { status: "invalid_grant" });
    await expect(fake.oauth.refreshAccessToken(refresh)).rejects.toMatchObject({ code: "invalid_grant" });
    await expect(fake.oauth.refreshAccessToken("unknown")).rejects.toMatchObject({ code: "invalid_grant" });
    await fake.oauth.refreshAccessToken(refresh);
    await fake.oauth.revoke(refresh);
    expect(fake.revoked).toEqual([refresh]);
  });
});
