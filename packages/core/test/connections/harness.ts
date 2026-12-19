import { randomUUID } from "node:crypto";
import { asService } from "@zs/db";
import type { TestDatabase, TwoTenantFixture } from "@zs/db/testing";
import { composioUserId, createComposioClient, createConnectionsWorker, type ConnectionsWorkerConfig,
  type ConnectionsWorkerDeps, type ConnectionsWorkerReport } from "../../src/index.js";
import type { FakeComposio } from "./fake-composio.js";

export const T0 = Date.parse("2026-11-06T12:00:00.000Z");
export const AUTH_CONFIG = "ac_shopify";
export const CALLBACK_URL = "https://dashboard.example.test/api/connections/callback";
export const ENV = "preview" as const;

export interface TestClock { ms: number; now(): Date }
export const makeClock = (ms = T0): TestClock => ({ ms, now() { return new Date(this.ms); } });

export async function addMember(fixture: TwoTenantFixture, tenantId: string, role: "owner" | "staff", at = new Date(T0)) {
  const userId = randomUUID(); const memberId = randomUUID();
  await fixture.service((tx) => tx.query(
    "INSERT INTO tenant_members (tenant_id,id,email,user_id,role,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$6)",
    [tenantId, memberId, `${role}-${memberId.slice(0, 8)}@example.com`, userId, role, at]));
  return { userId, memberId };
}
export async function newTenant(fixture: TwoTenantFixture, role: "owner" | "staff" = "owner") { const tenantId = randomUUID();
  await fixture.service((tx) => tx.query("INSERT INTO tenants (tenant_id,name) VALUES ($1,$2)",
    [tenantId, `Tenant ${tenantId.slice(0, 8)}`]));
  return { tenantId, ...(await addMember(fixture, tenantId, role)) };
}
export interface SeedConnection { tenantId: string; memberId: string; id?: string; toolkit?: string; accountId: string;
  status?: "active" | "reauthorize" | "disconnecting" | "disconnected";
  reason?: "provider_status" | "auth_error" | null; lastChecked?: Date; domain?: string; errorCode?: string | null;
}
export async function seedConnection(fixture: TwoTenantFixture, i: SeedConnection): Promise<string> {
  const id = i.id ?? randomUUID(); const status = i.status ?? "active";
  const reason = i.reason ?? (status === "reauthorize" ? "provider_status" : null);
  await fixture.service((tx) => tx.query(
    "INSERT INTO connections (tenant_id,id,tier,toolkit,composio_account_id,external_account_id,account_domain,account_label," +
    "status,reauthorize_reason,connected_by,last_checked_at,last_error_code,created_at,updated_at) " +
    "VALUES ($1,$2,'composio',$3,$4,'8812345',$5,$6,$7,$8,$9,$10,$11,$12,$12)",
    [i.tenantId, id, i.toolkit ?? "shopify", i.accountId, i.domain ?? "testshop.myshopify.com",
      status === "disconnected" ? null : "Test Shop", status, reason, i.memberId,
      i.lastChecked ?? new Date(T0), i.errorCode ?? null, new Date(T0)]));
  return id;
}
export const statusOf = (fixture: TwoTenantFixture, tenantId: string, id: string) =>
  fixture.service(async (tx) => (await tx.query<{ status: string; reauthorize_reason: string | null; account_label: string | null;
    last_error_code: string | null; last_checked_at: Date }>(
    "SELECT status, reauthorize_reason, account_label, last_error_code, last_checked_at FROM connections WHERE tenant_id=$1 AND id=$2",
    [tenantId, id])).rows[0]!);
export const attemptOf = (fixture: TwoTenantFixture, tenantId: string, id: string) =>
  fixture.service(async (tx) => (await tx.query<{ status: string }>(
    "SELECT status FROM connection_attempts WHERE tenant_id=$1 AND id=$2", [tenantId, id])).rows[0]);
export function makeWorker(db: TestDatabase, fake: FakeComposio, clock: TestClock, extra: Partial<ConnectionsWorkerConfig> = {},
  reports: ConnectionsWorkerReport[] = [], native?: ConnectionsWorkerDeps["native"]) { return createConnectionsWorker({
    service: (work) => asService(db.servicePool, work),
    composio: createComposioClient({ apiKey: "test-key", baseUrl: "https://composio.test/api/v3.1", fetch: fake.fetch, timeoutMs: 1500 }),
    clock, config: { env: ENV, callbackUrl: CALLBACK_URL, authConfigIds: { shopify: AUTH_CONFIG }, ...extra },
    report: (e) => reports.push(e), ...(native ? { native } : {}), });
}
export async function startAttempt(w: ReturnType<typeof makeWorker>,
  i: { tenantId: string; createdBy: string; shop?: string; browserHash?: string }) {
  const attemptId = randomUUID(); const connectionId = randomUUID();
  const linked = await w.link({ tenantId: i.tenantId, toolkit: "shopify", attemptId, connectionId,
    shopDomain: i.shop ?? "testshop.myshopify.com", createdBy: i.createdBy, browserHash: i.browserHash ?? "b".repeat(43) });
  if (linked.outcome !== "linked") throw new Error(`link refused: ${linked.code}`);
  return { attemptId, connectionId, accountId: linked.composioAccountId, linked };
}
export const exhaustOrgBudget = (db: TestDatabase) => db.pool.query(
  "INSERT INTO rate_limit_buckets (key, window_start, expires_at, count) VALUES " +
  "(sha256(convert_to('composio-org:preview','UTF8')), $1, $2, 500) " +
  "ON CONFLICT (key) DO UPDATE SET count = 500, window_start = $1, expires_at = $2", [new Date(T0), new Date(T0 + 60_000)]);
export const clearConnTables = async (db: TestDatabase, extra: string[] = []) => {
  for (const t of ["connections", "connection_attempts", "connector_request_nonces", "rate_limit_buckets", ...extra]) {
    await db.pool.query(`DELETE FROM ${t}`);
  } };
export const NATIVE_TIER_STUB: NonNullable<ConnectionsWorkerDeps["native"]> = {
  run: async () => { throw new Error("unused"); }, finishDisconnect: async () => "disconnected", pass: async () => ({ refreshed: 0 }), };
export { composioUserId };
