/** Demo managed-tier connections (connections.md C-4, C-5, C-13). */
import * as C from "@zs/contracts";
import type { ManagedConnectOutcome, ManagedConnectionsApi } from "../types";
import * as S from "./shared";

export interface DemoManagedConnectionsControls {
  setManagedConnectionsConfigured(configured: boolean): void;
  loseManagedConnectionAccess(connectionId: string): void;
  expireManagedPendingGrant(): void;
  setManagedRevokeFails(fails: boolean): void;
  setManagedTokensWithAccess(count: number): void;
}
export type DemoManagedConnectionsContext = S.DemoCtx;
export const DEMO_CONNECTIONS_WORKER_MS = 1500, DEMO_RETIRED_KEPT = 20, DEMO_MANAGED_GRANT_MS = 10 * S.MIN_MS;
interface Grant { grantId: string; toolkit: string; shopDomain: string; accountLabel: string; expiresAtMs: number; stagedBy: string }
const labelOf = (domain: string) =>
  domain.slice(0, domain.indexOf(".")).split("-").filter(Boolean).map((w) => w[0]!.toUpperCase() + w.slice(1)).join(" ");

export function createDemoManagedConnections(
  ctx: DemoManagedConnectionsContext,
): ManagedConnectionsApi & DemoManagedConnectionsControls {
  const store = S.createConnectionStore<C.Connection>(ctx, DEMO_CONNECTIONS_WORKER_MS);
  const grants = S.createGrantFlow<Grant>(ctx, "connection", DEMO_MANAGED_GRANT_MS);
  let configured = true, revokeFails = false, tokensWithAccess = 0;
  const needCfg = () => { if (!configured) throw S.notFound(); };
  const liveOf = (tk: string) => [...store.map.values()].find((i) => i.toolkit === tk && i.status !== "disconnected");
  const runWorker = () => {
    store.sweep((c) => {
      if (c.status === "disconnecting") { store.touch(c, "disconnected"); c.accountLabel = null; c.revokeFailed = revokeFails; }
    });
    const retired = [...store.map.values()].filter((i) => i.status === "disconnected").sort((a, b) =>
      (store.changedAt.get(b.id) ?? 0) - (store.changedAt.get(a.id) ?? 0)
      || b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
    for (const old of retired.slice(DEMO_RETIRED_KEPT)) { store.map.delete(old.id); store.changedAt.delete(old.id); }
  };
  return {
    listManagedConnections: async () => { await ctx.wait(); needCfg(); S.requireOwner(ctx.actor); runWorker(); return store.list(); },
    async startManagedConnect(toolkit, shopDomain) {
      await ctx.wait(); needCfg(); S.requireOwner(ctx.actor);
      const name = ctx.parse(C.toolkitSchema, toolkit);
      if (!C.connectionToolkit(name)) throw S.notFound();
      const shop = ctx.parse(C.shopDomainSchema, shopDomain);
      runWorker();
      if (liveOf(name)) throw S.conflict("already_connected");
      return grants.stage({ toolkit: name, shopDomain: shop, accountLabel: labelOf(shop) });
    },
    async getPendingManagedConnect(): Promise<C.PendingConnection | null> {
      await ctx.wait(); needCfg(); S.requireOwner(ctx.actor);
      const g = grants.active();
      return g && {
        grantId: g.grantId, toolkit: g.toolkit, shopDomain: g.shopDomain,
        accountLabel: g.accountLabel, expiresAt: S.isoAt(g.expiresAtMs), tokensWithAccess,
      };
    },
    async confirmManagedConnect(grantId) {
      await ctx.wait(); needCfg();
      const g = grants.claim(grantId);
      runWorker();
      if (liveOf(g.toolkit)) throw S.conflict("already_connected");
      const now = ctx.now().toISOString();
      return store.add({
        id: ctx.newId(), toolkit: g.toolkit, accountLabel: g.accountLabel, accountDomain: g.shopDomain, status: "active",
        tier: "composio", reauthorizeReason: null, revokeFailed: false, readBlocked: false, lastCheckedAt: now, createdAt: now,
      });
    },
    cancelManagedConnect: async () => {
      await ctx.wait();
      const cancelled = grants.clear();
      return { cancelled, revokeFailed: cancelled && revokeFails };
    },
    checkManagedConnectStatus: async (): Promise<ManagedConnectOutcome> => {
      await ctx.wait(); needCfg();
      return grants.active() ? { connection: "confirm" } : { connection: "error", reason: "expired" };
    },
    disconnectManagedConnection: (connectionId, opts) =>
      ctx.idempotent("connection.disconnect", { connectionId }, opts, () => { needCfg(); return store.disconnect(connectionId); }),
    setManagedConnectionsConfigured(v) { configured = v; },
    loseManagedConnectionAccess(id) {
      const c = store.map.get(id);
      if (c?.status === "active") { store.touch(c, "reauthorize"); c.reauthorizeReason = "auth_error"; }
    },
    expireManagedPendingGrant: () => grants.expire(),
    setManagedRevokeFails(v) { revokeFails = v; },
    setManagedTokensWithAccess(n) { tokensWithAccess = n; },
  };
}
