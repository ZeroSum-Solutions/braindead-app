// API Google variables (google-calendar.md G-12), all or none. API-safe leaf; never reads process.env.
import type { KeyObject } from "node:crypto";
import { z } from "zod";
import {
  googleClientConfigSchema, parseSealPublicKey, secureUrlProblem,
  type GoogleClientConfig, type OAuthStateSecrets,
} from "@zs/core";

const REQUIRED = "is required when any of its GOOGLE_ variables is set";
export const secureUrlVariable = (name: string, required = REQUIRED) =>
  z.string({ error: required }).superRefine((value, ctx) => {
    const problem = secureUrlProblem(name, value);
    if (problem) ctx.addIssue({ code: "custom", message: problem.replace(`${name} `, "") });
  });
export const signingSecretVariable = (required = REQUIRED) =>
  z.string({ error: required }).min(32, "must be at least 32 characters");
export const sealKeyVariable = (parse: (value: string) => KeyObject, message: string, required = REQUIRED) =>
  z.string({ error: required }).transform((value, ctx) => {
    try { return parse(value); } catch { ctx.addIssue({ code: "custom", message }); return z.NEVER; }
  });
export const formatIssues = (error: z.ZodError) =>
  `Invalid environment: ${error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`;

export const googleClientVariables = {
  GOOGLE_CLIENT_ID: z.string({ error: REQUIRED }).min(1, REQUIRED).max(512, "must be at most 512 characters"),
  GOOGLE_CLIENT_SECRET: z.string({ error: REQUIRED }).min(1, REQUIRED).max(512, "must be at most 512 characters"),
  GOOGLE_OAUTH_BASE_URL: secureUrlVariable("GOOGLE_OAUTH_BASE_URL").optional(),
  GOOGLE_TOKEN_BASE_URL: secureUrlVariable("GOOGLE_TOKEN_BASE_URL").optional(),
  GOOGLE_API_BASE_URL: secureUrlVariable("GOOGLE_API_BASE_URL").optional(),
};

export function googleClientFromVariables(d: {
  GOOGLE_CLIENT_ID: string; GOOGLE_CLIENT_SECRET: string;
  GOOGLE_OAUTH_BASE_URL?: string | undefined; GOOGLE_TOKEN_BASE_URL?: string | undefined; GOOGLE_API_BASE_URL?: string | undefined;
}, redirectUrl?: string): GoogleClientConfig {
  const client: GoogleClientConfig = {
    clientId: d.GOOGLE_CLIENT_ID, clientSecret: d.GOOGLE_CLIENT_SECRET,
    ...(redirectUrl === undefined ? {} : { redirectUrl }),
    ...(d.GOOGLE_OAUTH_BASE_URL === undefined ? {} : { oauthBaseUrl: d.GOOGLE_OAUTH_BASE_URL }),
    ...(d.GOOGLE_TOKEN_BASE_URL === undefined ? {} : { tokenBaseUrl: d.GOOGLE_TOKEN_BASE_URL }),
    ...(d.GOOGLE_API_BASE_URL === undefined ? {} : { apiBaseUrl: d.GOOGLE_API_BASE_URL }),
  };
  if (!googleClientConfigSchema.safeParse(client).success)
    throw new Error("Invalid environment: GOOGLE_*: the Google client config is invalid");
  return client;
}

const apiSchema = z.object({
  ...googleClientVariables,
  GOOGLE_REDIRECT_URL: secureUrlVariable("GOOGLE_REDIRECT_URL"), GOOGLE_RETURN_URL: secureUrlVariable("GOOGLE_RETURN_URL"),
  GOOGLE_STATE_SECRET: signingSecretVariable(), GOOGLE_STATE_PREVIOUS_SECRET: signingSecretVariable().optional(),
  GOOGLE_TOKEN_PUBLIC_KEY: sealKeyVariable(parseSealPublicKey, "must be base64 of the DER SPKI of an X25519 public key"),
  GOOGLE_CHANNEL_SECRET: signingSecretVariable(),
});
export const GOOGLE_API_VARIABLES: readonly string[] = Object.freeze(Object.keys(apiSchema.shape));
export interface GoogleEnv {
  readonly client: GoogleClientConfig; readonly returnUrl: string;
  readonly stateSecrets: OAuthStateSecrets; readonly tokenPublicKey: KeyObject; readonly channelSecret: string;
}

export function parseGoogleEnv(env: Readonly<Record<string, string | undefined>>): GoogleEnv | null {
  const given = GOOGLE_API_VARIABLES.filter((n) => env[n] !== undefined && env[n] !== "");
  if (given.length === 0) return null;
  const parsed = apiSchema.safeParse(Object.fromEntries(given.map((n) => [n, env[n]])));
  if (!parsed.success) throw new Error(formatIssues(parsed.error));
  const d = parsed.data;
  return {
    client: googleClientFromVariables(d, d.GOOGLE_REDIRECT_URL), returnUrl: d.GOOGLE_RETURN_URL,
    stateSecrets: {
      current: d.GOOGLE_STATE_SECRET,
      ...(d.GOOGLE_STATE_PREVIOUS_SECRET === undefined ? {} : { previous: d.GOOGLE_STATE_PREVIOUS_SECRET }),
    },
    tokenPublicKey: d.GOOGLE_TOKEN_PUBLIC_KEY, channelSecret: d.GOOGLE_CHANNEL_SECRET,
  };
}
