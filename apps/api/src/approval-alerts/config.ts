// Approval alerts env (approvals.md A-19). Never reads process.env.
import { z } from "zod";
import { publicPushKey, type PushKeys } from "@zs/core";
import { webPushPublicKeySchema } from "@zs/contracts";
import { int } from "../env-schema.js";
import { assertPinnedTls, caCertSchema, parseCronSwitch, type CronEnv } from "../delivery/worker-kit.js";

/** One push service gets this long. A run starts nothing that it could not wait for inside its budget, so the least one leaves time to find the work. */
export const PUSH_TIMEOUT_MS = 5_000;
const onSchema = z.object({
  APPROVAL_ALERTS_DATABASE_URL: z.string().min(1),
  APPROVAL_ALERTS_SERVICE_DATABASE_URL: z.string().min(1),
  DATABASE_CA_CERT: caCertSchema,
  APPROVAL_ALERTS_RUN_BUDGET_MS: int(10_000, 20_000).default(15_000),
  WEB_PUSH_PUBLIC_KEY: webPushPublicKeySchema,
  WEB_PUSH_PRIVATE_KEY: z.string().min(1),
  WEB_PUSH_CONTACT: z.string().max(200).regex(/^(?:mailto:[^\s@]+@[^\s@]+|https:\/\/\S+)$/, "Expected mailto:<address> or an https address"),
});
export interface ApprovalAlertsEnv {
  readonly runtimeDatabaseUrl: string; readonly serviceDatabaseUrl: string; readonly databaseCaCert: string | undefined;
  readonly keys: PushKeys; readonly budgetMs: number;
}
export const parseApprovalAlertsEnv = (env: Readonly<Record<string, string | undefined>>): CronEnv<ApprovalAlertsEnv> =>
  parseCronSwitch(env, "APPROVAL_ALERTS_WORKER", onSchema, (d) => {
    for (const name of ["APPROVAL_ALERTS_DATABASE_URL", "APPROVAL_ALERTS_SERVICE_DATABASE_URL"] as const) assertPinnedTls(name, d[name], d.DATABASE_CA_CERT);
    // A phone subscribed with the public half, so another private key would only earn refusals.
    if (publicPushKey(d.WEB_PUSH_PRIVATE_KEY) !== d.WEB_PUSH_PUBLIC_KEY)
      throw new Error("Invalid environment: WEB_PUSH_PRIVATE_KEY is not the private half of WEB_PUSH_PUBLIC_KEY");
    return {
      runtimeDatabaseUrl: d.APPROVAL_ALERTS_DATABASE_URL, serviceDatabaseUrl: d.APPROVAL_ALERTS_SERVICE_DATABASE_URL,
      databaseCaCert: d.DATABASE_CA_CERT, budgetMs: d.APPROVAL_ALERTS_RUN_BUDGET_MS,
      keys: { publicKey: d.WEB_PUSH_PUBLIC_KEY, privateKey: d.WEB_PUSH_PRIVATE_KEY, contact: d.WEB_PUSH_CONTACT },
    };
  });
