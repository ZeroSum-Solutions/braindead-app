// M5 configuration (google-calendar.md G-12): API GOOGLE_* vars and calendar worker env.
import { describe, expect, it } from "vitest";
import { generateSealKeyPair } from "@zs/core";
import { assertCalendarCronFits, parseCalendarEnv } from "../src/calendar/config.js";
import { parseServerEnv } from "../src/config.js";
import { PLACEHOLDER_CRON_SECRET } from "../src/delivery/config.js";
import {
  BASE_ENV, CA_CERT, checkBadEnv, checkMissing, checkWorkerCron, CRON_SECRET, DB_PW, LOCAL_SVC, REMOTE_SVC,} from "./api-test-kit.js";
import { SECRET } from "./helpers.js";
const keys = generateSealKeyPair();
const [CS, SS, PSS, CHS] = [["fake", "client", "z".repeat(20)].join("-"), ["test", "state", "s".repeat(32)].join("-"),
  ["test", "state", "p".repeat(32)].join("-"), ["test", "channel", "c".repeat(32)].join("-"),];
const GOOGLE: Record<string, string> = {
  GOOGLE_CLIENT_ID: "1234-fake.apps.googleusercontent.test", GOOGLE_CLIENT_SECRET: CS,
  GOOGLE_REDIRECT_URL: "https://api.haldenrowe.example/oauth/google/callback",
  GOOGLE_RETURN_URL: "https://app.haldenrowe.example/settings/calendar",
  GOOGLE_STATE_SECRET: SS, GOOGLE_TOKEN_PUBLIC_KEY: keys.publicKey, GOOGLE_CHANNEL_SECRET: CHS,};
const ON: Record<string, string> = {
  CALENDAR_WORKER: "on", CALENDAR_DATABASE_URL: LOCAL_SVC, GOOGLE_CLIENT_ID: GOOGLE.GOOGLE_CLIENT_ID!,
  GOOGLE_CLIENT_SECRET: CS, GOOGLE_TOKEN_PRIVATE_KEY: keys.privateKey, GOOGLE_CHANNEL_SECRET: CHS,};

describe("Google Calendar config (G-12)", () => {
  it("parses API GOOGLE_* env, refuses partial/invalid sets, never leaks secrets", () => {
    expect([parseServerEnv(BASE_ENV).google, parseServerEnv({ ...BASE_ENV, GOOGLE_CLIENT_ID: "", GOOGLE_STATE_SECRET: "" }).google,
      parseServerEnv({
        ...BASE_ENV, GOOGLE_TOKEN_PRIVATE_KEY: keys.privateKey, GOOGLE_WEBHOOK_URL: "https://x.test", GOOGLE_EVENT_TITLE: "B",
      }).google,]).toEqual([null, null, null]);
    const g = parseServerEnv({ ...BASE_ENV, ...GOOGLE }).google!;
    expect(g).toMatchObject({
      client: { clientId: GOOGLE.GOOGLE_CLIENT_ID, clientSecret: CS, redirectUrl: GOOGLE.GOOGLE_REDIRECT_URL },
      returnUrl: GOOGLE.GOOGLE_RETURN_URL, stateSecrets: { current: SS }, channelSecret: CHS,});
    expect([Object.keys(g.client).sort(), "previous" in g.stateSecrets, g.tokenPublicKey.asymmetricKeyType, g.tokenPublicKey.type])
      .toEqual([["clientId", "clientSecret", "redirectUrl"], false, "x25519", "public"]);
    const local = "http://127.0.0.1:9911";
    expect(parseServerEnv({
      ...BASE_ENV, ...GOOGLE, GOOGLE_STATE_PREVIOUS_SECRET: PSS, GOOGLE_OAUTH_BASE_URL: local, GOOGLE_TOKEN_BASE_URL: local,
      GOOGLE_API_BASE_URL: local, GOOGLE_REDIRECT_URL: "http://localhost:8787/oauth/google/callback",
    }).google).toMatchObject({
      client: { oauthBaseUrl: local, tokenBaseUrl: local, apiBaseUrl: local, redirectUrl: "http://localhost:8787/oauth/google/callback" },
      stateSecrets: { current: SS, previous: PSS },});
    const secrets = [CS, SS, PSS, CHS, keys.publicKey, keys.privateKey, SECRET, "q".repeat(600), ["short", "s".repeat(10)].join("-")];
    const short = secrets.at(-1)!;
    checkMissing(parseServerEnv, { ...BASE_ENV, ...GOOGLE }, Object.keys(GOOGLE), secrets,
      (k) => new RegExp(`^Invalid environment: .*${k}: is required`));
    checkBadEnv(parseServerEnv, BASE_ENV, [[{ GOOGLE_STATE_PREVIOUS_SECRET: PSS }, /GOOGLE_CLIENT_ID.*GOOGLE_CLIENT_SECRET/],
      [{ GOOGLE_API_BASE_URL: "https://www.googleapis.com" }, /GOOGLE_REDIRECT_URL/],
    ], secrets);
    checkBadEnv(parseServerEnv, { ...BASE_ENV, ...GOOGLE }, [
      [{ GOOGLE_REDIRECT_URL: "http://api.haldenrowe.example/oauth/google/callback" }, /must use https/],
      [{ GOOGLE_REDIRECT_URL: "/oauth/google/callback" }, /must be a URL/],
      [{ GOOGLE_REDIRECT_URL: `https://u:${short}@api.test/cb` }, /^Invalid environment/],
      [{ GOOGLE_RETURN_URL: "ftp://app.haldenrowe.example" }, /must use https/],
      [{ GOOGLE_RETURN_URL: "https://user:pw@app.haldenrowe.example" }, /credentials/],
      [{ GOOGLE_STATE_SECRET: short }, /GOOGLE_STATE_SECRET: must be at least 32/],
      [{ GOOGLE_STATE_PREVIOUS_SECRET: short }, /GOOGLE_STATE_PREVIOUS_SECRET: must be at least 32/],
      [{ GOOGLE_CHANNEL_SECRET: "x".repeat(31) }, /GOOGLE_CHANNEL_SECRET: must be at least 32/],
      [{ GOOGLE_TOKEN_PUBLIC_KEY: "bm90IGEga2V5" }, /DER SPKI/],
      [{ GOOGLE_TOKEN_PUBLIC_KEY: keys.privateKey }, /GOOGLE_TOKEN_PUBLIC_KEY/],
      [{ GOOGLE_TOKEN_PUBLIC_KEY: short }, /^Invalid environment/], [{ GOOGLE_CLIENT_SECRET: "q".repeat(600) }, /^Invalid environment/],
      [{ GOOGLE_CLIENT_ID: "x".repeat(513) }, /at most 512/],
      [{ GOOGLE_OAUTH_BASE_URL: "http://accounts.google.example" }, /must use https/],
      [{ GOOGLE_TOKEN_BASE_URL: "nope" }, /GOOGLE_TOKEN_BASE_URL/],
      [{ GOOGLE_API_BASE_URL: "http://www.googleapis.example" }, /GOOGLE_API_BASE_URL/],
    ], secrets);
  });

  it("parses calendar worker env, enforces cron cap, TLS, CRON_SECRET, and secret redaction", () => {
    expect([
      parseCalendarEnv({}), parseCalendarEnv({ CALENDAR_WORKER: "off", CALENDAR_DATABASE_URL: "bad", GOOGLE_TOKEN_PRIVATE_KEY: "x" }),
      parseCalendarEnv({ CRON_SECRET }), parseCalendarEnv({ BILLING_WORKER: "on", DELIVERY_WORKER: "on" }),]).toEqual([
      { runner: null, cronSecret: null }, { runner: null, cronSecret: null },
      { runner: null, cronSecret: CRON_SECRET }, { runner: null, cronSecret: null },]);
    const p = parseCalendarEnv({ ...ON, CRON_SECRET });
    expect(p.cronSecret).toBe(CRON_SECRET);
    expect(p.runner).toMatchObject({
      serviceDatabaseUrl: LOCAL_SVC, databaseCaCert: undefined, channelSecret: CHS,
      webhookUrl: undefined, eventTitle: undefined, budgetMs: 20_000, intervalMs: 60_000,
      client: { clientId: ON.GOOGLE_CLIENT_ID, clientSecret: CS },});
    expect([Object.keys(p.runner!.client).sort(), p.runner!.privateKey.type, p.runner!.privateKey.asymmetricKeyType])
      .toEqual([["clientId", "clientSecret"], "private", "x25519"]);
    const local = "http://127.0.0.1:9911";
    expect(parseCalendarEnv({
      ...ON, GOOGLE_WEBHOOK_URL: "https://api.haldenrowe.example/webhooks/google/calendar", GOOGLE_EVENT_TITLE: "  Busy  ",
      CALENDAR_RUN_BUDGET_MS: "5000", CALENDAR_INTERVAL_MS: "120000",
      GOOGLE_OAUTH_BASE_URL: local, GOOGLE_TOKEN_BASE_URL: local, GOOGLE_API_BASE_URL: local,}).runner).toMatchObject({
      webhookUrl: "https://api.haldenrowe.example/webhooks/google/calendar", eventTitle: "Busy", budgetMs: 5_000, intervalMs: 120_000,
      client: { oauthBaseUrl: local, tokenBaseUrl: local, apiBaseUrl: local },});
    expect(parseCalendarEnv({ ...ON, GOOGLE_WEBHOOK_URL: "", GOOGLE_EVENT_TITLE: "" }).runner)
      .toMatchObject({ webhookUrl: undefined, eventTitle: undefined });
    const shortCron = ["cron", "s".repeat(10)].join("-");
    const shortChan = ["channel", "k".repeat(10)].join("-");
    const secrets = [shortCron, shortChan, DB_PW, CRON_SECRET, CS, CHS, keys.privateKey, keys.publicKey];
    checkMissing(parseCalendarEnv, ON, [
      "CALENDAR_DATABASE_URL", "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "GOOGLE_TOKEN_PRIVATE_KEY", "GOOGLE_CHANNEL_SECRET",
    ], secrets);
    checkBadEnv(parseCalendarEnv, ON, [
      ...["ON", "true", "1", "yes", ""].map((v) => [{ CALENDAR_WORKER: v }, /CALENDAR_WORKER must be on or off/] as const),
      ...["CALENDAR_DATABASE_URL", "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "GOOGLE_TOKEN_PRIVATE_KEY", "GOOGLE_CHANNEL_SECRET"]
        .map((k) => [{ [k]: "" }, new RegExp(k)] as const), [{ GOOGLE_TOKEN_PRIVATE_KEY: keys.publicKey }, /DER PKCS#8/],
      [{ GOOGLE_TOKEN_PRIVATE_KEY: "bm90IGEga2V5" }, /GOOGLE_TOKEN_PRIVATE_KEY/],
      [{ GOOGLE_TOKEN_PRIVATE_KEY: keys.privateKey.slice(0, -4) }, /^Invalid environment/],
      [{ GOOGLE_CHANNEL_SECRET: "x".repeat(31) }, /at least 32/], [{ GOOGLE_CHANNEL_SECRET: shortChan }, /^Invalid environment/],
      [{ GOOGLE_WEBHOOK_URL: "http://api.haldenrowe.example/webhooks/google/calendar" }, /https URL/],
      [{ GOOGLE_EVENT_TITLE: "   " }, /must not be blank/], [{ GOOGLE_EVENT_TITLE: "x".repeat(201) }, /GOOGLE_EVENT_TITLE/],
      [{ GOOGLE_API_BASE_URL: "http://www.googleapis.example" }, /must use https/],
      [{ CALENDAR_RUN_BUDGET_MS: "999" }, /CALENDAR_RUN_BUDGET_MS/], [{ CALENDAR_RUN_BUDGET_MS: "600001" }, /CALENDAR_RUN_BUDGET_MS/],
      [{ CALENDAR_INTERVAL_MS: "abc" }, /CALENDAR_INTERVAL_MS/], [{ CALENDAR_INTERVAL_MS: "0" }, /^Invalid environment/],
      [{ CALENDAR_DATABASE_URL: REMOTE_SVC }, /DATABASE_CA_CERT is required/],
      [{ CALENDAR_DATABASE_URL: REMOTE_SVC, DATABASE_CA_CERT: "bad" }, /DATABASE_CA_CERT/],
      [{ CALENDAR_DATABASE_URL: `${REMOTE_SVC}?sslmode=no-verify`, DATABASE_CA_CERT: CA_CERT }, /query string/],
      [{ CALENDAR_DATABASE_URL: `${LOCAL_SVC}?host=db.abcd.supabase.co` }, /DATABASE_CA_CERT is required/],
      [{ CRON_SECRET: shortCron }, /CRON_SECRET must be at least 32/],
      [{ CRON_SECRET: PLACEHOLDER_CRON_SECRET }, /\.env\.example placeholder/],
      [{ CALENDAR_WORKER: undefined, CRON_SECRET: shortCron }, /^Invalid environment/],
      [{ CALENDAR_WORKER: undefined, CRON_SECRET: PLACEHOLDER_CRON_SECRET }, /\.env\.example placeholder/],], secrets);
    checkWorkerCron(parseCalendarEnv, assertCalendarCronFits, ON, "CALENDAR_DATABASE_URL", "CALENDAR_RUN_BUDGET_MS");
  });
});
