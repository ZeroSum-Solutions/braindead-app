import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { signUnsubscribeToken } from "@zs/core";
import { PREVIOUS_UNSUBSCRIBE_SECRET, UNSUBSCRIBE_SECRET } from "./helpers.js";
import {
  countActions, countRows, ipSeq, listSuppressions, seedDelivery, supOf, useHarness, withHarness, type TenantSetup,
} from "./setup/t11-helpers.js";

const [NOT_FOUND, ONE_CLICK, nextIp] = [JSON.stringify({ error: { code: "NotFound", message: "Not found", details: {} } }),
  "List-Unsubscribe=One-Click", ipSeq()];
const getH = useHarness({
  limiterStore: "postgres",
  unsubscribe: {
    tokenSecrets: { current: UNSUBSCRIBE_SECRET, previous: PREVIOUS_UNSUBSCRIBE_SECRET }, clientIp: { header: "x-real-ip" },
    limits: { addressWrites: { limit: 3, windowMs: 600_000 }, addressReads: { limit: 3, windowMs: 600_000 } },
  },
});

async function send(token: string, opts: { method: "GET" | "POST"; body?: string; contentType?: string; from?: string }, app = getH().app) {
  const headers: Record<string, string> = { "X-Real-IP": opts.from ?? nextIp(),
    ...(opts.contentType ? { "Content-Type": opts.contentType } : {}) };
  const res = await app.request(`/public/v1/unsubscribe/${token}`,
    { method: opts.method, headers, ...(opts.body === undefined ? {} : { body: opts.body }) });
  return { status: res.status, headers: res.headers, text: await res.text() };
}
const view = (tok: string, from?: string) => send(tok, { method: "GET", ...(from ? { from } : {}) });
const oneClick = (tok: string, from?: string) =>
  send(tok, { method: "POST", body: ONE_CLICK, contentType: "application/x-www-form-urlencoded", ...(from ? { from } : {}) });
async function sent(tenant: TenantSetup, opts: { address?: string | null; channel?: "email" | "sms" } = {}) {
  const d = await seedDelivery(getH(), tenant, { channel: opts.channel ?? "email", address: opts.address, provider: "fake" });
  return { deliveryId: d.deliveryId, address: d.address,
    token: signUnsubscribeToken(UNSUBSCRIBE_SECRET, { tenantId: tenant.tenantId, deliveryId: d.deliveryId }) };
}

describe("unsubscribe (RFC 8058, D-9)", () => {
  it("GET renders self-contained form without side effects; POST records once, replays, rotates, caps size", async () => {
    const h = getH();
    const { token, address, deliveryId } = await sent(h.a);
    const before = { sup: await listSuppressions(h, h.a.tenantId), act: await countActions(h, h.a.tenantId) };
    for (let i = 0; i < 2; i += 1) {
      const page = await view(token);
      expect([page.status, page.headers.get("cache-control"), page.headers.get("referrer-policy"),
        /^text\/html/.test(page.headers.get("content-type") ?? ""),
        /default-src 'none'/.test(page.headers.get("content-security-policy") ?? ""),
        /<form method="post">/.test(page.text), /<script|<img|<link|https?:\/\//i.test(page.text), page.text.includes(token)])
        .toEqual([200, "no-store", "no-referrer", true, true, true, false, false]);
    }
    expect({ sup: await listSuppressions(h, h.a.tenantId), act: await countActions(h, h.a.tenantId) }).toEqual(before);

    const done = await oneClick(token);
    expect([done.status, done.headers.get("cache-control"), /unsubscribed/i.test(done.text),
      (await send(token, { method: "POST" })).status,
      (await send(token, { method: "POST", body: "", contentType: "application/x-www-form-urlencoded" })).status,
      await supOf(h, h.a.tenantId, address!), await countActions(h, h.a.tenantId)]).toEqual([200, "no-store", true, 200, 200,
      [{ channel: "email", address, reason: "unsubscribe", source: `email:${deliveryId}` }], before.act + 1]);

    const [rot, bigTarget] = [await sent(h.a), await sent(h.a)];
    const prevTok = signUnsubscribeToken(PREVIOUS_UNSUBSCRIBE_SECRET, { tenantId: h.a.tenantId, deliveryId: rot.deliveryId });
    const bigRes = await send(bigTarget.token,
      { method: "POST", body: `${ONE_CLICK}&x=${"y".repeat(9000)}`, contentType: "application/x-www-form-urlencoded" });
    expect([(await view(prevTok)).status, (await oneClick(prevTok)).status, bigRes.status,
      (await supOf(h, h.a.tenantId, rot.address!)).length, (await supOf(h, h.a.tenantId, bigTarget.address!)).length])
      .toEqual([200, 200, 413, 1, 0]);
  });

  it("answers shared 404 for forged/unusable/cross-tenant tokens; rate-limits in Postgres; 404s when off", async () => {
    const [h, address] = [getH(), `shared-${randomUUID().slice(0, 8)}@haldenrowe.example`];
    const [dA, dB, sms, unpinned] = [await sent(h.a, { address }), await sent(h.b, { address }),
      await sent(h.a, { channel: "sms", address: "+15555550123" }), await sent(h.a, { address: null })];
    const spliced = `zsu1_${Buffer.concat([Buffer.from(h.b.tenantId.replaceAll("-", ""), "hex"),
      Buffer.from(dA.token.slice(5), "base64url").subarray(16)]).toString("base64url")}`;
    const before = { a: await listSuppressions(h, h.a.tenantId), b: await listSuppressions(h, h.b.tenantId) };
    for (const tok of ["not-a-token", `zsu1_${"A".repeat(64)}`,
      signUnsubscribeToken(["other", "secret", "z".repeat(32)].join("-"), { tenantId: h.a.tenantId, deliveryId: dA.deliveryId }),
      dA.token.slice(0, -1) + (dA.token.endsWith("A") ? "B" : "A"),
      signUnsubscribeToken(UNSUBSCRIBE_SECRET, { tenantId: h.a.tenantId, deliveryId: randomUUID() }), sms.token, unpinned.token,
      signUnsubscribeToken(UNSUBSCRIBE_SECRET, { tenantId: h.a.tenantId, deliveryId: dB.deliveryId }), spliced])
      for (const res of [await view(tok), await oneClick(tok)])
        expect([res.status, res.text, res.headers.get("cache-control")], tok).toEqual([404, NOT_FOUND, "no-store"]);
    expect([{ a: await listSuppressions(h, h.a.tenantId), b: await listSuppressions(h, h.b.tenantId) }, (await oneClick(dA.token)).status,
      (await supOf(h, h.a.tenantId, address)).length, (await supOf(h, h.b.tenantId, address)).length]).toEqual([before, 200, 1, 0]);

    const [first, second, forgedIp, proxyIp] = [await sent(h.a), await sent(h.a), "192.0.2.77", "192.0.2.88"];
    for (let i = 0; i < 3; i += 1) expect((await send("zsu1_forged", { method: "POST", from: forgedIp })).status).toBe(404);
    const lim = await send("zsu1_forged", { method: "GET", from: forgedIp });
    expect([lim.status, JSON.parse(lim.text).error.code, /^\d+$/.test(lim.headers.get("retry-after") ?? ""),
      (await oneClick(first.token, forgedIp)).status]).toEqual([429, "RateLimited", true, 200]);
    for (let i = 0; i < 3; i += 1) expect((await oneClick(second.token, proxyIp)).status).toBe(200);
    expect([(await oneClick(second.token, proxyIp)).status, (await oneClick(second.token)).status,
      (await view(second.token, proxyIp)).status]).toEqual([429, 429, 200]);
    for (let i = 0; i < 5; i += 1) expect((await oneClick((await sent(h.a)).token, proxyIp)).status).toBe(200);
    expect(await countRows(h, "rate_limit_buckets", "count > 0")).toBeGreaterThanOrEqual(7);

    await withHarness(undefined, async (off) => {
      const tok = signUnsubscribeToken(UNSUBSCRIBE_SECRET, { tenantId: off.a.tenantId, deliveryId: randomUUID() });
      for (const method of ["GET", "POST"] as const) {
        const res = await send(tok, { method }, off.app);
        expect([res.status, JSON.parse(res.text).error.code]).toEqual([404, "NotFound"]);
      }
    });
  }, 30_000);
});
