// POST /webhooks/google/calendar (google-calendar.md G-8): channel token checked before DB work.
import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { channelToken, type GoogleClient } from "@zs/core";
import { asService, createRuntimePool, createScopedDatabase } from "@zs/db";
import { expectErr } from "./api-test-kit.js";
import { calendarApp, CHANNEL_SECRET, googleConfig } from "./calendar-fixtures.js";
import { clock, createApiHarness, type ApiHarness } from "./helpers.js";
const UNAUTH = { error: { code: "Unauthorized", message: "Invalid channel token", details: {} } };
const google = new Proxy({}, { get: () => () => { throw new Error("Google was called"); } }) as GoogleClient;
let h: ApiHarness; let app: ReturnType<typeof calendarApp>;
beforeAll(async () => { h = await createApiHarness(); app = calendarApp(h, { clock, googleCalendar: googleConfig(google) }); });
afterAll(async () => h?.close());
interface Push { channelId?: string | null; token?: string | null; number?: string | null; state?: string | null; body?: string }
const push = async (target: ReturnType<typeof calendarApp>, o: Push = {}) => {
  const cId = o.channelId === undefined ? randomUUID() : o.channelId;
  const tok = o.token === undefined ? (cId ? channelToken(CHANNEL_SECRET, cId) : null) : o.token;
  const num = o.number === undefined ? "1" : o.number; const st = o.state === undefined ? "sync" : o.state;
  const headers: Record<string, string> = {
    "X-Goog-Resource-ID": "fake-resource",...(cId !== null ? { "X-Goog-Channel-ID": cId } : {}),
    ...(tok !== null ? { "X-Goog-Channel-Token": tok } : {}),...(num !== null ? { "X-Goog-Message-Number": num } : {}),
    ...(st !== null ? { "X-Goog-Resource-State": st } : {}),};
  const res = await target.request("/webhooks/google/calendar",
    { method: "POST", headers, ...(o.body === undefined ? {} : { body: o.body }) });
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) as unknown : null };
};
const stored = () => asService(h.database.servicePool, async (tx) => (await tx.query<{
  channel_id: string; message_number: string; resource_state: string; received_at: Date; processed_at: Date | null;
}>("SELECT channel_id,message_number,resource_state,received_at,processed_at FROM calendar_push_notifications"
  + " ORDER BY channel_id,message_number")).rows);

describe("POST /webhooks/google/calendar (G-8)", () => {
  it("dedupes pushes, checks tokens/headers/size, handles DB 503 and unconfigured 404", async () => {
    const cId = randomUUID();
    expect(await push(app, { channelId: cId, number: "1", state: "sync" }))
      .toMatchObject({ status: 200, body: { received: true, stored: true } });
    expect((await stored()).filter((r) => r.channel_id === cId))
      .toEqual([{ channel_id: cId, message_number: "1", resource_state: "sync", received_at: clock.now(), processed_at: null }]);
    expect(await push(app, { channelId: cId, number: "1", state: "sync" })).toMatchObject({ status: 200, body: { stored: false } });
    expect(await push(app, { channelId: cId, number: "2", state: "exists", body: "ignored" }))
      .toMatchObject({ status: 200, body: { stored: true } });
    expect((await stored()).filter((r) => r.channel_id === cId).map((r) => [r.message_number, r.resource_state]))
      .toEqual([["1", "sync"], ["2", "exists"]]);
    expect(await push(app, { channelId: cId.toUpperCase(), token: channelToken(CHANNEL_SECRET, cId), number: "2" }))
      .toMatchObject({ status: 200, body: { stored: false } });
    expect((await push(app, { body: "x".repeat(8 * 1024) })).status).toBe(413);
    const before = await stored();
    const other = ["other", "channel", "o".repeat(32)].join("-");
    const right = channelToken(CHANNEL_SECRET, cId);
    for (const o of [{ channelId: cId, token: null }, { channelId: cId, token: "" },
      { channelId: cId, token: channelToken(other, cId) }, { channelId: cId, token: channelToken(CHANNEL_SECRET, randomUUID()) },
      { channelId: cId, token: `${right.slice(0, -1)}${right.endsWith("A") ? "B" : "A"}` },
      { channelId: cId, token: `${right}x` }, { channelId: cId, token: "é".repeat(43) },
      { channelId: null, token: right }, { channelId: "not-a-uuid", token: channelToken(CHANNEL_SECRET, "not-a-uuid") },
    ] as Push[]) expect(await push(app, o)).toMatchObject({ status: 401, body: UNAUTH });
    for (const o of [{ number: null }, { number: "-1" }, { number: "1.5" }, { number: "9".repeat(19) },
      { state: null }, { state: "EXISTS" }, { state: "x".repeat(41) },] as Push[]) expectErr(await push(app, o), 400, "ValidationFailed");
    expect(await stored()).toEqual(before);
    const closed = createServer();
    await new Promise<void>((r) => closed.listen(0, "127.0.0.1", r));
    const port = (closed.address() as { port: number }).port;
    await new Promise((r) => closed.close(r));
    const pool = createRuntimePool({
      connectionString: `postgres://zs_runtime@127.0.0.1:${port}/postgres`, max: 1, connectionTimeoutMs: 500, onError: () => undefined,
    });
    try {
      const down = calendarApp(h, { clock, googleCalendar: googleConfig(google), db: createScopedDatabase(pool) });
      const ch = randomUUID();
      const res = await push(down, { channelId: ch, number: "7" });
      expect([res.status, res.headers.get("retry-after")]).toEqual([503, "1"]);
      expect(res.body).toEqual({ error: { code: "Unavailable", message: "Service unavailable", details: {} } });
      expect((await push(down, { channelId: ch, token: null })).status).toBe(401);
      expect((await push(app, { channelId: ch, number: "7" })).body).toEqual({ received: true, stored: true });
    } finally { await pool.end(); }
    expectErr(await push(calendarApp(h, { clock })), 404, "NotFound");
    expect((await push(h.app)).status).toBe(404);
  });
});
