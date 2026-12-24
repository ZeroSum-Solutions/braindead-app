// API sign-up variables (sign-up.md SU-1, SU-3), all or none, and always off in production. Never reads process.env.
import { z } from "zod";
import { formatIssues, secureUrlVariable, signingSecretVariable } from "../calendar/google-env.js";
import { isProductionDeployment } from "../env-schema.js";

const REQUIRED = "is required when any of its SIGN_UP_ variables is set";
const isOrigin = (value: string) => {
  const u = URL.parse(value);
  return u !== null && u.pathname === "/" && u.search === "" && u.hash === "" && u.username === "" && u.password === "";
};
const schema = z.object({
  SIGN_UP_WORKER_URL: secureUrlVariable("SIGN_UP_WORKER_URL", REQUIRED)
    .refine(isOrigin, "must be an origin with no path, query, fragment or credentials"),
  // SU-1: ZSB-33 opens production, by changing this line, the deployment check below, the worker's two and the contract.
  SIGN_UP_ENV: z.literal("preview", { error: "must be preview (production sign-up is not open)" }),
  SIGN_UP_INTERNAL_SECRET: signingSecretVariable(REQUIRED),
});
export const SIGN_UP_API_VARIABLES: readonly string[] = Object.freeze(Object.keys(schema.shape));
export interface SignUpApiEnv { readonly workerUrl: string; readonly env: "preview"; readonly internalSecret: string }

export function parseSignUpApiEnv(env: Readonly<Record<string, string | undefined>>): SignUpApiEnv | null {
  const given = SIGN_UP_API_VARIABLES.filter((name) => env[name] !== undefined && env[name] !== "");
  if (given.length === 0 || isProductionDeployment(env)) return null;
  const parsed = schema.safeParse(Object.fromEntries(given.map((name) => [name, env[name]])));
  if (!parsed.success) throw new Error(formatIssues(parsed.error));
  const d = parsed.data;
  return { workerUrl: d.SIGN_UP_WORKER_URL, env: d.SIGN_UP_ENV, internalSecret: d.SIGN_UP_INTERNAL_SECRET };
}
