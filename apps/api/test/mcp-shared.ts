import { randomUUID } from "node:crypto";
import { expect } from "vitest";
import { automationTokenWithSecretSchema, automationUsageSchema, type AutomationScope } from "@zs/contracts";
import { createScopedDatabase, type ScopedDatabase, type Transaction } from "@zs/db";
import { appOnDatabase, call, type ApiHarness, type MemberSetup } from "./helpers.js";
export const MCP_URL = "http://hub.test/mcp", TOKENS_PATH = "/v1/integrations/activepieces/tokens";
export const PATIENT = { lockTimeoutMs: 600_000, statementTimeoutMs: 600_000 }, DATABASE_TEST_MS = 120_000;
let seq = 0;
export const rpcMsg = (method: string, params: Record<string, unknown> = {}) => ({ jsonrpc: "2.0", id: ++seq, method, params });
export const rpcTool = (name: string, args: Record<string, unknown> = {}) => rpcMsg("tools/call", { name, arguments: args });
export const mcpHeaders = (secret: string | null, extra: Record<string, string> = {}) => ({
  "Content-Type": "application/json", Accept: "application/json, text/event-stream",
  ...(secret === null ? {} : { Authorization: `Bearer ${secret}` }), ...extra,
});
export const mcpPost = (app: ApiHarness["app"], secret: string | null, body: unknown, extra: Record<string, string> = {}) =>
  app.fetch(new Request(MCP_URL, {
    method: "POST", headers: mcpHeaders(secret, extra), body: typeof body === "string" ? body : JSON.stringify(body),
  }));
export const patientApp = (db: ScopedDatabase, clock: { now(): Date }, extra: Record<string, unknown> = {}) =>
  appOnDatabase(db, { clock, requestTimeoutMs: 600_000, ...extra });
export const patientDb = (h: ApiHarness) => createScopedDatabase(h.database.runtimePool, PATIENT);
export const revokeToken = (h: ApiHarness, owner: MemberSetup, id: string, app = h.app) =>
  call(app, "POST", `${TOKENS_PATH}/${id}/revoke`, { token: owner.token, key: randomUUID(), body: {} });
export const qCount = async (h: ApiHarness, sql: string, p: unknown[] = []) =>
  Number((await h.database.pool.query<{ n: string }>(sql, p)).rows[0]!.n);
export const flipSecret = (s: string) => s.slice(0, -1) + (s.endsWith("A") ? "B" : "A");
export async function mintAutomationToken(
  h: ApiHarness, owner: MemberSetup, scopes: AutomationScope[], extra: { name?: string; expiresInDays?: number | null } = {},
) {
  const { name = `Agent ${scopes.length}`, ...rest } = extra;
  const r = await call(h.app, "POST", TOKENS_PATH, { token: owner.token, key: randomUUID(), body: { name, scopes, ...rest } });
  expect(r.status, JSON.stringify(r.body)).toBe(201); return automationTokenWithSecretSchema.parse(r.body);
}
export const usageOfToken = async (h: ApiHarness, owner: MemberSetup, tokenId: string) =>
  automationUsageSchema.parse((await call(h.app, "GET", `${TOKENS_PATH}/${tokenId}/usage`, { token: owner.token })).body);
export function interceptDb(
  base: ScopedDatabase, onQuery: (tx: Transaction, sql: string, params?: unknown[]) => Promise<unknown>,
): ScopedDatabase {
  const wrap = (tx: Transaction): Transaction => ({ query: ((sql: string, p?: unknown[]) => onQuery(tx, sql, p)) as Transaction["query"] });
  return {
    ...base, tenant: (tId, work, opts) => base.tenant(tId, (tx) => work(wrap(tx)), opts),
    withoutTenant: (work, opts) => base.withoutTenant((tx) => work(wrap(tx)), opts),
  };
}
