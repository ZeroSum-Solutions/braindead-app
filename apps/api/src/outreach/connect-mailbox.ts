// Connects/disconnects an outreach mailbox via loopback PKCE OAuth (outreach-sequencer.md OS-2, OS-3).
import { createHash, randomBytes, timingSafeEqual, type KeyObject } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { z } from "zod";
import {
  outreachMailboxId, parseOutreachTenants, parseSealPublicKey, sealRefreshToken,
  type GmailPort, type GoogleClient, type OutreachOperator,
} from "@zs/core";
import { uuidSchema } from "@zs/contracts";

export const OUTREACH_GMAIL_SCOPES: readonly string[] = Object.freeze([
  "https://www.googleapis.com/auth/gmail.send", "https://www.googleapis.com/auth/gmail.metadata",
]);
export const DEFAULT_MAILBOX_DOMAINS: readonly string[] = Object.freeze(["zerosum-solutions.com"]);
export const CONNECT_WAIT_MS = 5 * 60_000;
export const CONNECT_MAILBOX_USAGE =
  "Usage: pnpm --filter @zs/api outreach:connect-mailbox --tenant <uuid> --mailbox <address> "
  + '--name "<From name>" [--daily-limit 20] [--dry-run]\n'
  + "       pnpm --filter @zs/api outreach:connect-mailbox --tenant <uuid> --mailbox <address> --disconnect";

export type ConnectFailureCode =
  | "tenant_not_allowed" | "domain_not_allowed" | "timed_out" | "google_denied" | "state_mismatch"
  | "no_refresh_token" | "missing_scope" | "wrong_account" | "profile_failed" | "store_failed"
  | "exchange_failed" | "listen_failed";
export class ConnectFailed extends Error {
  constructor(readonly code: ConnectFailureCode, message: string, readonly revoked = false) { super(message); this.name = "ConnectFailed"; }
}
export interface ConnectArgs {
  readonly tenantId: string; readonly mailbox: string; readonly name: string | null;
  readonly dailyLimit: number; readonly dryRun: boolean; readonly disconnect: boolean;
}
export interface ConnectEnv { readonly tenants: readonly string[]; readonly domains: readonly string[]; readonly publicKey: KeyObject }
export interface ConnectResult { readonly mailboxId: string; readonly status: string }
type Listener = { readonly port: number; next(ms: number): Promise<URLSearchParams | null>; close(): Promise<void> };
export interface ConnectDeps {
  readonly env: ConnectEnv; readonly operator: OutreachOperator;
  readonly makeGoogle: (redirectUrl: string) => Pick<GoogleClient, "authorizeUrl" | "exchangeCode" | "revoke">;
  readonly gmail: Pick<GmailPort, "getProfile">; readonly checkTenant: (tenantId: string) => Promise<void>;
  readonly print: (line: string) => void; readonly listen?: () => Promise<Listener>;
  readonly random?: (bytes: number) => Buffer; readonly waitMs?: number;
}

const addressSchema = z.string().trim().toLowerCase().min(3).max(254)
  .regex(/^[^\s@<>"',;]+@[a-z0-9.-]+\.[a-z]{2,}$/, "must be an email address");
const domainOf = (mailbox: string) => mailbox.slice(mailbox.lastIndexOf("@") + 1);
const b64url = (bytes: Buffer) => bytes.toString("base64url");
const sameText = (a: string, b: string) => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

export function parseConnectMailboxArgs(argv: readonly string[]): ConnectArgs | null {
  const values = new Map<string, string>(), flags = new Set<string>();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--dry-run" || arg === "--disconnect") flags.add(arg);
    else if (["--tenant", "--mailbox", "--name", "--daily-limit"].includes(arg)) {
      const value = argv[++i];
      if (value === undefined || value.startsWith("--") || values.has(arg)) return null;
      values.set(arg, value);
    } else return null;
  }
  const tenant = uuidSchema.safeParse(values.get("--tenant")), mailbox = addressSchema.safeParse(values.get("--mailbox"));
  if (!tenant.success || !mailbox.success) return null;
  const disconnect = flags.has("--disconnect"), name = values.get("--name")?.trim() ?? null;
  const badDisconnect = name !== null || values.has("--daily-limit") || flags.has("--dry-run");
  if (disconnect ? badDisconnect : (!name || name.length > 100 || /[\r\n]/.test(name))) return null;
  const lt = values.get("--daily-limit");
  const dailyLimit = lt === undefined ? 20 : /^\d{1,2}$/.test(lt) ? Number(lt) : Number.NaN;
  if (!Number.isInteger(dailyLimit) || dailyLimit < 1 || dailyLimit > 50) return null;
  return { tenantId: tenant.data.toLowerCase(), mailbox: mailbox.data, name, dailyLimit, dryRun: flags.has("--dry-run"), disconnect };
}

export function parseConnectEnv(env: Readonly<Record<string, string | undefined>>): ConnectEnv {
  const issues: string[] = [];
  let tenants: string[] = [], publicKey: KeyObject | null = null;
  try {
    tenants = parseOutreachTenants(env.OUTREACH_TENANTS);
    if (tenants.length === 0) issues.push("OUTREACH_TENANTS is required");
  } catch { issues.push("OUTREACH_TENANTS must hold comma-separated tenant UUIDs"); }
  const raw = env.OUTREACH_MAILBOX_DOMAINS;
  const domains = !raw?.trim() ? [...DEFAULT_MAILBOX_DOMAINS] : raw.split(",").map((d) => d.trim().toLowerCase());
  if (domains.some((d) => !/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$/.test(d)))
    issues.push("OUTREACH_MAILBOX_DOMAINS must hold comma-separated domains");
  if (!env.OUTREACH_TOKEN_PUBLIC_KEY) issues.push("OUTREACH_TOKEN_PUBLIC_KEY is required");
  else try { publicKey = parseSealPublicKey(env.OUTREACH_TOKEN_PUBLIC_KEY); }
  catch { issues.push("OUTREACH_TOKEN_PUBLIC_KEY must be base64 of the DER SPKI of an X25519 public key"); }
  if (issues.length > 0 || publicKey === null) throw new Error(`Invalid environment: ${issues.join("; ")}`);
  return { tenants, domains, publicKey };
}

export async function listenLoopback(): Promise<Listener> {
  let deliver: (params: URLSearchParams) => void = () => undefined;
  const arrived = new Promise<URLSearchParams>((r) => { deliver = r; });
  const server = createServer((req, res) => {
    const url = URL.parse(req.url ?? "", "http://127.0.0.1");
    if (req.method !== "GET" || url?.pathname !== "/callback") {
      res.writeHead(404, { "Content-Type": "text/plain" }).end("Not found"); return;
    }
    res.writeHead(200, { "Content-Type": "text/plain", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" })
      .end("You can close this tab and return to the terminal.");
    deliver(url.searchParams);
  });
  await new Promise<void>((res, rej) => {
    server.once("error", rej);
    server.listen(0, "127.0.0.1", () => { server.off("error", rej); res(); });
  });
  return {
    port: (server.address() as AddressInfo).port,
    next: (ms) => new Promise((r) => {
      const t = setTimeout(() => r(null), ms);
      void arrived.then((p) => { clearTimeout(t); r(p); });
    }),
    close: () => new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections(); }),
  };
}

function refuse(args: Pick<ConnectArgs, "tenantId" | "mailbox">, deps: ConnectDeps): string {
  if (!deps.env.tenants.some((t) => t.toLowerCase() === args.tenantId) || !deps.operator.allowed())
    throw new ConnectFailed("tenant_not_allowed", "The tenant is not in OUTREACH_TENANTS");
  if (!deps.env.domains.includes(domainOf(args.mailbox)))
    throw new ConnectFailed("domain_not_allowed", "The mailbox domain is not in OUTREACH_MAILBOX_DOMAINS");
  return outreachMailboxId(args.tenantId, args.mailbox);
}

export async function disconnectMailbox(args: ConnectArgs, deps: ConnectDeps): Promise<ConnectResult> {
  const mailboxId = refuse(args, deps);
  const key = `outreach:mailbox:${mailboxId}:disconnect-${b64url((deps.random ?? randomBytes)(9))}`;
  const res = await deps.operator.disconnectMailbox(mailboxId, key);
  const status = String((res.result as { status?: unknown } | null)?.status ?? "disconnected");
  deps.print(
    `Mailbox ${mailboxId} is ${status}. Revoke the app at https://myaccount.google.com/permissions `
    + `while signed in as ${args.mailbox}.`,
  );
  return { mailboxId, status };
}

export async function connectMailbox(args: ConnectArgs, deps: ConnectDeps): Promise<ConnectResult> {
  const mailboxId = refuse(args, deps);
  if (args.dryRun) {
    await deps.checkTenant(args.tenantId);
    deps.print(
      `Dry run: ${args.mailbox} could be connected for tenant ${args.tenantId} as mailbox ${mailboxId}. Nothing was written.`,
    );
    return { mailboxId, status: "dry_run" };
  }
  const random = deps.random ?? randomBytes;
  const state = b64url(random(32)), verifier = b64url(random(32));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  const listener = await (deps.listen ?? listenLoopback)().catch(() => {
    throw new ConnectFailed("listen_failed", "Could not listen on 127.0.0.1");
  });
  try {
    const google = deps.makeGoogle(`http://127.0.0.1:${listener.port}/callback`), waitMs = deps.waitMs ?? CONNECT_WAIT_MS;
    deps.print(`Open this URL in EGO Lite, signed in as ${args.mailbox} (waiting up to ${Math.round(waitMs / 60_000)} minutes):`);
    deps.print(google.authorizeUrl({ state, codeChallenge: challenge, loginHint: args.mailbox, hostedDomain: domainOf(args.mailbox) }));
    const params = await listener.next(waitMs);
    if (params === null) throw new ConnectFailed("timed_out", "No consent arrived in time; nothing was stored");
    if (!sameText(params.get("state") ?? "", state))
      throw new ConnectFailed("state_mismatch", "The redirect did not carry our state; nothing was stored");
    const code = params.get("code");
    if (params.get("error") !== null || !code)
      throw new ConnectFailed("google_denied", "Google did not grant access; nothing was stored");
    const grant = await google.exchangeCode({ code, codeVerifier: verifier }).catch(() => {
      throw new ConnectFailed("exchange_failed", "Google refused the code exchange; nothing was stored");
    });
    const fail = async (code: ConnectFailureCode, msg: string): Promise<never> => {
      const revoked = await google.revoke(grant.refreshToken ?? grant.accessToken).then(() => true, () => false);
      const tail = revoked
        ? " and the new grant was revoked"
        : " (revoking the new grant failed: remove it at https://myaccount.google.com/permissions)";
      throw new ConnectFailed(code, `${msg}; nothing was stored${tail}`, revoked);
    };
    if (!grant.refreshToken) return await fail("no_refresh_token", "Google sent no refresh token");
    const granted = new Set(grant.scope.split(/\s+/).filter(Boolean));
    if (!OUTREACH_GMAIL_SCOPES.every((s) => granted.has(s)))
      return await fail("missing_scope", "Google did not grant both Gmail scopes");
    let profile;
    try { profile = await deps.gmail.getProfile(grant.accessToken); }
    catch { return await fail("profile_failed", "Gmail would not tell which account signed in"); }
    if (profile.emailAddress.toLowerCase() !== args.mailbox)
      return await fail("wrong_account", "The signed-in account is not the mailbox you named");
    const sealed = sealRefreshToken(deps.env.publicKey, { tenantId: args.tenantId, connectionId: mailboxId }, grant.refreshToken);
    const command = {
      mailboxId, email: args.mailbox, displayName: args.name ?? "", dailyLimit: args.dailyLimit,
      sealedRefreshToken: sealed, grantedScopes: [...OUTREACH_GMAIL_SCOPES],
      idempotencyKey: `outreach:mailbox:${mailboxId}:${createHash("sha256").update(sealed).digest("hex").slice(0, 16)}`,
    };
    let stored;
    for (let attempt = 1; stored === undefined; attempt += 1) {
      try { stored = await deps.operator.connectMailbox(command); }
      catch { if (attempt >= 3) return await fail("store_failed", "The database refused the mailbox"); }
    }
    const status = String((stored.result as { status?: unknown } | null)?.status ?? "active");
    deps.print(`Connected ${args.mailbox}: mailbox ${mailboxId}, status ${status}.`);
    return { mailboxId, status };
  } finally { await listener.close(); }
}
