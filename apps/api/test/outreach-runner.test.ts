// Outreach runner (outreach-sequencer.md OS-10, OS-13, OS-21): env parse, cron route, FakeGmail run.
import { randomUUID } from "node:crypto";
import { outreachProspectPageSchema } from "@zs/contracts";
import { FakeGmail, generateSealKeyPair, parseSealPrivateKey } from "@zs/core";
import { describe, expect, it } from "vitest";
import { assertOutreachCronFits, outreachSendEnabled, parseOutreachEnv } from "../src/outreach/config.js";
import { createOutreachRunner } from "../src/outreach/runner.js";
import { parseServerEnv } from "../src/config.js";
import { BASE_ENV, checkBadEnv, checkMissing, CRON_SECRET, cronSuite } from "./api-test-kit.js";
import { call, createApiHarness, type ApiHarness } from "./helpers.js";
import { CAMPAIGNS, createCampaign, seedOutreachMailbox } from "./outreach-shared.js";
const SIGNING = ["test", "unsubscribe", "s".repeat(32)].join("-"), pair = generateSealKeyPair(), TENANT = randomUUID();
const BASE: Record<string, string | undefined> = {
  CRON_SECRET, OUTREACH_WORKER: "on", OUTREACH_DATABASE_URL: "postgres://svc:pw@127.0.0.1:55432/postgres",
  OUTREACH_RUNTIME_DATABASE_URL: "postgres://app:pw@127.0.0.1:55432/postgres", OUTREACH_TENANTS: TENANT,
  OUTREACH_GOOGLE_CLIENT_ID: "client-id.example", OUTREACH_GOOGLE_CLIENT_SECRET: "client-secret-value",
  OUTREACH_TOKEN_PRIVATE_KEY: pair.privateKey, UNSUBSCRIBE_TOKEN_SECRET: SIGNING,
  DELIVERY_UNSUBSCRIBE_BASE_URL: "https://api.example.test/unsubscribe",
};
const env = (extra: Record<string, string | undefined> = {}) => parseOutreachEnv({ ...BASE, ...extra });

describe("outreachSendEnabled & parseOutreachEnv (OS-10, OS-13, OS-21)", () => {
  it("checks sendEnabled, off switch, defaults, cron budget, API OUTREACH_TENANTS, required keys and redaction", () => {
    for (const [v, exp] of [
      ["true", true], [undefined, false], ["", false], ["TRUE", false], ["True", false],
      ["1", false], ["yes", false], [" true", false], ["true ", false], ["false", false], ["on", false],
    ] as const) {
      expect(outreachSendEnabled(v)).toBe(exp);
      if (v !== undefined) expect(env({ OUTREACH_SEND_ENABLED: v }).runner?.sendEnabled).toBe(exp);
    }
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
    expect(parseServerEnv(BASE_ENV).outreach).toBeNull();
    expect(parseServerEnv({ ...BASE_ENV, OUTREACH_TENANTS: TENANT }).outreach).toEqual({ tenants: [TENANT] });
    expect(() => parseServerEnv({ ...BASE_ENV, OUTREACH_TENANTS: "nope" })).toThrow(/OUTREACH_TENANTS/);
    checkMissing(parseOutreachEnv, BASE, [
      "OUTREACH_DATABASE_URL", "OUTREACH_RUNTIME_DATABASE_URL", "OUTREACH_TENANTS", "OUTREACH_GOOGLE_CLIENT_ID",
      "OUTREACH_GOOGLE_CLIENT_SECRET", "OUTREACH_TOKEN_PRIVATE_KEY", "UNSUBSCRIBE_TOKEN_SECRET", "DELIVERY_UNSUBSCRIBE_BASE_URL",
    ], [], (k) => new RegExp(k));
    checkBadEnv(parseOutreachEnv, BASE, [
      [{ OUTREACH_TENANTS: "" }, /OUTREACH_TENANTS/], [{ OUTREACH_TENANTS: "not-a-uuid" }, /OUTREACH_TENANTS/],
      [{ OUTREACH_DATABASE_URL: "postgres://svc:pw@db.example.test:5432/postgres" }, /DATABASE_CA_CERT/],
      [{ OUTREACH_RUNTIME_DATABASE_URL: "postgres://app:pw@db.example.test:5432/postgres" }, /DATABASE_CA_CERT/],
      [{ OUTREACH_TOKEN_PRIVATE_KEY: "AAAA-secret-looking-value" }, /OUTREACH_TOKEN_PRIVATE_KEY/],
    ], ["AAAA-secret-looking-value"]);
  });
});

describe("GET /cron/outreach & FakeGmail run", () => {
  cronSuite({ path: "/cron/outreach", killSwitch: "OUTREACH_WORKER", name: "Outreach", summary: { counts: { sent: 1 } } });
  it("sends nothing when off and one email per tick when on", async () => {
    const allowed: string[] = [], clock = { ms: Date.parse("2026-11-09T16:00:00.000Z") };
    const fake = new FakeGmail({ now: () => new Date(clock.ms) }), addr = "owner-a@zerosum-solutions.com";
    const h: ApiHarness = await createApiHarness({ outreach: { tenants: allowed } });
    try {
      allowed.push(h.a.tenantId); fake.addMailbox(addr);
      const mb = await seedOutreachMailbox(h, h.a.tenantId, addr, pair.publicKey);
      const c = await createCampaign(h, mb, {
        name: "Runner campaign",
        steps: [{ subject: "Idea for {{company}}", body: "Hi {{first_name}}, a quick idea.", delayBusinessDays: 0 }],
      });
      await call(h.app, "POST", `${CAMPAIGNS}/${c.id}/prospects`, {
        token: h.a.token, key: randomUUID(),
        body: { prospects: [{ email: "pat@acme.example", firstName: "Pat", company: "Acme" },
          { email: "lee@globex.example", firstName: "Lee", company: "Globex" }] },
      });
      const asked = await call(h.app, "POST", `${CAMPAIGNS}/${c.id}/activation`, { token: h.a.token, key: randomUUID() });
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
      const ps = outreachProspectPageSchema.parse((await call(h.app, "GET", `${CAMPAIGNS}/${c.id}/prospects`, { token: h.a.token })).body);
      expect([fake.sent.length, ps.items.map((p) => p.status).includes("completed")]).toEqual([0, false]);
      const summary = await runner(true).run();
      expect([summary.counts !== undefined, fake.sent.length]).toEqual([true, 1]);
      expect(fake.sent[0]!.to.toLowerCase()).toMatch(/pat@acme\.example|lee@globex\.example/);
    } finally { await h.close(); }
  });
});
