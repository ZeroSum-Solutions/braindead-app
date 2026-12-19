import { randomUUID } from "node:crypto";
import { expect } from "vitest";
import { automationTokenWithSecretSchema, automationUsageSchema, type AutomationScope } from "@zs/contracts";
import type { ScopedDatabase, Transaction } from "@zs/db";
import { call, type ApiHarness, type MemberSetup } from "./helpers.js";

export const MCP_URL = "http://hub.test/mcp";
export const PATIENT = { lockTimeoutMs: 600_000, statementTimeoutMs: 600_000 };
export const DATABASE_TEST_MS = 120_000;

export const mcpHeaders = (secret: string | null, extra: Record<string, string> = {}) => ({
  "Content-Type": "application/json", Accept: "application/json, text/event-stream",
  ...(secret === null ? {} : { Authorization: `Bearer ${secret}` }), ...extra,
});

export const mcpPost = (app: ApiHarness["app"], secret: string | null, body: unknown, extra: Record<string, string> = {}) =>
  app.fetch(new Request(MCP_URL, {
    method: "POST", headers: mcpHeaders(secret, extra),
    body: typeof body === "string" ? body : JSON.stringify(body),
  }));

export async function mintAutomationToken(
  h: ApiHarness, owner: MemberSetup, scopes: AutomationScope[], extra: { name?: string; expiresInDays?: number | null } = {},
) {
  const { name = `Agent ${scopes.length}`, ...rest } = extra;
  const r = await call(h.app, "POST", "/v1/integrations/activepieces/tokens", {
    token: owner.token, key: randomUUID(), body: { name, scopes, ...rest },
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return automationTokenWithSecretSchema.parse(r.body);
}

export const usageOfToken = async (h: ApiHarness, owner: MemberSetup, tokenId: string) =>
  automationUsageSchema.parse((await call(h.app, "GET",
    `/v1/integrations/activepieces/tokens/${tokenId}/usage`, { token: owner.token })).body);

export const flipSecret = (s: string) => s.slice(0, -1) + (s.endsWith("A") ? "B" : "A");

export function interceptDb(
  base: ScopedDatabase, onQuery: (tx: Transaction, sql: string, params?: unknown[]) => Promise<unknown>,
): ScopedDatabase {
  const wrap = (tx: Transaction): Transaction => ({
    query: ((sql: string, params?: unknown[]) => onQuery(tx, sql, params)) as Transaction["query"],
  });
  return {
    ...base,
    tenant: (tId, work, opts) => base.tenant(tId, (tx) => work(wrap(tx)), opts),
    withoutTenant: (work, opts) => base.withoutTenant((tx) => work(wrap(tx)), opts),
  };
}
