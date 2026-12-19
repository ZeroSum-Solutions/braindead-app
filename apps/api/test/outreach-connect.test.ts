// Operator mailbox connect command (outreach-sequencer.md OS-2, OS-3) against loopback fake Google.
import { createHash, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  createGmailClient, createGoogleClient, createOutreachOperator, generateSealKeyPair,
  openRefreshToken, outreachMailboxId, parseSealPrivateKey, parseSealPublicKey,
} from "@zs/core";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  CONNECT_MAILBOX_USAGE, ConnectFailed, connectMailbox, disconnectMailbox, OUTREACH_GMAIL_SCOPES,
  parseConnectEnv, parseConnectMailboxArgs, type ConnectArgs, type ConnectDeps,
} from "../src/outreach/connect-mailbox.js";
import { createApiHarness, type ApiHarness } from "./helpers.js";

const pair = generateSealKeyPair(), SCOPES = [...OUTREACH_GMAIL_SCOPES], OWNER = "owner-a@zerosum-solutions.com";
const privateKey = parseSealPrivateKey(pair.privateKey);
const behave = () => ({ refreshToken: "refresh-token-for-test" as string | null, scope: SCOPES.join(" "), profileEmail: OWNER });

async function fakeGoogle() {
  const log = { exchanges: 0, revoked: [] as string[], challenge: "", verifierOk: [] as boolean[] };
  const state = { behaviour: behave() };
  const form = async (req: IncomingMessage) => {
    const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer);
    return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
  };
  const server: Server = createServer((req, res) => {
    void (async () => {
      const send = (s: number, j: unknown) => res.writeHead(s, { "Content-Type": "application/json" }).end(JSON.stringify(j));
      if (req.method === "POST" && req.url === "/token") {
        const f = await form(req); log.exchanges += 1;
        log.verifierOk.push(createHash("sha256").update(f.get("code_verifier") ?? "").digest("base64url") === log.challenge);
        send(200, {
          access_token: "access-token-for-test", expires_in: 3600, scope: state.behaviour.scope, token_type: "Bearer",
          ...(state.behaviour.refreshToken === null ? {} : { refresh_token: state.behaviour.refreshToken }),
        });
      } else if (req.method === "POST" && req.url === "/revoke") { log.revoked.push((await form(req)).get("token") ?? ""); send(200, {}); }
      else if (req.method === "GET" && req.url === "/gmail/v1/users/me/profile")
        send(200, { emailAddress: state.behaviour.profileEmail, historyId: "1000" });
      else send(404, {});
    })();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, log, state,
    close: () => new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections(); }),
  };
}

let h: ApiHarness, google: Awaited<ReturnType<typeof fakeGoogle>>, tenant: string, counter = 0;
beforeAll(async () => { h = await createApiHarness(); google = await fakeGoogle(); tenant = h.a.tenantId; });
afterAll(async () => { await google?.close(); await h?.close(); });
afterEach(() => {
  google.state.behaviour = behave(); google.log.revoked.length = 0;
  google.log.exchanges = 0; google.log.verifierOk.length = 0;
});

const fresh = () => `box${++counter}@zerosum-solutions.com`;
const args = (change: Partial<ConnectArgs> = {}): ConnectArgs => ({
  tenantId: tenant, mailbox: OWNER, name: "the owner", dailyLimit: 20, dryRun: false, disconnect: false, ...change,
});
type DepsOpt = {
  tenants?: readonly string[]; domains?: readonly string[]; waitMs?: number; printed?: string[];
  operator?: (real: ConnectDeps["operator"]) => ConnectDeps["operator"];
};
function deps(c: DepsOpt = {}): ConnectDeps {
  const printed = c.printed ?? [], allowed = c.tenants ?? [tenant];
  const baseOp = createOutreachOperator(
    { db: h.database.db, clock: { now: () => new Date() }, generateId: randomUUID, outreach: { tenants: allowed } }, tenant);
  return {
    env: { tenants: allowed, domains: c.domains ?? ["zerosum-solutions.com"], publicKey: parseSealPublicKey(pair.publicKey) },
    operator: (c.operator ?? ((r) => r))(baseOp),
    makeGoogle: (redirectUrl) => createGoogleClient({
      config: {
        clientId: "client-id.example", clientSecret: "client-secret-value",
        redirectUrl, scopes: SCOPES, tokenBaseUrl: google.base,
      },
    }),
    gmail: createGmailClient({ config: { baseUrl: google.base } }),
    checkTenant: async () => undefined, print: (l) => printed.push(l),
    ...(c.waitMs === undefined ? {} : { waitMs: c.waitMs }),
  };
}
async function run(opts: { callback?: (u: URL) => string | null; change?: DepsOpt; args?: Partial<ConnectArgs> } = {}) {
  const printed: string[] = [];
  const res = connectMailbox(args(opts.args), deps({ ...opts.change, printed }))
    .then((value) => ({ value, error: null as unknown }), (error: unknown) => ({ value: null, error }));
  let consent: URL | null = null;
  for (let i = 0; i < 200 && consent === null; i += 1) {
    const line = printed.find((e) => /^https?:\/\//.test(e));
    if (line) consent = new URL(line); else await new Promise((r) => setTimeout(r, 10));
  }
  expect(consent).not.toBeNull();
  google.log.challenge = consent!.searchParams.get("code_challenge") ?? "";
  const defaultCb = (u: URL) => `${u.searchParams.get("redirect_uri")}?state=${u.searchParams.get("state")}&code=auth-code`;
  const target = (opts.callback ?? defaultCb)(consent!);
  if (target !== null) await fetch(target);
  return { ...(await res), consent: consent!, printed };
}
const stored = (email: string) => h.fixture.service(async (tx) => (await tx.query<{
  id: string; email: string; status: string; sealed_refresh_token: string | null; display_name: string; daily_limit: number;
}>("SELECT id,email,status,sealed_refresh_token,display_name,daily_limit FROM outreach_mailboxes WHERE tenant_id=$1 AND email=$2",
  [tenant, email])).rows);

describe("arguments and env", () => {
  const ID = "6f1c1b0e-3a42-4f6e-8a55-0d1d9b7b3c11";
  it("parses valid args/env and hides secrets on bad key", () => {
    expect(parseConnectMailboxArgs(["--tenant", ID, "--mailbox", "Owner-A@ZeroSum-Solutions.com", "--name", "Owner W"]))
      .toEqual({ tenantId: ID, mailbox: OWNER, name: "Owner W", dailyLimit: 20, dryRun: false, disconnect: false });
    expect(parseConnectMailboxArgs(["--tenant", ID, "--mailbox", "a@b.co", "--name", "A", "--daily-limit", "7", "--dry-run"]))
      .toMatchObject({ dailyLimit: 7, dryRun: true });
    expect(parseConnectMailboxArgs(["--tenant", ID, "--mailbox", "a@b.co", "--disconnect"]))
      .toMatchObject({ disconnect: true, name: null });

    const good = { OUTREACH_TENANTS: randomUUID(), OUTREACH_TOKEN_PUBLIC_KEY: pair.publicKey };
    expect([parseConnectEnv(good).domains, parseConnectEnv(good).publicKey.asymmetricKeyType])
      .toEqual([["zerosum-solutions.com"], "x25519"]);
    expect(parseConnectEnv({ ...good, OUTREACH_MAILBOX_DOMAINS: "A.example, b.example" }).domains).toEqual(["a.example", "b.example"]);
    expect(() => parseConnectEnv({ ...good, OUTREACH_TOKEN_PUBLIC_KEY: undefined })).toThrow(/OUTREACH_TOKEN_PUBLIC_KEY/);
    expect(() => parseConnectEnv({ ...good, OUTREACH_TENANTS: "" })).toThrow(/OUTREACH_TENANTS/);
    try { parseConnectEnv({ ...good, OUTREACH_TOKEN_PUBLIC_KEY: "secret-looking-garbage" }); } catch (e) {
      expect(String(e)).toMatch(/OUTREACH_TOKEN_PUBLIC_KEY/); expect(String(e)).not.toContain("secret-looking-garbage");
    }
  });
  it.each([
    [[]], [["--tenant", "nope", "--mailbox", "a@b.co", "--name", "A"]], [["--tenant", ID, "--mailbox", "bad", "--name", "A"]],
    [["--tenant", ID, "--mailbox", "a@b.co"]], [["--tenant", ID, "--mailbox", "a@b.co", "--name", "A", "--daily-limit", "51"]],
    [["--tenant", ID, "--mailbox", "a@b.co", "--name", "A", "--daily-limit", "0"]],
    [["--tenant", ID, "--mailbox", "a@b.co", "--name", "A", "--extra"]],
    [["--tenant", ID, "--mailbox", "a@b.co", "--name"]],
    [["--tenant", ID, "--mailbox", "a@b.co", "--name", "A", "--disconnect"]],
  ])("prints usage for %j", (argv) => {
    expect(parseConnectMailboxArgs(argv)).toBeNull();
    expect(CONNECT_MAILBOX_USAGE).toContain("outreach:connect-mailbox");
  });
});

describe("connect, store retries and failures (OS-2, OS-3)", () => {
  it("replays on lost commit answer and revokes only after three store failures", async () => {
    const m1 = fresh(); google.state.behaviour.profileEmail = m1;
    const keys: string[] = [];
    const ok = await run({
      args: { mailbox: m1 },
      change: { operator: (real) => ({ ...real, async connectMailbox(inp) {
        keys.push(inp.idempotencyKey); const r = await real.connectMailbox(inp);
        if (keys.length === 1) throw new Error("the answer was lost"); return r;
      } }) },
    });
    expect([ok.error, keys.length, new Set(keys).size, google.log.revoked, (await stored(m1)).length]).toEqual([null, 2, 1, [], 1]);

    const m2 = fresh(); google.state.behaviour.profileEmail = m2; let attempts = 0;
    const fail = await run({
      args: { mailbox: m2 },
      change: { operator: (real) => ({ ...real, async connectMailbox() { attempts += 1; throw new Error("refused"); } }) },
    });
    expect([fail.error, attempts, google.log.revoked.length, (await stored(m2)).length])
      .toEqual([expect.objectContaining({ code: "store_failed", revoked: true }), 3, 1, 0]);
  });

  it("connects matching account with PKCE/two scopes/AEAD sealing, reconnects, and disconnects", async () => {
    const { value, error, consent, printed } = await run(), id = outreachMailboxId(tenant, OWNER), sp = consent.searchParams;
    expect([error, value]).toEqual([null, { mailboxId: id, status: "active" }]);
    expect([sp.get("scope"), sp.get("access_type"), sp.get("prompt"), sp.get("login_hint"), sp.get("hd"), sp.get("code_challenge_method")])
      .toEqual([SCOPES.join(" "), "offline", "consent", OWNER, "zerosum-solutions.com", "S256"]);
    expect(sp.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    expect([google.log.verifierOk, google.log.revoked]).toEqual([[true], []]);
    const [row] = await stored(OWNER);
    expect(row).toMatchObject({ id, email: OWNER, status: "active", display_name: "the owner", daily_limit: 20 });
    expect(openRefreshToken(privateKey, { tenantId: tenant, connectionId: id }, row!.sealed_refresh_token!)).toBe("refresh-token-for-test");
    expect(openRefreshToken(privateKey, { tenantId: tenant, connectionId: randomUUID() }, row!.sealed_refresh_token!)).toBeNull();
    expect(openRefreshToken(privateKey, { tenantId: randomUUID(), connectionId: id }, row!.sealed_refresh_token!)).toBeNull();
    const out = printed.join("\n");
    expect(out).toContain(id);
    for (const s of ["refresh-token-for-test", "access-token-for-test", "auth-code"]) expect(out).not.toContain(s);

    google.state.behaviour.refreshToken = "second-refresh-token";
    expect((await run()).error).toBeNull();
    const rows = await stored(OWNER); expect(rows).toHaveLength(1);
    expect(openRefreshToken(privateKey, { tenantId: tenant, connectionId: rows[0]!.id }, rows[0]!.sealed_refresh_token!))
      .toBe("second-refresh-token");
    const dOut: string[] = [];
    expect((await disconnectMailbox(args({ disconnect: true, name: null }), deps({ printed: dOut }))).status).toBe("disconnected");
    expect(await stored(OWNER)).toMatchObject([{ status: "disconnected", sealed_refresh_token: null }]);
    expect(dOut.join("\n")).toContain("permissions");
  });

  type FailCase = readonly [string, () => void, ((u: URL) => string) | null, number, readonly string[]];
  it.each<FailCase>([
    ["state_mismatch", () => {}, (u) => `${u.searchParams.get("redirect_uri")}?state=forged&code=auth-code`, 0, []],
    ["no_refresh_token", () => { google.state.behaviour.refreshToken = null; }, null, 1, ["access-token-for-test"]],
    ["missing_scope", () => { google.state.behaviour.scope = SCOPES[0]!; }, null, 1, ["refresh-token-for-test"]],
    ["wrong_account", () => { google.state.behaviour.profileEmail = "other@zerosum-solutions.com"; }, null, 1, ["refresh-token-for-test"]],
    ["google_denied", () => {},
      (u) => `${u.searchParams.get("redirect_uri")}?state=${u.searchParams.get("state")}&error=access_denied`, 0, []],
  ])("rejects %s without storing", async (code, mutate, callback, exchanges, revoked) => {
    const mailbox = fresh(); google.state.behaviour.profileEmail = mailbox; mutate();
    const { error } = await run({ args: { mailbox }, ...(callback ? { callback } : {}) });
    expect(error).toBeInstanceOf(ConnectFailed);
    expect([(error as ConnectFailed).code, google.log.exchanges, google.log.revoked, await stored(mailbox)])
      .toEqual([code, exchanges, [...revoked], []]);
  });

  it("refuses disallowed domain/tenant before Google, times out, and supports --dry-run", async () => {
    await expect(connectMailbox(args({ mailbox: "pat@other.example" }), deps())).rejects.toMatchObject({ code: "domain_not_allowed" });
    await expect(connectMailbox(args({ mailbox: fresh() }), deps({ tenants: [randomUUID()] })))
      .rejects.toMatchObject({ code: "tenant_not_allowed" });
    expect([google.log.exchanges, await stored("pat@other.example")]).toEqual([0, []]);
    const tBox = fresh();
    await expect(connectMailbox(args({ mailbox: tBox }), deps({ waitMs: 50 }))).rejects.toMatchObject({ code: "timed_out" });
    const dBox = fresh(), printed: string[] = [];
    expect((await connectMailbox(args({ mailbox: dBox, dryRun: true }), deps({ printed }))).status).toBe("dry_run");
    expect([await stored(tBox), await stored(dBox)]).toEqual([[], []]);
    expect(printed.join("\n")).toMatch(/Nothing was written/);
  });
});
