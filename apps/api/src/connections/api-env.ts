// API connections variables (connections.md C-3..C-5, C-30), all or none. API-safe leaf; never reads process.env.
import { z } from "zod";
import { formatIssues, optPair, secureUrlVariable, signingSecretVariable } from "../calendar/google-env.js";
import { switchSchema } from "../env-schema.js";

const REQUIRED = "is required when any of its CONNECTIONS_ variables is set";
const secret = () => signingSecretVariable(REQUIRED);
const urlVar = (name: string) => secureUrlVariable(name, REQUIRED);

const apiSchema = z.object({
  CONNECTIONS_WORKER_URL: urlVar("CONNECTIONS_WORKER_URL").refine((value) => {
    try {
      const u = new URL(value);
      return u.pathname === "/" && u.search === "" && u.hash === "" && u.username === "";
    } catch { return false; }
  }, "must be an origin with no path, query, fragment or credentials"),
  CONNECTIONS_ENV: z.enum(["production", "preview"], { error: "must be production or preview" }),
  CONNECTIONS_INTERNAL_SECRET: secret(),
  CONNECTIONS_INTERNAL_PREVIOUS_SECRET: secret().optional(),
  CONNECTIONS_STATE_SECRET: secret(),
  CONNECTIONS_STATE_PREVIOUS_SECRET: secret().optional(),
  CONNECTIONS_RETURN_URL: urlVar("CONNECTIONS_RETURN_URL"),
  CONNECTIONS_EMBEDDED_ADDRESS_SECRET: secret().optional(),
});
/** C-32: a switch, not one of the all-or-none variables. The worker reads the same one. */
const switches = z.object({ ORDER_REPLIES: switchSchema });
const SECRET_VARS = [
  "CONNECTIONS_INTERNAL_SECRET", "CONNECTIONS_INTERNAL_PREVIOUS_SECRET",
  "CONNECTIONS_STATE_SECRET", "CONNECTIONS_STATE_PREVIOUS_SECRET", "CONNECTIONS_EMBEDDED_ADDRESS_SECRET",
] as const;
export const CONNECTIONS_API_VARIABLES: readonly string[] = Object.freeze(Object.keys(apiSchema.shape));

export interface ConnectionsApiEnv {
  readonly workerUrl: string; readonly env: "production" | "preview"; readonly internalSecret: string;
  readonly stateSecrets: { readonly current: string; readonly previous?: string };
  readonly returnUrl: string; readonly embeddedAddressSecret: string | null; readonly orderReplies: boolean;
}

export function parseConnectionsApiEnv(env: Readonly<Record<string, string | undefined>>): ConnectionsApiEnv | null {
  const given = CONNECTIONS_API_VARIABLES.filter((n) => env[n] !== undefined && env[n] !== "");
  if (given.length === 0) return null;
  const parsed = apiSchema.safeParse(Object.fromEntries(given.map((n) => [n, env[n]])));
  if (!parsed.success) throw new Error(formatIssues(parsed.error));
  const on = switches.safeParse({ ORDER_REPLIES: env["ORDER_REPLIES"] || undefined });
  if (!on.success) throw new Error(formatIssues(on.error));
  const d = parsed.data, secrets = SECRET_VARS.filter((n) => d[n] !== undefined);
  // C-6: every configured secret must be distinct across roles and rotation slots.
  for (const [i, first] of secrets.entries())
    for (const second of secrets.slice(i + 1))
      if (d[first] === d[second]) throw new Error(`Invalid environment: ${second} must differ from ${first}`);
  return {
    workerUrl: d.CONNECTIONS_WORKER_URL, env: d.CONNECTIONS_ENV, internalSecret: d.CONNECTIONS_INTERNAL_SECRET,
    stateSecrets: optPair(d.CONNECTIONS_STATE_SECRET, d.CONNECTIONS_STATE_PREVIOUS_SECRET),
    returnUrl: d.CONNECTIONS_RETURN_URL, embeddedAddressSecret: d.CONNECTIONS_EMBEDDED_ADDRESS_SECRET ?? null,
    orderReplies: on.data.ORDER_REPLIES === "on",
  };
}
