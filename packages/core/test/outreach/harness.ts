// Shared test world for outreach tests: local Postgres, sealed fake tokens, FakeGmail only.
import { randomUUID } from "node:crypto";
import {
  OUTREACH_CAMPAIGN_ACTIVATE_ACTION, OUTREACH_CAMPAIGN_TARGET,
  OUTREACH_MAILBOX_CONNECT_ACTION, OUTREACH_MAILBOX_DISCONNECT_ACTION, OUTREACH_MAILBOX_TARGET, type MemberRole,
} from "@zs/contracts";
import { createTestDatabase, createTwoTenantFixture } from "@zs/db/testing";
import {
  createOutreachSession, createOutreachWorker, createSession, derivedId, FakeGmail, generateSealKeyPair,
  parseSealPublicKey, sealRefreshToken,
  type EdgeDependencies, type OutreachReport, type OutreachWorkerConfig, type parseSealPrivateKey,
} from "../../src/index.js";
import { directDispatch, memberAuthorize } from "../../src/edge/session.js";
import { only } from "../../src/edge/dispatch-util.js";

export const MONDAY_0700_LA = Date.parse("2026-11-09T15:00:00.000Z");
export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
export const OPEN = MONDAY_0700_LA + 90 * MINUTE;
export const WINDOW_START = MONDAY_0700_LA + 60 * MINUTE;
export const THURSDAY = Date.parse("2026-11-12T16:30:00.000Z");
export const ADDR = "owner-a@zerosum-solutions.com";
export const OTHER = "owner-b@zerosum-solutions.com";
export const SCOPES = ["https://www.googleapis.com/auth/gmail.send", "https://www.googleapis.com/auth/gmail.metadata"];
export const ADDRESS = { line1: "1 Market St", city: "San Francisco", region: "CA", postalCode: "94105", country: "US" };

export async function createWorld() {
  const database = await createTestDatabase();
  const fixture = await createTwoTenantFixture(database);
  const time = { ms: MONDAY_0700_LA };
  const clock = { now: () => new Date(time.ms) };
  const seal = generateSealKeyPair();
  const publicKey = parseSealPublicKey(seal.publicKey);
  const rows = <T extends Record<string, any> = Record<string, any>>(sql: string, params: unknown[] = []) =>
    fixture.service(async (tx) => (await tx.query<T>(sql, params)).rows);
  const deps = (allowed: readonly string[]): EdgeDependencies => ({
    db: database.db, clock, generateId: randomUUID, outreach: { tenants: allowed },
  });
  const op = (tenantId: string, allowed: readonly string[]) =>
    directDispatch(deps(allowed), tenantId, derivedId(tenantId, "outreach", "operator"),
      only(OUTREACH_MAILBOX_CONNECT_ACTION, OUTREACH_MAILBOX_DISCONNECT_ACTION), { outreach: { tenants: allowed } });
  const profile = (tenantId: string, change: { timeZone?: string | null; postalAddress?: unknown; legalName?: string | null } = {}) =>
    rows("UPDATE business_profiles SET time_zone=$2,postal_address=$3,legal_name=$4 WHERE tenant_id=$1", [
      tenantId,
      change.timeZone === undefined ? "America/Los_Angeles" : change.timeZone,
      change.postalAddress === null ? null : JSON.stringify(change.postalAddress === undefined ? ADDRESS : change.postalAddress),
      change.legalName === undefined ? "Zero Sum Solutions LLC" : change.legalName,
    ]).then(() => undefined);
  const owner = (tenantId: string, actorId: string, allowed: readonly string[]) =>
    createOutreachSession(deps(allowed), { tenantId, actorId });
  const member_session = (tenantId: string, actorId: string, allowed: readonly string[] = []) =>
    createSession(deps(allowed), { tenantId, actorId });
  return {
    database, fixture, time, clock, seal, deps, rows, profile, owner, member_session,
    async tenant(name: string, opts: { profile?: boolean } = {}) {
      const id = randomUUID();
      await fixture.service((tx) => tx.query("INSERT INTO tenants (tenant_id,name) VALUES ($1,$2)", [id, name]));
      if (opts.profile !== false) await profile(id);
      return id;
    },
    async member(tenantId: string, role: MemberRole) {
      const userId = randomUUID();
      await rows("INSERT INTO tenant_members (tenant_id,id,email,user_id,role,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$6)",
        [tenantId, randomUUID(), `${role}-${userId.slice(0, 8)}@example.com`, userId, role, new Date(time.ms)]);
      return userId;
    },
    async mailbox(tenantId: string, address: string, opts: { displayName?: string; dailyLimit?: number; allowed?: string[] } = {}) {
      const mailboxId = derivedId(tenantId, "outreach-mailbox", address);
      const sealed = sealRefreshToken(publicKey, { tenantId, connectionId: mailboxId }, `fake-refresh-${address}`);
      await op(tenantId, opts.allowed ?? [tenantId])({
        actionType: OUTREACH_MAILBOX_CONNECT_ACTION, target: { tenantId, type: OUTREACH_MAILBOX_TARGET, id: mailboxId },
        approvalReference: { tenantId, id: randomUUID() }, idempotencyKey: `outreach:mailbox:${mailboxId}:${sealed.slice(-16)}`,
        payload: {
          mailboxId, email: address, displayName: opts.displayName ?? "Sam Sender", dailyLimit: opts.dailyLimit ?? 20,
          sealedRefreshToken: sealed, grantedScopes: SCOPES,
        },
      });
      return mailboxId;
    },
    disconnect: (tenantId: string, mailboxId: string, allowed = [tenantId]) => op(tenantId, allowed)({
      actionType: OUTREACH_MAILBOX_DISCONNECT_ACTION, target: { tenantId, type: OUTREACH_MAILBOX_TARGET, id: mailboxId },
      approvalReference: { tenantId, id: randomUUID() }, idempotencyKey: `outreach:mailbox:${mailboxId}:disconnect-${randomUUID()}`,
      payload: { mailboxId },
    }),
    suppress: (tenantId: string, address: string, reason = "unsubscribe") => rows(
      "INSERT INTO suppressions (tenant_id,channel,address,reason,source,created_at) VALUES ($1,'email',$2,$3,'test',$4)",
      [tenantId, address, reason, new Date(time.ms)]).then(() => undefined),
    async denyConsent(tenantId: string, email: string) {
      const id = randomUUID();
      await rows("INSERT INTO crm_contacts (tenant_id,id,display_name,normalized_email,created_at,updated_at) " +
        "VALUES ($1,$2,'No Mail',$3,now(),now())", [tenantId, id, email]);
      await rows("INSERT INTO crm_contact_consent (tenant_id,contact_id,channel,status,source,recorded_at) " +
        "VALUES ($1,$2,'email','denied','test',now())", [tenantId, id]);
    },
    async activate(tenantId: string, actorId: string, campaignId: string, sess = member_session(tenantId, actorId, [tenantId])) {
      const { approvalId } = await owner(tenantId, actorId, [tenantId]).requestActivation(campaignId, randomUUID());
      return sess.approveApproval(approvalId, {}, randomUUID());
    },
    directActivate: (tenantId: string, actorId: string, campaignId: string, contentDigest: string, prospectCount: number) =>
      directDispatch(deps([tenantId]), tenantId, actorId, memberAuthorize(tenantId, actorId), { outreach: { tenants: [tenantId] } })({
        actionType: OUTREACH_CAMPAIGN_ACTIVATE_ACTION, target: { tenantId, type: OUTREACH_CAMPAIGN_TARGET, id: campaignId },
        approvalReference: { tenantId, id: randomUUID() }, idempotencyKey: randomUUID(),
        payload: { campaignId, contentDigest, prospectsDigest: "0".repeat(64), prospectCount },
      }),
    close: () => database.close(),
  };
}
export type World = Awaited<ReturnType<typeof createWorld>>;
export type PrivateKey = ReturnType<typeof parseSealPrivateKey>;

export function campaignBody(mailboxIds: readonly string[], change: Record<string, unknown> = {}) {
  return {
    name: "Spring outreach",
    steps: [
      { subject: "Quick idea for {{company}}", body: "Hi {{first_name}}, I help {{industry}} teams.", delayBusinessDays: 0 },
      { body: "Following up, {{first_name}}.", delayBusinessDays: 3 },
      { body: "Last note for {{company}}.", delayBusinessDays: 5 },
    ],
    window: { start: "08:00", end: "10:30" }, dailyCapPerMailbox: 2, mailboxIds: [...mailboxIds], ...change,
  };
}
export const prospect = (n: number, change: Record<string, unknown> = {}) => ({
  email: `pat${n}@acme${n}.example`, firstName: `Pat${n}`, company: `Acme ${n}`, industry: "Plumbing", ...change,
});
export const unsubToken = (body: string) => /https:\/\/hub\.example\/u\/(zsu1_[A-Za-z0-9_-]+)/.exec(body)![1]!;

export type RigOpts = {
  count?: number; addresses?: string[]; dailyLimit?: number; campaign?: Record<string, unknown>; activate?: boolean; secret?: string;
};
export async function createRig(world: World, privateKey: PrivateKey, events: OutreachReport[], opts: RigOpts = {}) {
  const addresses = opts.addresses ?? [ADDR];
  const tenant = await world.tenant("Outreach tenant");
  const ownerId = await world.member(tenant, "owner");
  const fake = new FakeGmail(world.clock);
  const mailboxes: string[] = [];
  for (const addr of addresses) {
    mailboxes.push(await world.mailbox(tenant, addr, opts.dailyLimit === undefined ? {} : { dailyLimit: opts.dailyLimit }));
    fake.addMailbox(addr);
  }
  const session = world.owner(tenant, ownerId, [tenant]);
  const body = campaignBody(mailboxes, { dailyCapPerMailbox: 50, ...opts.campaign });
  const created = (await session.createCampaign(body, randomUUID())).result;
  const count = opts.count ?? 1;
  if (count > 0) {
    await session.importProspects(created.id, { prospects: Array.from({ length: count }, (_, i) => prospect(i + 1)) }, randomUUID());
  }
  const activate = () => world.activate(tenant, ownerId, created.id);
  if (opts.activate !== false && count > 0) await activate();
  const secret = opts.secret ?? "outreach-worker-test-secret-0123456789";
  type Extra = { clock?: { now(): Date }; generateId?: () => string; oauth?: FakeGmail["oauth"] };
  const worker = (overrides: Partial<OutreachWorkerConfig> = {}, extra: Extra = {}) => createOutreachWorker({
    service: world.fixture.service, db: world.database.db, gmail: fake, oauth: extra.oauth ?? fake.oauth,
    clock: extra.clock ?? world.clock, generateId: extra.generateId ?? randomUUID,
    report: (event) => { events.push(event); },
    config: {
      privateKey, tenants: [tenant], sendEnabled: true, minGapMs: 0, probeDelayMs: 0,
      unsubscribeBaseUrl: "https://hub.example/u", unsubscribeSecret: secret, ...overrides,
    },
  });
  const sql = <T extends Record<string, any> = Record<string, any>>(query: string, params: unknown[] = []) =>
    world.rows<T>(query, [tenant, ...params]);
  const q = <T extends Record<string, any> = Record<string, any>>(query: string, ...params: unknown[]) => sql<T>(query, params);
  return {
    tenant, ownerId, mailboxes, campaignId: created.id, fake, session, worker, sql, q, activate,
    run: (overrides?: Partial<OutreachWorkerConfig>) => worker(overrides).runOnce(),
    script: (op: Parameters<FakeGmail["script"]>[1], ...outs: Array<Parameters<FakeGmail["script"]>[2]>) =>
      fake.script(addresses[0]!, op, ...outs),
    setP: (clause: string, ...params: unknown[]) => q(`UPDATE outreach_prospects SET ${clause} WHERE tenant_id=$1`, ...params),
    setBox: (clause: string, ...params: unknown[]) => q(`UPDATE outreach_mailboxes SET ${clause} WHERE tenant_id=$1`, ...params),
    importP: (prospects: unknown[]) => session.importProspects(created.id, { prospects }, randomUUID()),
    prospects: () => q<{
      id: string; email: string; status: string; next_step: number | null; due: string | null; thread_id: string | null;
    }>("SELECT id,email,status,next_step,to_char(next_due_on,'YYYY-MM-DD') AS due,thread_id " +
      "FROM outreach_prospects WHERE tenant_id=$1 ORDER BY email"),
    status: async (email: string) =>
      (await q<{ status: string }>("SELECT status FROM outreach_prospects WHERE tenant_id=$1 AND email=$2", email))[0]!.status,
    sends: () => q<{
      id: string; prospect_id: string; step_number: number; status: string; error_code: string | null;
      rfc_message_id: string | null; gmail_message_id: string | null; local_send_date: string;
    }>("SELECT id,prospect_id,step_number,status,error_code,rfc_message_id,gmail_message_id," +
      "to_char(local_send_date,'YYYY-MM-DD') AS local_send_date " +
      "FROM outreach_sends WHERE tenant_id=$1 ORDER BY attempt_started_at,step_number,id"),
    campaign: async () => (await q<{ status: string; paused_reason: string | null; activation_approval_id: string }>(
      "SELECT status,paused_reason,activation_approval_id FROM outreach_campaigns WHERE tenant_id=$1 AND id=$2", created.id))[0]!,
    box: async () => (await q<{
      status: string; paused_until: Date | null; pause_reason: string | null; history_id: string; history_resume_token: string | null;
    }>("SELECT status,paused_until,pause_reason,history_id,history_resume_token FROM outreach_mailboxes WHERE tenant_id=$1"))[0]!,
    async seed(
      prospectId: string, step: number, status: string,
      change: { date?: string; at?: Date; message?: string | null; history?: string | null; thread?: string } = {},
    ) {
      const id = randomUUID();
      await sql(
        "INSERT INTO outreach_sends (tenant_id,id,campaign_id,prospect_id,mailbox_id,step_number,status,recipient_address,subject,body," +
        "local_send_date,attempt_started_at,history_id_before,gmail_message_id,gmail_thread_id,settled_at,created_at,updated_at) " +
        "VALUES ($1,$2,$3,$4,$5,$6,$7,'seed@seed.example','Seed','Seed body',$8::date,$9,$10,$11,$12,$9,$9,$9)",
        [id, created.id, prospectId, mailboxes[0], step, status, change.date ?? "2026-11-09", change.at ?? new Date(world.time.ms),
          change.history ?? null, status === "sent" ? (change.message === undefined ? `seed-${id}` : change.message) : null,
          status === "sent" ? change.thread ?? `seed-thread-${id}` : null]);
      return id;
    },
  };
}
export type Rig = Awaited<ReturnType<typeof createRig>>;
