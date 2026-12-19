// Outreach runner (outreach-sequencer.md OS-10, OS-13, OS-21): env parse, cron route, FakeGmail run.
import { randomUUID } from "node:crypto";
import { outreachCampaignOutputSchema, outreachProspectPageSchema } from "@zs/contracts";
import { FakeGmail, generateSealKeyPair, parseSealPrivateKey } from "@zs/core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { cronRoutes } from "../src/delivery/cron.js";
import { assertOutreachCronFits, outreachSendEnabled, parseOutreachEnv } from "../src/outreach/config.js";
import { createOutreachRunner } from "../src/outreach/runner.js";
import { parseServerEnv } from "../src/config.js";
import { call, createApiHarness, type ApiHarness } from "./helpers.js";
import { campaignBody, seedOutreachMailbox } from "./outreach-shared.js";

const CRON_SECRET = ["test", "cron", "c".repeat(32)].join("-");
const SIGNING = ["test", "unsubscribe", "s".repeat(32)].join("-");
const pair = generateSealKeyPair(), TENANT = randomUUID();
const BASE: Record<string, string | undefined> = {
  CRON_SECRET, OUTREACH_WORKER: "on", OUTREACH_DATABASE_URL: "postgres://svc:pw@127.0.0.1:55432/postgres",
  OUTREACH_RUNTIME_DATABASE_URL: "postgres://app:pw@127.0.0.1:55432/postgres", OUTREACH_TENANTS: TENANT,
  OUTREACH_GOOGLE_CLIENT_ID: "client-id.example", OUTREACH_GOOGLE_CLIENT_SECRET: "client-secret-value",
  OUTREACH_TOKEN_PRIVATE_KEY: pair.privateKey, UNSUBSCRIBE_TOKEN_SECRET: SIGNING,
  DELIVERY_UNSUBSCRIBE_BASE_URL: "https://api.example.test/unsubscribe",
};
const env = (extra: Record<string, string | undefined> = {}) => parseOutreachEnv({ ...BASE, ...extra });
const srv = (extra: Record<string, string> = {}): Record<string, string | undefined> => ({
  DATABASE_URL: "postgres://zs_runtime@127.0.0.1:55432/zs_dev", SESSION_CHECK: "local-stub",
  JWT_VERIFIER: "hs256", JWT_SECRET: ["test", "secret", "x".repeat(32)].join("-"), ...extra,
});

describe("outreachSendEnabled & parseOutreachEnv (OS-10, OS-13, OS-21)", () => {
  it.each([
    ["true", true], [undefined, false], ["", false], ["TRUE", false], ["True", false],
    ["1", false], ["yes", false], [" true", false], ["true ", false], ["false", false], ["on", false],
  ])("%j -> %s", (value, expected) => {
    expect(outreachSendEnabled(value)).toBe(expected);
    if (value !== undefined) expect(env({ OUTREACH_SEND_ENABLED: value }).runner?.sendEnabled).toBe(expected);
  });

  it("handles off switch, defaults, cron budget fit, and API OUTREACH_TENANTS", () => {
    expect(parseOutreachEnv({})).toEqual({ runner: null, cronSecret: null });
    expect(parseOutreachEnv({ OUTREACH_WORKER: "off", CRON_SECRET }).runner).toBeNull();
    expect(() => parseOutreachEnv({ OUTREACH_WORKER: "yes" })).toThrow(/on or off/);
    const { runner, cronSecret } = env();
    expect([cronSecret, runner?.privateKey.asymmetricKeyType, parseSealPrivateKey(pair.privateKey).type])
      .toEqual([CRON_SECRET, "x25519", "private"]);
    expect(runner).toMatchObject({
      tenants: [TENANT], sendEnabled: false, mailboxDailyLimit: 20,
      sendsPerTick: 1, minGapMs: 240_000, probeDelayMs: 120_000, budgetMs: 20_000,
    });
    expect(() => assertOutreachCronFits(env({ OUTREACH_RUN_BUDGET_MS: "25000" }).runner)).toThrow(/OUTREACH_RUN_BUDGET_MS/);
    expect(() => assertOutreachCronFits(env({ OUTREACH_RUN_BUDGET_MS: "20000" }).runner)).not.toThrow();
    expect(() => assertOutreachCronFits(null)).not.toThrow();
    expect(parseServerEnv(srv()).outreach).toBeNull();
    expect(parseServerEnv(srv({ OUTREACH_TENANTS: TENANT })).outreach).toEqual({ tenants: [TENANT] });
    expect(() => parseServerEnv(srv({ OUTREACH_TENANTS: "nope" }))).toThrow(/OUTREACH_TENANTS/);
  });

  it.each([
    "OUTREACH_DATABASE_URL", "OUTREACH_RUNTIME_DATABASE_URL", "OUTREACH_TENANTS", "OUTREACH_GOOGLE_CLIENT_ID",
    "OUTREACH_GOOGLE_CLIENT_SECRET", "OUTREACH_TOKEN_PRIVATE_KEY", "UNSUBSCRIBE_TOKEN_SECRET", "DELIVERY_UNSUBSCRIBE_BASE_URL",
  ])("requires %s", (name) => { expect(() => env({ [name]: undefined })).toThrow(new RegExp(name)); });

  it("rejects empty/bad tenants, remote DB without CA, and bad keys without printing values", () => {
    for (const [over, re] of [
      [{ OUTREACH_TENANTS: "" }, /OUTREACH_TENANTS/],
      [{ OUTREACH_TENANTS: "not-a-uuid" }, /OUTREACH_TENANTS/],
      [{ OUTREACH_DATABASE_URL: "postgres://svc:pw@db.example.test:5432/postgres" }, /DATABASE_CA_CERT/],
      [{ OUTREACH_RUNTIME_DATABASE_URL: "postgres://app:pw@db.example.test:5432/postgres" }, /DATABASE_CA_CERT/],
    ] as const) expect(() => env(over)).toThrow(re);
    try { env({ OUTREACH_TOKEN_PRIVATE_KEY: "AAAA-secret-looking-value" }); } catch (e) {
      expect(String(e)).toMatch(/OUTREACH_TOKEN_PRIVATE_KEY/); expect(String(e)).not.toContain("AAAA-secret-looking-value");
    }
  });
});

describe("GET /cron/outreach & FakeGmail run", () => {
  const cron = (cfg: Omit<Parameters<typeof cronRoutes>[0], "path" | "killSwitch" | "name">, auth?: string) =>
    cronRoutes({ ...cfg, path: "/cron/outreach", killSwitch: "OUTREACH_WORKER", name: "Outreach" })
      .request("/cron/outreach", auth === undefined ? {} : { headers: { Authorization: auth } });

  it("guards auth, answers ran:false when off, and runs once returning counts", async () => {
    const run = vi.fn(async () => ({ counts: { sent: 1 } }));
    expect((await cron({ cronSecret: null, runner: { run } }, `Bearer ${CRON_SECRET}`)).status).toBe(404);
    expect((await cron({ cronSecret: CRON_SECRET, runner: { run } })).status).toBe(401);
    expect((await cron({ cronSecret: CRON_SECRET, runner: { run } }, `Bearer ${CRON_SECRET}x`)).status).toBe(401);
    expect(run).not.toHaveBeenCalled();
    const off = await cron({ cronSecret: CRON_SECRET, runner: null }, `Bearer ${CRON_SECRET}`);
    expect([off.status, await off.json()]).toEqual([200, { ran: false, reason: "OUTREACH_WORKER is off" }]);
    const ok = await cron({ cronSecret: CRON_SECRET, runner: { run } }, `Bearer ${CRON_SECRET}`);
    expect([ok.status, await ok.json(), run.mock.calls.length]).toEqual([200, { ran: true, counts: { sent: 1 } }, 1]);
  });

  it("sends nothing when off and one email per tick when on", async () => {
    const allowed: string[] = [], clock = { ms: Date.parse("2026-11-09T16:00:00.000Z") };
    const fake = new FakeGmail({ now: () => new Date(clock.ms) }), addr = "owner-a@zerosum-solutions.com";
    const h: ApiHarness = await createApiHarness({ outreach: { tenants: allowed } });
    try {
      allowed.push(h.a.tenantId); fake.addMailbox(addr);
      const mb = await seedOutreachMailbox(h, h.a.tenantId, addr, pair.publicKey);
      const c = await call(h.app, "POST", "/v1/outreach/campaigns", {
        token: h.a.token, key: randomUUID(),
        body: campaignBody(mb, {
          name: "Runner campaign",
          steps: [{ subject: "Idea for {{company}}", body: "Hi {{first_name}}, a quick idea.", delayBusinessDays: 0 }],
        }),
      });
      const cid = outreachCampaignOutputSchema.parse(c.body).result.id;
      await call(h.app, "POST", `/v1/outreach/campaigns/${cid}/prospects`, {
        token: h.a.token, key: randomUUID(),
        body: {
          prospects: [
            { email: "pat@acme.example", firstName: "Pat", company: "Acme" },
            { email: "lee@globex.example", firstName: "Lee", company: "Globex" },
          ],
        },
      });
      const asked = await call(h.app, "POST", `/v1/outreach/campaigns/${cid}/activation`, { token: h.a.token, key: randomUUID() });
      await call(h.app, "POST", `/v1/approvals/${(asked.body as { approvalId: string }).approvalId}/approve`, {
        token: h.a.token, key: randomUUID(), body: {},
      });
      const runner = (sendEnabled: boolean) => createOutreachRunner({
        servicePool: h.database.pool, db: h.database.db, gmail: fake, oauth: fake.oauth,
        clock: { now: () => new Date(clock.ms) }, generateId: randomUUID,
        config: {
          privateKey: parseSealPrivateKey(pair.privateKey), tenants: allowed, sendEnabled, sendsPerTick: 1,
          minGapMs: 0, probeDelayMs: 0, unsubscribeBaseUrl: "https://api.example.test/unsubscribe", unsubscribeSecret: SIGNING,
        },
      });
      await runner(false).run();
      const pRes = await call(h.app, "GET", `/v1/outreach/campaigns/${cid}/prospects`, { token: h.a.token });
      const ps = outreachProspectPageSchema.parse(pRes.body);
      expect([fake.sent.length, ps.items.map((p) => p.status).includes("completed")]).toEqual([0, false]);
      const summary = await runner(true).run();
      expect([summary.counts !== undefined, fake.sent.length]).toEqual([true, 1]);
      expect(fake.sent[0]!.to.toLowerCase()).toMatch(/pat@acme\.example|lee@globex\.example/);
    } finally { await h.close(); }
  });
});
