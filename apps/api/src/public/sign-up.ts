// Public sign-up routes (sign-up.md SU-8, SU-9): who is asking, how often, and nothing else. The worker does the work.
import { idSchema, memberEmailSchema, signUpStartBodySchema, ValidationFailed, type SignUpOperation, type SignUpOutcome } from "@zs/contracts";
import { ConnectorUnavailable, tryConnector, type EdgeDependencies, type LiveUser, type SignUpPort } from "@zs/core";
import { Hono } from "hono";
import type { AppEnv } from "../app.js";
import { Unauthenticated, type IdentityVerifier } from "../auth.js";
import { jsonBody } from "../routes/request.js";
import { addressBucket, canonicalIp, UNKNOWN_ADDRESS } from "./client-ip.js";
import { admitLimit, admitRefundable, bearerOf, limitBody, NO_STORE, noStore, sharedBearer } from "./http.js";
import type { Charge, RateLimiter } from "./limiter.js";

export const SIGN_UP_PREFIX = "/public/v1/sign-up";
const HOUR = 60 * 60_000;
/** SU-8. Fixed windows: twice a limit can fall in one hour, so the project's hourly email limit needs room for 2 x `global`. */
export const SIGN_UP_LIMITS = Object.freeze({
  email: { limit: 3, windowMs: HOUR }, address: { limit: 5, windowMs: HOUR }, global: { limit: 20, windowMs: HOUR },
  /** How often a `start` that the worker did not answer is not counted after all. */
  refund: { limit: 40, windowMs: HOUR },
  user: { limit: 10, windowMs: 24 * HOUR }, tenants: { limit: 100, windowMs: 24 * HOUR },
});
export interface SignUpApiConfig {
  /** The dashboard's bearer: the secret of the sign-in limiter. */
  readonly secrets: { readonly current: string; readonly previous?: string };
  readonly port: SignUpPort; readonly identity: IdentityVerifier;
  readonly readUser: (token: string, signal: AbortSignal) => Promise<LiveUser | null>;
  readonly limiter?: RateLimiter;
  /** Why the worker gave no answer (SU-10). The caller gets a bare 503 for all of them. */
  readonly report?: (event: { readonly operation: SignUpOperation; readonly reason: ConnectorUnavailable["detail"] }) => void;
}

const GMAIL: ReadonlySet<string> = new Set(["gmail.com", "googlemail.com"]);
/** SU-8: the mailbox behind an address, so `+tags` and Gmail's dots do not each get a limit of their own. */
export function mailboxOf(email: string): string {
  const at = email.lastIndexOf("@"), domain = email.slice(at + 1), local = email.slice(0, at);
  const base = local.slice(0, local.indexOf("+") > 0 ? local.indexOf("+") : undefined);
  return GMAIL.has(domain) ? `${base.replaceAll(".", "")}@gmail.com` : `${base}@${domain}`;
}
const startCharges = (address: string, email: string): Charge[] => {
  const ip = canonicalIp(address);
  return [
    { key: `sign-up-email:${mailboxOf(email)}`, rule: SIGN_UP_LIMITS.email },
    { key: `sign-up-address:${ip === null ? UNKNOWN_ADDRESS : addressBucket(ip)}`, rule: SIGN_UP_LIMITS.address },
    { key: "sign-up-global", rule: SIGN_UP_LIMITS.global },
  ];
};

export function signUpRoutes(edge: EdgeDependencies, config: SignUpApiConfig & { readonly limiter: RateLimiter }) {
  const { port, identity, readUser, limiter, report } = config, fromDashboard = sharedBearer(config.secrets);
  const ask = <T>(operation: SignUpOperation, work: Promise<T>, unanswered?: () => Promise<void>): Promise<T> =>
    tryConnector(work.catch(async (error: unknown) => {
      if (error instanceof ConnectorUnavailable) { report?.({ operation, reason: error.detail }); await unanswered?.(); }
      throw error;
    }));
  return new Hono<AppEnv>().use("*", noStore).use("*", limitBody(2048, NO_STORE))
    .post("/start", async (c) => {
      if (!fromDashboard(c)) throw new Unauthenticated("Invalid credentials");
      const body = signUpStartBodySchema.safeParse(await jsonBody(c));
      if (!body.success) throw new ValidationFailed("Invalid sign-up request");
      const { address, email } = body.data;
      // No answer means no link, so an outage must not use up what people may ask once it is over.
      const giveBack = await admitRefundable(limiter, edge, c, startCharges(address, email), { key: "sign-up-refund", rule: SIGN_UP_LIMITS.refund });
      await ask("start", port.start({ email }, c.var.signal), giveBack);
      return c.body(null, 204);
    })
    .post("/complete", async (c) => {
      const token = bearerOf(c);
      if (token === null) throw new Unauthenticated();
      const { userId } = await identity.identify(token);
      const user = await readUser(token, c.var.signal);
      // The token was signed for a session that may have ended since, so what Auth says now decides.
      if (user === null || user.id !== userId || user.is_anonymous || !user.email_confirmed_at) throw new Unauthenticated();
      const answer = (outcome: SignUpOutcome) => c.json({ outcome }, 200);
      // Only a tenant ID says so. The worker decides about anything else, and never writes over it (SU-5).
      if (idSchema.safeParse(user.app_metadata?.tenant_id).success) return answer("exists");
      const email = memberEmailSchema.safeParse(user.email);
      if (!email.success) throw new ValidationFailed("Unusable account email");
      await admitLimit(limiter, edge, c, [
        { key: `sign-up-user:${userId}`, rule: SIGN_UP_LIMITS.user },
        { key: "sign-up-tenants", rule: SIGN_UP_LIMITS.tenants },
      ]);
      return answer((await ask("complete", port.complete({ userId, email: email.data }, c.var.signal))).outcome);
    });
}
