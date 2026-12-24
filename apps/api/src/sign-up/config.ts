// Sign-up worker env (sign-up.md SU-1, SU-3): off unless SIGN_UP_WORKER=on, and always off in production. Never reads process.env.
import { parse } from "pg-connection-string";
import { z } from "zod";
import { formatIssues, optPair, signingSecretVariable } from "../calendar/google-env.js";
import { assertPinnedTls, caCertSchema, pickNonEmpty } from "../delivery/worker-kit.js";
import { isProductionDeployment, switchSchema } from "../env-schema.js";
import { assertServiceKey } from "../supabase-auth-admin.js";

const REQ = "is required when SIGN_UP_WORKER is on";
const schema = z.object({
  // SU-1: ZSB-33 opens production, by changing this line, the deployment check below and the contract together.
  SIGN_UP_ENV: z.literal("preview", { error: "must be preview (production sign-up is not open)" }),
  SIGN_UP_INTERNAL_SECRET: signingSecretVariable(REQ), SIGN_UP_INTERNAL_PREVIOUS_SECRET: signingSecretVariable(REQ).optional(),
  SIGN_UP_DATABASE_URL: z.string({ error: REQ }), DATABASE_CA_CERT: caCertSchema,
  ZS_TARGET_REF: z.string({ error: REQ }).regex(/^[a-z]{20}$/, "must be the Supabase project ref"),
  SUPABASE_SERVICE_ROLE_KEY: z.string({ error: REQ }),
});

export interface SignUpWorkerRuntimeEnv {
  readonly env: "preview"; readonly internalSecrets: { readonly current: string; readonly previous?: string };
  readonly serviceDatabaseUrl: string; readonly databaseCaCert: string | undefined;
  readonly projectRef: string; readonly serviceKey: string;
}

export function parseSignUpWorkerEnv(env: Readonly<Record<string, string | undefined>>): SignUpWorkerRuntimeEnv | null {
  if (isProductionDeployment(env)) return null;
  const switched = switchSchema.safeParse(env.SIGN_UP_WORKER || undefined);
  if (!switched.success) throw new Error("Invalid environment: SIGN_UP_WORKER must be on or off");
  if (switched.data === "off") return null;
  const parsed = schema.safeParse(pickNonEmpty(env, Object.keys(schema.shape)));
  if (!parsed.success) throw new Error(formatIssues(parsed.error));
  const d = parsed.data;
  assertPinnedTls("SIGN_UP_DATABASE_URL", d.SIGN_UP_DATABASE_URL, d.DATABASE_CA_CERT);
  // The creation locks belong to a session, and a transaction pooler gives every statement another one.
  if (parse(d.SIGN_UP_DATABASE_URL).port === "6543")
    throw new Error("Invalid environment: SIGN_UP_DATABASE_URL must use the session pooler (port 5432)");
  if (d.SIGN_UP_INTERNAL_PREVIOUS_SECRET === d.SIGN_UP_INTERNAL_SECRET)
    throw new Error("Invalid environment: SIGN_UP_INTERNAL_PREVIOUS_SECRET must differ from SIGN_UP_INTERNAL_SECRET");
  let serviceKey: string;
  try { serviceKey = assertServiceKey(d.SUPABASE_SERVICE_ROLE_KEY, d.ZS_TARGET_REF); }
  catch { throw new Error("Invalid environment: SUPABASE_SERVICE_ROLE_KEY is not the service_role key of ZS_TARGET_REF"); }
  return {
    env: d.SIGN_UP_ENV, internalSecrets: optPair(d.SIGN_UP_INTERNAL_SECRET, d.SIGN_UP_INTERNAL_PREVIOUS_SECRET),
    serviceDatabaseUrl: d.SIGN_UP_DATABASE_URL, databaseCaCert: d.DATABASE_CA_CERT,
    projectRef: d.ZS_TARGET_REF, serviceKey,
  };
}
