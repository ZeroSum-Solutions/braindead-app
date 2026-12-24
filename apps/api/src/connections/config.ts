// Connections worker env (connections.md C-2, C-3, C-7, C-9, C-21..C-24, C-32). Never reads process.env.
import { parseSealKeys, type ShopifySealKeys } from "@zs/core";
import { z } from "zod";
import { formatIssues, optPair, secureUrlVariable, signingSecretVariable } from "../calendar/google-env.js";
import { assertPinnedTls, caCertSchema, nonEmpty, parseCronSecret, pickNonEmpty } from "../delivery/worker-kit.js";
import { switchSchema } from "../env-schema.js";
import { assertServiceKey } from "../supabase-auth-admin.js";

const REQ = "is required when any CONNECTIONS_ variable is set", SREQ = "is required when any SHOPIFY_ variable is set";
const sealKey = (n: string) => z.string({ error: SREQ }).regex(/^[A-Za-z0-9+/]{43}=$/, `${n} must be 32 bytes of base64`);
const keyId = (error?: string) =>
  z.string(error ? { error } : undefined).regex(/^[A-Za-z0-9_-]{1,32}$/, "must be 1 to 32 letters, digits, - or _");

const schema = z.object({
  COMPOSIO_API_KEY: z.string({ error: REQ }).min(1, REQ).max(512),
  CONNECTIONS_ENV: z.enum(["production", "preview"], { error: "must be production or preview" }),
  CONNECTIONS_INTERNAL_SECRET: signingSecretVariable(REQ), CONNECTIONS_INTERNAL_PREVIOUS_SECRET: signingSecretVariable(REQ).optional(),
  CONNECTIONS_DATABASE_URL: z.string({ error: REQ }).min(1, REQ), DATABASE_CA_CERT: caCertSchema,
  CONNECTIONS_SHOPIFY_AUTH_CONFIG_ID: z.string({ error: REQ }).regex(/^[A-Za-z0-9_-]{1,128}$/, "must be a Composio auth config ID"),
  CONNECTIONS_CALLBACK_URL: secureUrlVariable("CONNECTIONS_CALLBACK_URL", REQ),
});
const nativeSchema = z.object({
  SHOPIFY_CLIENT_ID: z.string({ error: SREQ }).regex(/^[a-f0-9]{32}$/, "must be the app's client ID (32 hex characters)"),
  SHOPIFY_CLIENT_SECRET: z.string({ error: SREQ }).min(16).max(256), SHOPIFY_CLIENT_SECRET_PREVIOUS: z.string().min(16).max(256).optional(),
  SHOPIFY_TOKEN_SEAL_KEY: sealKey("SHOPIFY_TOKEN_SEAL_KEY"), SHOPIFY_TOKEN_SEAL_KEY_ID: keyId(SREQ),
  SHOPIFY_TOKEN_SEAL_KEY_PREVIOUS: sealKey("SHOPIFY_TOKEN_SEAL_KEY_PREVIOUS").optional(),
  SHOPIFY_TOKEN_SEAL_KEY_PREVIOUS_ID: keyId().optional(),
  SHOPIFY_API_VERSION: z.string()
    .regex(/^20[0-9]{2}-(01|04|07|10)$/, "must be a quarterly Admin API version such as 2026-10").default("2026-10"),
  SHOPIFY_PLAN_GRACE_DAYS: z.coerce.number().int().min(1).max(30).default(7),
  ORDER_REPLIES: switchSchema,
  ZS_TARGET_REF: z.string({ error: SREQ }).regex(/^[a-z]{20}$/, "must be the Supabase project ref"),
  SUPABASE_SERVICE_ROLE_KEY: z.string({ error: SREQ }).min(1), HUB_SIGN_IN_URL: secureUrlVariable("HUB_SIGN_IN_URL", SREQ),
});
const NATIVE_SWITCHES = [
  "SHOPIFY_CLIENT_ID", "SHOPIFY_CLIENT_SECRET", "SHOPIFY_CLIENT_SECRET_PREVIOUS", "SHOPIFY_TOKEN_SEAL_KEY",
  "SHOPIFY_TOKEN_SEAL_KEY_ID", "SHOPIFY_TOKEN_SEAL_KEY_PREVIOUS", "SHOPIFY_TOKEN_SEAL_KEY_PREVIOUS_ID",
  "SHOPIFY_API_VERSION", "SHOPIFY_PLAN_GRACE_DAYS",
] as const;
const SWITCHES = [
  "CONNECTIONS_ENV", "CONNECTIONS_INTERNAL_SECRET", "CONNECTIONS_INTERNAL_PREVIOUS_SECRET",
  "CONNECTIONS_DATABASE_URL", "CONNECTIONS_SHOPIFY_AUTH_CONFIG_ID", "CONNECTIONS_CALLBACK_URL",
] as const;

interface ShopifyNativeRuntimeEnv {
  readonly clientId: string; readonly secrets: { readonly current: string; readonly previous?: string };
  readonly sealKeys: ShopifySealKeys; readonly apiVersion: string; readonly graceDays: number;
  readonly orderReplies: boolean;
  readonly projectRef: string; readonly serviceKey: string; readonly signInUrl: string;
}
export interface ConnectionsWorkerRuntimeEnv {
  readonly env: "production" | "preview"; readonly composioApiKey: string;
  readonly internalSecrets: { readonly current: string; readonly previous?: string };
  readonly serviceDatabaseUrl: string; readonly databaseCaCert: string | undefined;
  readonly authConfigIds: Readonly<Record<string, string>>; readonly callbackUrl: string;
  readonly shopify: ShopifyNativeRuntimeEnv | null;
}
interface ConnectionsEnv { readonly worker: ConnectionsWorkerRuntimeEnv | null; readonly cronSecret: string | null }

export function parseShopifyNativeEnv(vars: Readonly<Record<string, string | undefined>>): ShopifyNativeRuntimeEnv | null {
  if (!NATIVE_SWITCHES.some((n) => nonEmpty(vars, n))) return null;
  const parsed = nativeSchema.safeParse(pickNonEmpty(vars, Object.keys(nativeSchema.shape)));
  if (!parsed.success) throw new Error(formatIssues(parsed.error));
  const d = parsed.data;
  if ((d.SHOPIFY_TOKEN_SEAL_KEY_PREVIOUS === undefined) !== (d.SHOPIFY_TOKEN_SEAL_KEY_PREVIOUS_ID === undefined))
    throw new Error("Invalid environment: SHOPIFY_TOKEN_SEAL_KEY_PREVIOUS and SHOPIFY_TOKEN_SEAL_KEY_PREVIOUS_ID are set together");
  if (d.SHOPIFY_CLIENT_SECRET_PREVIOUS !== undefined && d.SHOPIFY_CLIENT_SECRET_PREVIOUS === d.SHOPIFY_CLIENT_SECRET)
    throw new Error("Invalid environment: SHOPIFY_CLIENT_SECRET_PREVIOUS must differ from SHOPIFY_CLIENT_SECRET");
  let sealKeys: ShopifySealKeys, serviceKey: string;
  try {
    sealKeys = parseSealKeys({
      current: d.SHOPIFY_TOKEN_SEAL_KEY, currentId: d.SHOPIFY_TOKEN_SEAL_KEY_ID,
      ...(d.SHOPIFY_TOKEN_SEAL_KEY_PREVIOUS === undefined ? {} : {
        previous: d.SHOPIFY_TOKEN_SEAL_KEY_PREVIOUS, previousId: d.SHOPIFY_TOKEN_SEAL_KEY_PREVIOUS_ID!,
      }),
    });
  } catch (e) { throw new Error(`Invalid environment: ${e instanceof Error ? e.message : "the seal keys are invalid"}`); }
  try { serviceKey = assertServiceKey(d.SUPABASE_SERVICE_ROLE_KEY, d.ZS_TARGET_REF); }
  catch { throw new Error("Invalid environment: SUPABASE_SERVICE_ROLE_KEY is not the service_role key of ZS_TARGET_REF"); }
  return {
    clientId: d.SHOPIFY_CLIENT_ID, secrets: optPair(d.SHOPIFY_CLIENT_SECRET, d.SHOPIFY_CLIENT_SECRET_PREVIOUS),
    sealKeys, apiVersion: d.SHOPIFY_API_VERSION, graceDays: d.SHOPIFY_PLAN_GRACE_DAYS, orderReplies: d.ORDER_REPLIES === "on",
    projectRef: d.ZS_TARGET_REF, serviceKey, signInUrl: d.HUB_SIGN_IN_URL,
  };
}

export function parseConnectionsEnv(env: Readonly<Record<string, string | undefined>>): ConnectionsEnv {
  if (!SWITCHES.some((n) => nonEmpty(env, n))) {
    if (NATIVE_SWITCHES.some((n) => nonEmpty(env, n)))
      throw new Error("Invalid environment: the SHOPIFY_ variables need the CONNECTIONS_ variables too");
    return { worker: null, cronSecret: null };
  }
  const cronSecret = parseCronSecret(env.CRON_SECRET);
  const parsed = schema.safeParse(pickNonEmpty(env, Object.keys(schema.shape)));
  if (!parsed.success) throw new Error(formatIssues(parsed.error));
  const d = parsed.data;
  assertPinnedTls("CONNECTIONS_DATABASE_URL", d.CONNECTIONS_DATABASE_URL, d.DATABASE_CA_CERT);
  if (d.CONNECTIONS_INTERNAL_PREVIOUS_SECRET !== undefined
    && d.CONNECTIONS_INTERNAL_PREVIOUS_SECRET === d.CONNECTIONS_INTERNAL_SECRET)
    throw new Error("Invalid environment: CONNECTIONS_INTERNAL_PREVIOUS_SECRET must differ from CONNECTIONS_INTERNAL_SECRET");
  return {
    cronSecret,
    worker: {
      env: d.CONNECTIONS_ENV, composioApiKey: d.COMPOSIO_API_KEY,
      internalSecrets: optPair(d.CONNECTIONS_INTERNAL_SECRET, d.CONNECTIONS_INTERNAL_PREVIOUS_SECRET),
      serviceDatabaseUrl: d.CONNECTIONS_DATABASE_URL, databaseCaCert: d.DATABASE_CA_CERT,
      authConfigIds: { shopify: d.CONNECTIONS_SHOPIFY_AUTH_CONFIG_ID }, callbackUrl: d.CONNECTIONS_CALLBACK_URL,
      shopify: parseShopifyNativeEnv(env),
    },
  };
}
