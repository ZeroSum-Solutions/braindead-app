import { randomUUID } from "node:crypto";
import { expect, onTestFinished, vi } from "vitest";
import { createDealOutputSchema, createOrFindContactOutputSchema, type SiteObjectStore } from "@zs/contracts";
import type { ScopedDatabase } from "@zs/db";
import {
  createTestDatabase, createTwoTenantFixture, startAuthSession, upsertAuthUser,
  type TestDatabase, type TwoTenantFixture,
} from "@zs/db/testing";
import {
  createLocalStubSessionCheck, InMemoryAudioStore, InMemoryIntakeFileStore, InMemoryVoicemails, signBookingKey,
  type AutomationEdgeConfig, type EnrichmentConfigInput, type ImageDependencies, type SiteCompiler,
} from "@zs/core";
import {
  createApp, createHs256Verifier, createPostgresRateLimiter,
  type App, type AppConfig, type PublicIntakeConfig, type RateLimiter, type ResendInboundWebhookConfig,
  type ResendWebhookConfig, type SignInLimitConfig, type TwilioWebhookConfig, type UnsubscribeConfig,
} from "../src/app.js";
import { signDevToken } from "../src/dev-token.js";
const synth = (tag: string, ch: string, n = 32) => ["test", tag, ch.repeat(n)].join("-");
const whsec = (tag: string, ch: string) => "whsec_" + Buffer.from(synth(tag, ch)).toString("base64");
const opt = <K extends string, V>(k: K, v: V | undefined) => (v ? { [k]: v } : {});
export const SECRET = synth("secret", "x");
export const NOW = "2026-10-19T08:00:00.000Z";
export const ORIGIN = "http://localhost:3000";
export const clock = { now: () => new Date(NOW) };
export const KEY_SECRET = synth("booking", "k");
export const PREVIOUS_KEY_SECRET = synth("booking", "p");
export const PUBLIC_BASE_URL = "https://book.test";
export const UNSUBSCRIBE_SECRET = synth("unsubscribe", "u");
export const SIGN_IN_LIMITER_SECRET = synth("sign-in-limiter", "l");
export const PREVIOUS_UNSUBSCRIBE_SECRET = synth("unsubscribe", "q");
export const RESEND_WEBHOOK_SECRET = whsec("resend", "w");
export const TWILIO_AUTH_TOKEN = "0123456789abcdef".repeat(2);
export const PREVIOUS_TWILIO_AUTH_TOKEN = "fedcba9876543210".repeat(2);
export const TWILIO_ACCOUNT_SID = `AC${"a1".repeat(16)}`;
export const TWILIO_WEBHOOK_BASE_URL = "https://api.example.test";
export const WORKER_TOKEN = synth("worker", "w");
export const INTAKE_WORKER_TOKEN = synth("intake", "i");
export const ACTIVEPIECES_KEY_SECRET = synth("activepieces", "a");
export const RESEND_INBOUND_WEBHOOK_SECRET = whsec("inbound", "i");
export const PREVIOUS_RESEND_INBOUND_WEBHOOK_SECRET = whsec("inbound", "p");
export const INBOUND_EMAIL_DOMAIN = "reply.haldenrowe.example";
export const PREVIOUS_RESEND_WEBHOOK_SECRET = whsec("resend", "r");
export interface MemberSetup {
  tenantId: string; actorId: string; sessionId: string; memberId: string; email: string; role: "owner" | "staff"; token: string;
}
export interface TenantSetup extends MemberSetup { resourceId: string; pipelineId: string; stages: [string, string]; }
export interface ApiHarness {
  database: TestDatabase; fixture: TwoTenantFixture; app: App; a: TenantSetup; b: TenantSetup;
  transcription?: { audio: InMemoryAudioStore; voicemails: InMemoryVoicemails };
  documentIntake?: { store: InMemoryIntakeFileStore }; close(): Promise<void>;
}
export interface HarnessOptions {
  publicIntake?: Partial<PublicIntakeConfig>; limiterStore?: "memory" | "postgres"; unsubscribe?: Partial<UnsubscribeConfig>;
  signInLimit?: Partial<SignInLimitConfig>; resendWebhook?: Partial<ResendWebhookConfig>;
  resendInboundWebhook?: Partial<ResendInboundWebhookConfig>; twilioWebhook?: Partial<TwilioWebhookConfig>;
  activepieces?: Partial<AutomationEdgeConfig>; enrichment?: EnrichmentConfigInput; transcription?: boolean; documentIntake?: boolean;
  clock?: { now(): Date }; config?: Pick<AppConfig, "requestTimeoutMs" | "usageWriteTimeoutMs">;
  sites?: { store: SiteObjectStore; compiler: SiteCompiler; syncTimeoutMs?: number };
  images?: ImageDependencies; outreach?: { tenants: readonly string[] }; alerts?: { publicKey: string };
}
export interface Call { token?: string; body?: unknown; key?: string; headers?: Record<string, string>; socket?: string; }
export interface PageSetup { pageId: string; key: string; }
export const tokenFor = (m: Pick<MemberSetup, "tenantId" | "actorId" | "sessionId">, ttl = 3600): Promise<string> =>
  signDevToken(SECRET, m, clock, ttl);
export async function signedInMember(
  database: TestDatabase, fixture: TwoTenantFixture, tenantId: string, role: "owner" | "staff",
  options: { membership?: boolean } = {},
): Promise<MemberSetup> {
  const memberId = randomUUID();
  const email = `${role}-${memberId.slice(0, 8)}@example.com`;
  const actorId = await upsertAuthUser(database.pool, { email, appMetadata: { tenant_id: tenantId } });
  const sessionId = await startAuthSession(database.pool, actorId);
  if (options.membership ?? true) {
    await fixture.service((tx) => tx.query(
      "INSERT INTO tenant_members (tenant_id,id,email,user_id,role,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$6)",
      [tenantId, memberId, email, actorId, role, NOW]));
  }
  const member = { tenantId, actorId, sessionId, memberId, email, role };
  return { ...member, token: await tokenFor(member) };
}
async function provision(database: TestDatabase, fixture: TwoTenantFixture, tenantId: string): Promise<TenantSetup> {
  const [resourceId, pipelineId] = [randomUUID(), randomUUID()];
  const stages: [string, string] = [randomUUID(), randomUUID()];
  await fixture.service(async (tx) => {
    await tx.query("INSERT INTO booking_resources (tenant_id,id,time_zone,weekly,overrides,slot_length_minutes,slot_step_minutes,"
      + "buffer_before_minutes,buffer_after_minutes,minimum_notice_minutes,booking_horizon_minutes)"
      + " VALUES ($1,$2,'UTC',$3::jsonb,'[]'::jsonb,60,30,0,0,0,20160)",
    [tenantId, resourceId, JSON.stringify([{ weekday: 1, windows: [{ startMinute: 540, endMinute: 1020 }] }])]);
    await tx.query("INSERT INTO crm_pipelines (tenant_id,id,name) VALUES ($1,$2,'Sales')", [tenantId, pipelineId]);
    await tx.query("INSERT INTO crm_stages (tenant_id,id,pipeline_id,name,position,outcome)"
      + " VALUES ($1,$2,$3,'New',0,'open'),($1,$4,$3,'Won',1,'won')", [tenantId, stages[0], pipelineId, stages[1]]);
  });
  return { ...(await signedInMember(database, fixture, tenantId, "owner")), resourceId, pipelineId, stages };
}
const mkApp = (db: ScopedDatabase, appClock: { now(): Date }, config: Partial<AppConfig>, extra: Record<string, unknown>) =>
  createApp({ verifier: createHs256Verifier(SECRET, { clock: appClock }), sessionCheck: createLocalStubSessionCheck(db, appClock),
    clock: appClock, db, generateId: randomUUID, config: { allowedOrigins: [ORIGIN], ...config }, ...extra });
export async function createApiHarness(options: HarnessOptions = {}): Promise<ApiHarness> {
  const database = await createTestDatabase();
  const fixture = await createTwoTenantFixture(database);
  const appClock = options.clock ?? clock;
  const shared = options.limiterStore === "postgres" ? { limiter: createPostgresRateLimiter(database.db, appClock) } : {};
  const transcription = options.transcription ? { audio: new InMemoryAudioStore(), voicemails: new InMemoryVoicemails() } : undefined;
  const documentIntake = options.documentIntake ? { store: new InMemoryIntakeFileStore() } : undefined;
  const app = mkApp(database.db, appClock, options.config ?? {}, {
    ...opt("enrichment", options.enrichment), ...opt("sites", options.sites),
    ...opt("images", options.images), ...opt("outreach", options.outreach), ...opt("alerts", options.alerts),
    ...opt("publicIntake", options.publicIntake && { keySecrets: { current: KEY_SECRET }, publicBaseUrl: PUBLIC_BASE_URL,
      ...shared, ...options.publicIntake }),
    ...opt("unsubscribe", options.unsubscribe && { tokenSecrets: { current: UNSUBSCRIBE_SECRET }, ...shared, ...options.unsubscribe }),
    ...opt("signInLimit", options.signInLimit && { secrets: { current: SIGN_IN_LIMITER_SECRET }, ...shared, ...options.signInLimit }),
    ...opt("resendWebhook", options.resendWebhook && { secrets: { current: RESEND_WEBHOOK_SECRET }, ...options.resendWebhook }),
    ...opt("resendInboundWebhook", options.resendInboundWebhook && { secrets: { current: RESEND_INBOUND_WEBHOOK_SECRET },
      domain: INBOUND_EMAIL_DOMAIN, ...options.resendInboundWebhook }),
    ...opt("twilioWebhook", options.twilioWebhook && { tokens: { current: TWILIO_AUTH_TOKEN }, accountSid: TWILIO_ACCOUNT_SID,
      webhookBaseUrl: TWILIO_WEBHOOK_BASE_URL, ...options.twilioWebhook }),
    ...opt("activepieces", options.activepieces && { keySecrets: { current: ACTIVEPIECES_KEY_SECRET }, ...options.activepieces }),
    ...opt("transcription", transcription && { ...transcription, workerToken: WORKER_TOKEN }),
    ...opt("documentIntake", documentIntake && { ...documentIntake, workerToken: INTAKE_WORKER_TOKEN }),
  });
  const [a, b] = [await provision(database, fixture, fixture.a.tenantId), await provision(database, fixture, fixture.b.tenantId)];
  return { database, fixture, app, a, b, ...opt("transcription", transcription), ...opt("documentIntake", documentIntake),
    close: () => database.close() };
}
export function appOnDatabase(db: ScopedDatabase, options: {
  clock?: { now(): Date }; onError?: (error: unknown) => void; activepieces?: boolean;
  requestTimeoutMs?: number; usageWriteTimeoutMs?: number;
  signInLimit?: { limiter?: RateLimiter; secrets?: SignInLimitConfig["secrets"] };
  sites?: { store: SiteObjectStore; compiler: SiteCompiler }; resendInboundWebhook?: ResendInboundWebhookConfig;
} = {}): App {
  const appClock = options.clock ?? clock;
  return mkApp(db, appClock, {
    ...opt("requestTimeoutMs", options.requestTimeoutMs),
    ...(options.usageWriteTimeoutMs === undefined ? {} : { usageWriteTimeoutMs: options.usageWriteTimeoutMs }),
  }, {
    ...(options.activepieces === false ? {} : { activepieces: { keySecrets: { current: ACTIVEPIECES_KEY_SECRET } } }),
    ...opt("onError", options.onError), ...opt("sites", options.sites), ...opt("resendInboundWebhook", options.resendInboundWebhook),
    ...opt("signInLimit", options.signInLimit && { secrets: options.signInLimit.secrets ?? { current: SIGN_IN_LIMITER_SECRET },
      limiter: options.signInLimit.limiter ?? createPostgresRateLimiter(db, appClock) }),
  });
}
export async function call(app: App, method: string, path: string, options: Call = {}) {
  const headers: Record<string, string> = { ...options.headers };
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  if (options.key) headers["Idempotency-Key"] = options.key;
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  const env = options.socket === undefined ? undefined : { incoming: { socket: { remoteAddress: options.socket } } };
  const body = options.body === undefined ? undefined : JSON.stringify(options.body);
  const res = await app.request(path, { method, headers, ...(body === undefined ? {} : { body }) }, env);
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : null };
}
export async function contactAndDeal(harness: ApiHarness, tenant: TenantSetup, email: string) {
  const c = createOrFindContactOutputSchema.parse((await call(harness.app, "POST", "/v1/crm/contacts",
    { token: tenant.token, key: randomUUID(), body: { displayName: "Ada", email } })).body);
  const d = createDealOutputSchema.parse((await call(harness.app, "POST", "/v1/crm/deals", { token: tenant.token, key: randomUUID(),
    body: { contactId: c.result.contact.id, pipelineId: tenant.pipelineId, stageId: tenant.stages[0], title: "Ring" } })).body);
  return { contactId: c.result.contact.id, dealId: d.result.id };
}
export async function provisionPage(
  harness: ApiHarness, tenant: TenantSetup, options: { published?: boolean; resourceIds?: string[]; disclosureVersion?: string } = {},
): Promise<PageSetup> {
  const pageId = randomUUID();
  await harness.fixture.service(async (tx) => {
    await tx.query("INSERT INTO booking_pages (tenant_id,id,title,published,disclosure_version,created_at)"
      + " VALUES ($1,$2,'Book a fitting',$3,$4,$5)",
    [tenant.tenantId, pageId, options.published ?? true, options.disclosureVersion ?? "v1", NOW]);
    for (const [pos, rid] of (options.resourceIds ?? [tenant.resourceId]).entries()) {
      await tx.query("INSERT INTO booking_page_resources (tenant_id,page_id,resource_id,position) VALUES ($1,$2,$3,$4)",
        [tenant.tenantId, pageId, rid, pos]);
    }
  });
  return { pageId, key: signBookingKey(KEY_SECRET, { tenantId: tenant.tenantId, pageId }) };
}
export async function answeredAtDeadline<T>(request: () => Promise<T>, parked: Promise<unknown>, deadlineMs: number): Promise<T> {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => { vi.useRealTimers(); });
  try {
    let settled = false;
    const pending = request().finally(() => { settled = true; });
    pending.catch(() => undefined);
    await Promise.race([parked, pending]);
    await vi.advanceTimersByTimeAsync(deadlineMs - 1);
    expect(settled, "answered before the deadline").toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    return await pending;
  } finally { vi.useRealTimers(); }
}
export async function waitUntil(condition: () => Promise<boolean> | boolean, what = "a condition"): Promise<void> {
  let done = false;
  onTestFinished(() => { done = true; });
  for (;;) {
    if (done) throw new Error(`the test ended while waiting for ${what}`);
    if (await condition()) break;
    if (done) throw new Error(`the test ended while waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}
