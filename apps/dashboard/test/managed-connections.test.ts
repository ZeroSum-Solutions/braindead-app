// Shopify card rules (connections.md C-4, C-5, C-11, C-13, C-18).
import { connectErrorReasonSchema } from "@zs/contracts";
import { describe, expect, it, vi } from "vitest";
import type { ManagedConnection, ManagedConnectOutcome } from "../src/lib/api";
import { ApiError } from "../src/lib/api/errors";
import {
  CANCELLED_MESSAGE, CONFIRM_EXPIRED_MESSAGE, CONNECTED_MESSAGE, DISCONNECT_AGENTS, DISCONNECT_WHAT,
  DisconnectPendingError, GRANT_CHANGED_MESSAGE, RETURN_REASONS, REVOKE_FAILED_MESSAGE, SHOP_DOMAIN_HELP,
  STATUS_POLL_MS, STATUS_POLLS, cancelNotice, confirmErrorNotice, connectErrorMessage, currentConnections,
  disconnectForNativeInstall, forgetPending, needsReauthorize, parseShopDomain, pendingRemembered,
  pollConnectStatus, reauthorizeMessage, reconnectPath, reconnectStore, rememberPending, returnNotice, waitUntilDisconnected,
} from "../src/lib/managed-connections";

const DOM = "halden-rowe.myshopify.com";
const conn = (status: ManagedConnection["status"], extra: Partial<ManagedConnection> = {}): ManagedConnection => ({
  id: "b7d9f1a3-5c7e-4a9b-8d1f-000000000001", toolkit: "shopify", accountLabel: "Halden Rowe", accountDomain: DOM,
  status, reauthorizeReason: status === "reauthorize" ? "auth_error" : null, revokeFailed: false,
  readBlocked: false, lastCheckedAt: "2026-11-06T12:00:00.000Z", createdAt: "2026-11-05T12:00:00.000Z", ...extra, });
const KINDS: Record<number, ConstructorParameters<typeof ApiError>[0]> = {
  400: "validation", 403: "forbidden", 404: "not_found", 409: "conflict", 429: "rate_limited", };
const err = (status: number, code: string, details: Record<string, unknown> = {}) =>
  new ApiError(KINDS[status]!, `server said ${code}`, status, code, details);

describe("managed connections", () => { it.each([ [DOM, DOM], [`  Halden-Rowe.MyShopify.com `, DOM], [`https://${DOM}/admin?x=1`, DOM],
    ["halden-rowe", DOM], [`http://${DOM}#top`, DOM], ["", null], ["   ", null], ["example.com", null],
    [`${DOM}.evil.test`, null], [`evil.test/${DOM}`, null], ["-bad.myshopify.com", null],
    ["a b.myshopify.com", null], ["https://", null],
  ])("parseShopDomain %j -> %j", (typed, want) => { expect(parseShopDomain(typed)).toBe(want); });

  it("maps return, confirm, connect, cancel notices, list rules, and disconnect wording (C-13)", () => {
    for (const s of ["confirm", "pending", null, "surprise"]) expect(returnNotice(s, null)).toBeNull();
    expect(returnNotice("connected", null)).toEqual({ tone: "success", message: CONNECTED_MESSAGE });
    for (const r of [...connectErrorReasonSchema.options, "unavailable"] as const) {
      expect(returnNotice("error", r), r).toEqual({ tone: "error", message: RETURN_REASONS[r] });
    }
    for (const r of ["<script>", "constructor", "__proto__", "toString", null]) {
      expect(returnNotice("error", r)?.message, String(r)).toBe("Shopify could not be connected. Try again from this page.");
    }
    expect(confirmErrorNotice(new TypeError("network"))).toBeNull();
    for (const [e, msg] of [ [err(409, "Conflict", { reason: "grant_changed" }), GRANT_CHANGED_MESSAGE],
      [err(404, "NotFound"), CONFIRM_EXPIRED_MESSAGE], [err(403, "Forbidden"), RETURN_REASONS.forbidden],
      [err(409, "Conflict", { reason: "already_connected" }), "This store is already connected."],
      [err(409, "Conflict"), RETURN_REASONS.conflict], ] as const) expect(confirmErrorNotice(e)?.message).toBe(msg);
    for (const [e, msg] of [ [err(404, "NotFound"), "Shopify connections are not set up on this server yet."],
      [err(403, "Forbidden"), "Only an owner can connect Shopify."], [err(429, "RateLimited"), RETURN_REASONS.rate_limited],
      [err(409, "Conflict", { reason: "already_connected" }), "This store is already connected."],
      [err(400, "ValidationError"), SHOP_DOMAIN_HELP], [new Error("x"), "Something went wrong. Try again."],
    ] as const) expect(connectErrorMessage(e)).toBe(msg);
    expect(cancelNotice({ cancelled: true, revokeFailed: false })).toEqual({ tone: "info", message: CANCELLED_MESSAGE });
    const f = cancelNotice({ cancelled: true, revokeFailed: true });
    expect([f.tone, f.message.includes(CANCELLED_MESSAGE), f.message.includes(REVOKE_FAILED_MESSAGE)]).toEqual(["error", true, true]);
    const items = [conn("active"), conn("disconnected"), conn("disconnecting"), conn("reauthorize")];
    expect(currentConnections(items).map((i) => i.status)).toEqual(["active", "disconnecting", "reauthorize"]);
    expect([needsReauthorize(items), needsReauthorize([conn("active"), conn("disconnecting")])]).toEqual([true, false]);
    expect([needsReauthorize([]), needsReauthorize(undefined)]).toEqual([false, false]);
    const failed = conn("disconnected", { revokeFailed: true });
    const later = (s: ManagedConnection["status"], id: string) => conn(s, { id, createdAt: "2026-11-07T12:00:00.000Z" });
    const rev = later("disconnected", "b7d9f1a3-5c7e-4a9b-8d1f-000000000002");
    const act = later("active", "b7d9f1a3-5c7e-4a9b-8d1f-000000000003");
    const revFail = { ...rev, revokeFailed: true };
    const other = { ...act, accountDomain: "other-shop.myshopify.com" };
    const older = { ...act, createdAt: "2026-11-04T12:00:00.000Z" };
    expect([ currentConnections([failed, conn("disconnected")]), currentConnections([rev, failed]), currentConnections([act, failed]),
      currentConnections([revFail, failed]), currentConnections([other, failed]), currentConnections([failed, older]),
    ]).toEqual([[failed], [], [act], [revFail], [other, failed], [failed, older]]);
    for (const [r, w] of [
      ["provider_status", "needs approval again"], ["auth_error", "no longer accepts"], [null, "Shopify access ended"], ] as const) {
      expect(reauthorizeMessage(r)).toContain(w);
      expect(reauthorizeMessage(r)).toContain("Agents cannot read this store's orders");
    }
    expect(DISCONNECT_WHAT).toBe("Disconnecting stops our access and asks Shopify to remove the app's access.");
    expect(DISCONNECT_WHAT).not.toMatch(/revoked|removed Shopify|guarantee/i);
    expect(DISCONNECT_AGENTS).toContain("Agents can no longer read");
    expect(REVOKE_FAILED_MESSAGE).toMatch(/did not confirm.*Shopify admin.*Settings, then Apps/s);
  });

  it("polls status, persists pending flag, waits on reconnect, and picks reconnectPath (C-4, C-5, C-18)", async () => {
    let clk = 0; const at: number[] = [];
    const five = vi.fn(async (): Promise<ManagedConnectOutcome> => { at.push(clk); return { connection: "pending" }; });
    expect(await pollConnectStatus(five, { sleep: async (ms) => { clk += ms; } })).toBe("timeout");
    expect([five.mock.calls.length, STATUS_POLLS, STATUS_POLL_MS, at]).toEqual([5, 5, 2_000, [2_000, 4_000, 6_000, 8_000, 10_000]]);
    const waits: number[] = [];
    const ans: ManagedConnectOutcome[] = [{ connection: "pending" }, { connection: "pending" }, { connection: "confirm" }];
    const chk = vi.fn(async () => ans.shift()!);
    expect(await pollConnectStatus(chk, { sleep: async (ms) => { waits.push(ms); } })).toEqual({ connection: "confirm" });
    expect([chk.mock.calls.length, waits]).toEqual([3, [STATUS_POLL_MS, STATUS_POLL_MS, STATUS_POLL_MS]]);
    let stop = false; let n = 0;
    const mid = vi.fn(async (): Promise<ManagedConnectOutcome> => ({ connection: "pending" }));
    expect(await pollConnectStatus(mid, { sleep: async () => { if (++n === 2) stop = true; }, stopped: () => stop })).toBe("stopped");
    expect(mid).toHaveBeenCalledTimes(1); stop = false;
    const early = vi.fn(async (): Promise<ManagedConnectOutcome> => ({ connection: "pending" }));
    expect(await pollConnectStatus(early, { sleep: async () => { stop = true; }, stopped: () => stop })).toBe("stopped");
    expect(early).not.toHaveBeenCalled();
    await expect(pollConnectStatus(async () => { throw new Error("down"); }, { sleep: async () => undefined })).rejects.toThrow("down");
    const data = new Map<string, string>();
    const s = { getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => void data.set(k, v), removeItem: (k: string) => void data.delete(k), };
    expect(pendingRemembered(s, 1_000)).toBe(false); rememberPending(s, 1_000);
    expect([pendingRemembered(s, 1_000 + 9 * 60_000), pendingRemembered(s, 1_000 + 10 * 60_000)]).toEqual([true, false]);
    forgetPending(s); expect(pendingRemembered(s, 1_000)).toBe(false);
    s.setItem("zs-managed-pending", "soon"); expect(pendingRemembered(s, 1_000)).toBe(false);
    const bad = () => { throw new Error("x"); };
    for (const st of [undefined, { getItem: bad, setItem: bad, removeItem: bad }]) {
      expect(() => { rememberPending(st, 1); forgetPending(st); }).not.toThrow();
      expect(pendingRemembered(st, 1)).toBe(false);
    }
    const instant = { sleep: async () => undefined, polls: 4, delayMs: 1 };
    const mk = (first: () => Promise<ManagedConnection>, list: () => Promise<ManagedConnection[]>) => ({
      disconnectManagedConnection: vi.fn(first), listManagedConnections: vi.fn(list),
      startManagedConnect: vi.fn(async () => ({ authorizeUrl: "https://connect.example/x" })), });
    const log: string[] = []; const reads = [[conn("disconnecting")], [conn("disconnecting")], [conn("disconnected")]];
    const api = mk(async () => { log.push("d"); return conn("disconnecting"); },
      async () => { log.push(`l:${reads[0]![0]!.status}`); return reads.shift()!; });
    expect(await reconnectStore(api, conn("reauthorize"), "key-1", instant)).toEqual({ authorizeUrl: "https://connect.example/x" });
    expect(log).toEqual(["d", "l:disconnecting", "l:disconnecting", "l:disconnected"]);
    expect(api.disconnectManagedConnection).toHaveBeenCalledWith(conn("reauthorize").id, { idempotencyKey: "key-1" });
    expect(api.startManagedConnect).toHaveBeenCalledWith("shopify", DOM);
    const now = mk(async () => conn("disconnected"), async () => []);
    await reconnectStore(now, conn("reauthorize"), "key-1", instant);
    expect([now.listManagedConnections.mock.calls.length, now.startManagedConnect.mock.calls.length]).toEqual([0, 1]);
    const stuck = mk(async () => conn("disconnecting"), async () => [conn("disconnecting")]);
    await expect(reconnectStore(stuck, conn("reauthorize"), "key-1", instant)).rejects.toBeInstanceOf(DisconnectPendingError);
    expect([stuck.listManagedConnections.mock.calls.length, stuck.startManagedConnect.mock.calls.length]).toEqual([4, 0]);
    expect(connectErrorMessage(new DisconnectPendingError())).toMatch(/still disconnecting/i);
    const failApi = mk(async () => { throw err(403, "Forbidden"); }, async () => []);
    await expect(reconnectStore(failApi, conn("reauthorize"), "key-1", instant)).rejects.toMatchObject({ kind: "forbidden" });
    expect(failApi.startManagedConnect).not.toHaveBeenCalled();
    await expect(waitUntilDisconnected(conn("active").id, async () => [], instant)).resolves.toBeUndefined();
    expect([ reconnectPath({ tier: "composio" }, "native"), reconnectPath({ tier: "native" }, "native"),
      reconnectPath({}, "native"), reconnectPath({ tier: "composio" }, "off"), reconnectPath({}, "off"),
    ]).toEqual(["native_install", "reopen", "reopen", "composio", "composio"]);
    for (const st of ["pending", "unknown"] as const) for (const tier of ["composio", "native", undefined] as const) {
      expect(reconnectPath(tier ? { tier } : {}, st)).toBe("none");
    }
    const calls: string[] = [];
    await disconnectForNativeInstall({ disconnectManagedConnection: async () => { calls.push("d"); return conn("disconnecting"); },
      listManagedConnections: async () => { calls.push("l"); return [conn("disconnected")]; },
    }, { id: conn("active").id }, "key", { sleep: async () => undefined });
    expect(calls).toEqual(["d", "l"]);
    const never = { disconnectManagedConnection: async () => conn("disconnecting"),
      listManagedConnections: async () => [conn("disconnecting")], };
    await expect(disconnectForNativeInstall(never, { id: conn("active").id }, "key", { ...instant, polls: 2, delayMs: 0 }))
      .rejects.toBeInstanceOf(DisconnectPendingError);
  });
});
