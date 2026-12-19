// Outreach runner env (outreach-sequencer.md OS-10, OS-13, OS-21). Never reads process.env.
import type { KeyObject } from "node:crypto";
import { z } from "zod";
import { parseOutreachTenants, parseSealPrivateKey, type GoogleClientConfig } from "@zs/core";
import { PLACEHOLDER_UNSUBSCRIBE_TOKEN_SECRET } from "../config.js";
import { sealKeyVariable, secureUrlVariable, signingSecretVariable } from "../calendar/google-env.js";
import { int } from "../env-schema.js";
import { assertCronBudgetFits, assertPinnedTls, caCertSchema, parseCronSwitch } from "../delivery/worker-kit.js";

const REQ = "is required when OUTREACH_WORKER=on";
const onSchema = z.object({
  OUTREACH_DATABASE_URL: z.string({ error: REQ }).min(1),
  OUTREACH_RUNTIME_DATABASE_URL: z.string({ error: REQ }).min(1), DATABASE_CA_CERT: caCertSchema,
  OUTREACH_TENANTS: z.string({ error: REQ }).transform((value, ctx) => {
    try {
      const tenants = parseOutreachTenants(value);
      if (tenants.length === 0) throw new Error("empty");
      return tenants;
    } catch { ctx.addIssue({ code: "custom", message: "must hold at least one comma-separated tenant UUID" }); return z.NEVER; }
  }),
  OUTREACH_GOOGLE_CLIENT_ID: z.string({ error: REQ }).min(1, REQ).max(512, "must be at most 512 characters"),
  OUTREACH_GOOGLE_CLIENT_SECRET: z.string({ error: REQ }).min(1, REQ).max(512, "must be at most 512 characters"),
  GOOGLE_TOKEN_BASE_URL: secureUrlVariable("GOOGLE_TOKEN_BASE_URL", REQ).optional(),
  OUTREACH_GMAIL_BASE_URL: secureUrlVariable("OUTREACH_GMAIL_BASE_URL", REQ).optional(),
  OUTREACH_TOKEN_PRIVATE_KEY: sealKeyVariable(parseSealPrivateKey, "must be base64 of the DER PKCS#8 of an X25519 private key", REQ),
  UNSUBSCRIBE_TOKEN_SECRET: signingSecretVariable(REQ)
    .refine((v) => v !== PLACEHOLDER_UNSUBSCRIBE_TOKEN_SECRET, "is still the .env.example placeholder"),
  DELIVERY_UNSUBSCRIBE_BASE_URL: z.url({ protocol: /^https$/, error: "must be an https URL" }),
  OUTREACH_MAILBOX_DAILY_LIMIT: int(1, 50).default(20), OUTREACH_SENDS_PER_TICK: int(1, 5).default(1),
  OUTREACH_MIN_GAP_MS: int(0, 86_400_000).default(240_000), OUTREACH_PROBE_DELAY_MS: int(0, 86_400_000).default(120_000),
  OUTREACH_RUN_BUDGET_MS: int(1, 600_000).default(20_000),
});

export interface OutreachRunnerEnv {
  readonly serviceDatabaseUrl: string; readonly runtimeDatabaseUrl: string; readonly databaseCaCert: string | undefined;
  readonly tenants: readonly string[]; readonly client: GoogleClientConfig; readonly gmailBaseUrl: string | undefined;
  readonly privateKey: KeyObject; readonly sendEnabled: boolean;
  readonly unsubscribe: { readonly secret: string; readonly baseUrl: string };
  readonly mailboxDailyLimit: number; readonly sendsPerTick: number;
  readonly minGapMs: number; readonly probeDelayMs: number; readonly budgetMs: number;
}
export interface OutreachEnv { readonly runner: OutreachRunnerEnv | null; readonly cronSecret: string | null }

export const outreachSendEnabled = (value: string | undefined): boolean => value === "true";
export const assertOutreachCronFits = (r: OutreachRunnerEnv | null) => assertCronBudgetFits("OUTREACH_RUN_BUDGET_MS", r);
export const checkOutreachDatabaseUrl = (name: string, url: string, ca?: string): void => { assertPinnedTls(name, url, ca); };

export const parseOutreachEnv = (env: Readonly<Record<string, string | undefined>>): OutreachEnv =>
  parseCronSwitch(env, "OUTREACH_WORKER", onSchema, (d, raw) => {
    assertPinnedTls("OUTREACH_DATABASE_URL", d.OUTREACH_DATABASE_URL, d.DATABASE_CA_CERT);
    assertPinnedTls("OUTREACH_RUNTIME_DATABASE_URL", d.OUTREACH_RUNTIME_DATABASE_URL, d.DATABASE_CA_CERT);
    return {
      serviceDatabaseUrl: d.OUTREACH_DATABASE_URL, runtimeDatabaseUrl: d.OUTREACH_RUNTIME_DATABASE_URL,
      databaseCaCert: d.DATABASE_CA_CERT, tenants: d.OUTREACH_TENANTS,
      client: {
        clientId: d.OUTREACH_GOOGLE_CLIENT_ID, clientSecret: d.OUTREACH_GOOGLE_CLIENT_SECRET,
        ...(d.GOOGLE_TOKEN_BASE_URL === undefined ? {} : { tokenBaseUrl: d.GOOGLE_TOKEN_BASE_URL }),
      },
      gmailBaseUrl: d.OUTREACH_GMAIL_BASE_URL, privateKey: d.OUTREACH_TOKEN_PRIVATE_KEY,
      sendEnabled: outreachSendEnabled(raw.OUTREACH_SEND_ENABLED),
      unsubscribe: { secret: d.UNSUBSCRIBE_TOKEN_SECRET, baseUrl: d.DELIVERY_UNSUBSCRIBE_BASE_URL },
      mailboxDailyLimit: d.OUTREACH_MAILBOX_DAILY_LIMIT, sendsPerTick: d.OUTREACH_SENDS_PER_TICK,
      minGapMs: d.OUTREACH_MIN_GAP_MS, probeDelayMs: d.OUTREACH_PROBE_DELAY_MS, budgetMs: d.OUTREACH_RUN_BUDGET_MS,
    };
  }, { stripEmpty: true });
