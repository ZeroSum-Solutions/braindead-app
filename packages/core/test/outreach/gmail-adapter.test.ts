import { describe, expect, it } from "vitest";
import { createGmailClient, GMAIL_RESPONSE_LIMIT_BYTES } from "../../src/outreach/gmail.js";
import { GmailRequestFailed } from "../../src/outreach/gmail-port.js";

interface Seen { method: string; url: URL; headers: Record<string, string>; body: unknown; redirect: string | undefined }
function stub(respond: (seen: Seen) => Response | Promise<Response>) {
  const seen: Seen[] = [];
  const fetch = async (input: string, init: RequestInit) => {
    const e: Seen = {
      method: String(init.method), url: new URL(input), headers: init.headers as Record<string, string>,
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined, redirect: init.redirect,
    };
    seen.push(e);
    return respond(e);
  };
  return { seen, client: createGmailClient({ fetch, config: { baseUrl: "https://gmail.test" } }) };
}
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const TOKEN = "access-token-value", fail = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e as GmailRequestFailed);

describe("createGmailClient requests, errors and fetch guard (OS-15, OS-21, OS-25)", () => {
  it("sends raw/threadId with bearer header and reads message/thread/history/profile metadata", async () => {
    const s = stub(() => json(200, { id: "m1", threadId: "t1", labelIds: ["SENT"] }));
    expect(await s.client.send(TOKEN, { raw: "cmF3", threadId: "t0" })).toEqual({ id: "m1", threadId: "t1", labelIds: ["SENT"] });
    await s.client.send(TOKEN, { raw: "cmF3" });
    expect(s.seen[0]).toMatchObject({ method: "POST", redirect: "manual", body: { raw: "cmF3", threadId: "t0" } });
    expect([s.seen[0]!.url.pathname, s.seen[0]!.headers.Authorization, s.seen[1]!.body])
      .toEqual(["/gmail/v1/users/me/messages/send", `Bearer ${TOKEN}`, { raw: "cmF3" }]);
    for (const e of s.seen) expect(e.url.href).not.toContain(TOKEN);

    const msgStub = stub((r) => r.url.pathname.endsWith("/gone") ? json(404, { error: { code: 404 } })
      : json(200, { id: "m1", threadId: "t1", labelIds: ["INBOX"], payload: { headers: [
        { name: "From", value: "a@b.c" }, { name: "X-Zs-Ref", value: "ref-1" }, { name: "Received", value: "ignored" }] } }));
    expect(await msgStub.client.getMessageHeaders(TOKEN, "m1", ["From", "X-Zs-Ref"]))
      .toEqual({ id: "m1", threadId: "t1", labelIds: ["INBOX"], headers: { from: "a@b.c", "x-zs-ref": "ref-1" } });
    expect([msgStub.seen[0]!.method, msgStub.seen[0]!.url.pathname, msgStub.seen[0]!.url.searchParams.get("format"),
      msgStub.seen[0]!.url.searchParams.getAll("metadataHeaders"), await msgStub.client.getMessageHeaders(TOKEN, "gone", ["From"])])
      .toEqual(["GET", "/gmail/v1/users/me/messages/m1", "metadata", ["From", "X-Zs-Ref"], null]);

    const thrStub = stub((r) => r.url.pathname.endsWith("/gone") ? json(404, {}) : json(200, {
      messages: [{ id: "m1", threadId: "t1", labelIds: ["SENT"], payload: { headers: [{ name: "Message-ID", value: "<x@y>" }] } },
        { id: "m2", threadId: "t1" }],
    }));
    expect(await thrStub.client.getThreadHeaders(TOKEN, "t1", ["Message-ID"])).toEqual([
      { id: "m1", threadId: "t1", labelIds: ["SENT"], headers: { "message-id": "<x@y>" } },
      { id: "m2", threadId: "t1", labelIds: [], headers: {} }]);
    expect([thrStub.seen[0]!.url.pathname, thrStub.seen[0]!.url.searchParams.get("format"),
      await thrStub.client.getThreadHeaders(TOKEN, "gone", ["Message-ID"])]).toEqual(["/gmail/v1/users/me/threads/t1", "metadata", null]);

    const histStub = stub(() => json(200, {
      history: [{ id: "5", messagesAdded: [{ message: { id: "m1", threadId: "t1", labelIds: ["INBOX"] } },
        { message: { id: "m2", threadId: "t2" } }] }, { id: "6" }], nextPageToken: "next", historyId: "77",
    }));
    expect(await histStub.client.listHistory(TOKEN, { startHistoryId: "50", pageToken: "p1" })).toEqual({
      messages: [{ id: "m1", threadId: "t1", labelIds: ["INBOX"] }, { id: "m2", threadId: "t2", labelIds: [] }],
      historyId: "77", nextPageToken: "next",
    });
    expect(Object.fromEntries(histStub.seen[0]!.url.searchParams))
      .toEqual({ startHistoryId: "50", historyTypes: "messageAdded", maxResults: "100", pageToken: "p1" });
    expect(await fail(stub(() => json(404, {})).client.listHistory(TOKEN, { startHistoryId: "1" })))
      .toMatchObject({ code: "history_expired", retry: false, status: 404 });

    const profStub = stub(() => json(200, { emailAddress: "me@example.com", historyId: "123", messagesTotal: 9 }));
    expect([await profStub.client.getProfile(TOKEN), profStub.seen[0]!.url.pathname])
      .toEqual([{ emailAddress: "me@example.com", historyId: "123" }, "/gmail/v1/users/me/profile"]);
  });

  it.each<[number, string | null, boolean, unknown?]>([
    [400, "invalidArgument", false], [401, "authError", false], [403, "insufficientPermissions", false],
    [403, "rateLimitExceeded", true], [403, "userRateLimitExceeded", true], [403, "dailyLimitExceeded", false],
    [429, "rateLimitExceeded", true], [500, null, true, {}], [503, null, true, "not an object"],
  ])("maps %i %s without keeping response text", async (status, reason, retry, rawBody) => {
    const msg = "secret detail ya29.token-looking-text";
    const body = reason ? { error: { code: status, message: msg, errors: [{ message: msg, domain: "usageLimits", reason }] } } : rawBody;
    const err = await fail(stub(() => json(status, body)).client.send(TOKEN, { raw: "x" }));
    const low = reason?.toLowerCase() ?? null;
    expect(err).toBeInstanceOf(GmailRequestFailed);
    expect(err).toMatchObject({ code: low ? `google_${status}_${low}` : `google_${status}`, retry, status, reason: low });
    expect(JSON.stringify(err) + (err as Error).message).not.toMatch(/secret detail|ya29/);
  });

  it("maps thrown fetch/abort/bad JSON/oversize, rejects non-https, and blocks real Google calls", async () => {
    const net = await fail(createGmailClient({ fetch: async () => { throw new Error(`closed ${TOKEN}`); } }).send(TOKEN, { raw: "x" }));
    expect(net).toMatchObject({ code: "gmail_network", retry: true, status: null });
    expect(String((net as Error).message) + JSON.stringify(net)).not.toContain(TOKEN);

    const ctl = new AbortController();
    const abortClient = createGmailClient({
      fetch: async (_u, init) => {
        await new Promise((_, rej) => init.signal!.addEventListener("abort", () => rej(new Error("aborted"))));
        return json(200, {});
      },
    });
    const pending = fail(abortClient.send(TOKEN, { raw: "x" }, { signal: ctl.signal }));
    ctl.abort();
    expect(await pending).toMatchObject({ code: "gmail_network", retry: true });

    expect(await fail(stub(() => new Response("<html>", { status: 200 })).client.send(TOKEN, { raw: "x" })))
      .toMatchObject({ code: "gmail_unreadable_response", retry: true });
    const big = createGmailClient({ fetch: async () => new Response("x".repeat(GMAIL_RESPONSE_LIMIT_BYTES + 10), { status: 200 }) });
    expect(await fail(big.getProfile(TOKEN))).toMatchObject({ code: "gmail_response_too_large", retry: false });
    expect(() => createGmailClient({ config: { baseUrl: "http://gmail.example.com" } })).toThrow(/Invalid Gmail config/);
    expect(() => createGmailClient({ config: { baseUrl: "http://127.0.0.1:9999" } })).not.toThrow();

    const client = createGmailClient();
    for (const p of [
      client.getProfile(TOKEN), client.send(TOKEN, { raw: "x" }), fetch("https://oauth2.googleapis.com/token"),
      fetch("https://accounts.google.com/o/oauth2/v2/auth"), fetch(new URL("https://gmail.googleapis.com/gmail/v1/users/me/profile")),
    ]) await expect(p).rejects.toThrow("real_google_call_in_test");
    await expect(fetch("http://127.0.0.1:1/")).rejects.not.toThrow("real_google_call_in_test");
  });
});
