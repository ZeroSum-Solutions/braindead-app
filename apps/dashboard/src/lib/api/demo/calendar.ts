/** Demo Google Calendar connections (google-calendar.md G-1, G-2, G-4, G-5). */
import * as C from "@zs/contracts";
import type { CalendarSyncApi } from "../types";
import { DEMO_OWNER, type DemoResource } from "./seed";
import * as S from "./shared";

export interface DemoCalendarControls {
  setGoogleCalendarConfigured(configured: boolean): void;
  loseCalendarGrant(resourceId: string): void;
  expirePendingGrant(): void;
}
export interface DemoCalendarContext extends S.DemoCtx { resources: readonly DemoResource[] }
export const DEMO_GOOGLE_ACCOUNT = DEMO_OWNER.email!, DEMO_CALENDAR_WORKER_MS = 1500, DEMO_PENDING_GRANT_MS = 10 * S.MIN_MS;
interface Grant { grantId: string; connectionId: string; resourceId: string; accountEmail: string | null; expiresAtMs: number; stagedBy: string }
const browserConnectSchema = C.connectGoogleCalendarRequestSchema.pick({ resourceId: true });

export function createDemoCalendar(ctx: DemoCalendarContext): CalendarSyncApi & DemoCalendarControls {
  const store = S.createConnectionStore<C.CalendarConnection>(ctx, DEMO_CALENDAR_WORKER_MS);
  const byKey = new Map<string, string>(), grants = S.createGrantFlow<Grant>(ctx, "calendar", DEMO_PENDING_GRANT_MS);
  let configured = true;
  const current = (rid: string) =>
    [...store.map.values()].find((i) => i.resourceId === rid && (i.status === "active" || i.status === "reauthorize"));
  const runWorker = () => store.sweep((c, now) => {
    if (c.status === "disconnecting") store.touch(c, "disconnected");
    else if (c.status === "active" && c.lastSyncedAt === null) c.lastSyncedAt = S.isoAt(now);
  });
  return {
    listCalendarConnections: async () => { await ctx.wait(); runWorker(); return store.list(); },
    async startGoogleConnect(resourceId, opts) {
      const key = opts?.idempotencyKey;
      if (!key) throw new TypeError("calendar.google.connect needs an Idempotency-Key from the caller");
      await ctx.wait();
      if (!configured) throw S.notFound();
      const req = ctx.parse(browserConnectSchema, { resourceId });
      S.requireOwner(ctx.actor);
      if (!ctx.resources.some((r) => r.id === req.resourceId)) throw S.forbidden();
      const connectionId = byKey.get(key) ?? ctx.newId(), found = store.map.get(connectionId);
      if (found && (found.resourceId !== req.resourceId || found.status !== "active")) throw S.conflict("idempotency_key_reused");
      byKey.set(key, connectionId);
      return grants.stage({ connectionId, resourceId: req.resourceId, accountEmail: DEMO_GOOGLE_ACCOUNT });
    },
    async getPendingGoogleConnect(): Promise<C.PendingGoogleConnect | null> {
      await ctx.wait(); S.requireOwner(ctx.actor);
      const g = grants.active();
      return g && { grantId: g.grantId, resourceId: g.resourceId, accountEmail: g.accountEmail, expiresAt: S.isoAt(g.expiresAtMs) };
    },
    async confirmGoogleConnect(grantId) {
      await ctx.wait();
      const g = grants.claim(grantId), found = store.map.get(g.connectionId);
      if (found) {
        if (found.resourceId === g.resourceId && found.status === "active") return S.clone(found);
        throw S.conflict("conflict");
      }
      if (!ctx.resources.some((r) => r.id === g.resourceId)) throw S.conflict("conflict");
      const older = current(g.resourceId);
      if (older) store.touch(older, "disconnecting");
      return store.add({
        id: g.connectionId, provider: "google", resourceId: g.resourceId, calendarId: "primary",
        accountEmail: g.accountEmail, status: "active", lastSyncedAt: null, lastError: null, createdAt: ctx.now().toISOString(),
      });
    },
    discardGoogleConnect: async () => { await ctx.wait(); grants.clear(); },
    disconnectCalendar: (connectionId, opts) => ctx.idempotent(
      "calendar.google.disconnect", { connectionId }, opts, () => store.disconnect(connectionId, (id) => ctx.parse(C.uuidSchema, id)),
    ),
    setGoogleCalendarConfigured(v) { configured = v; },
    expirePendingGrant: () => grants.expire(),
    loseCalendarGrant(rid) { const c = current(rid); if (c) { store.touch(c, "reauthorize"); c.lastError = "invalid_grant"; } },
  };
}
