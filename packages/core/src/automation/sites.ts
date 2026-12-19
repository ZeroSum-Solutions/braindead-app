// hub-access.md H-13..H-16: site methods for automation tokens; missing allowlist entry is always NotFound.
import {
  NotFound, TenantDenied, idempotencyKeySchema, tokenPreviewSiteRequestSchema, tokenPublishSiteRequestSchema, uuidSchema,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { derivedId } from "../edge/ids.js";
import { createSiteMethods, type SiteMethodsHost } from "../edge/site-methods.js";
import { directDispatch, parseInput, type Authorize, type EdgeDependencies } from "../edge/session.js";
import { guardToken, type TokenLock } from "./guard.js";
import type { AutomationPrincipal } from "./inbound.js";

const SITE_TOKEN_ACTIONS: ReadonlySet<string> = new Set(["site.release.publish", "site.release.activate"]);

export function createAutomationSites(deps: EdgeDependencies) {
  return {
    forToken({ tenantId, tokenId, actorId }: AutomationPrincipal) {
      // H-3, H-15: lock token row, check scope (TenantDenied), then allowlist (NotFound before any site read).
      const gate = async (tx: Transaction, lock: TokenLock, siteId: unknown): Promise<string> => {
        const { row } = await guardToken(tx, deps.clock, tenantId, tokenId, lock);
        if (!row.scopes.includes("sites:publish")) throw new TenantDenied();
        const id = uuidSchema.safeParse(siteId);
        if (!id.success || !row.site_ids.includes(id.data)) throw new NotFound();
        return id.data;
      };
      const authorize: Authorize = async (tx, binding) => {
        if (!SITE_TOKEN_ACTIONS.has(binding.actionType)) throw new TenantDenied();
        await gate(tx, "update", binding.target.id);
      };
      const host: SiteMethodsHost = {
        deps, tenantId,
        read: (siteId, work) => deps.db.tenant(tenantId, async (tx) => { await gate(tx, "share", siteId); return work(tx); }),
        dispatch: directDispatch(deps, tenantId, actorId, authorize),
        syncAuthorize: (siteId) => async (tx) => { await gate(tx, "update", siteId); },
        envelope: (rawKey, siteId) => {
          const callerKey = parseInput(idempotencyKeySchema, rawKey, "Idempotency-Key");
          // Reserved `activepieces:` prefix isolates caller keys from members and other tokens (H-15).
          const idempotencyKey = `activepieces:site:${derivedId(tenantId, tokenId, callerKey)}`;
          return {
            target: { tenantId, type: "site" as const, id: siteId },
            approvalReference: { tenantId, id: derivedId(tenantId, idempotencyKey, "approval") },
            idempotencyKey,
          };
        },
      };
      const methods = createSiteMethods(host);
      // H-15, H-16: check token & site allowlist in a short tx before parsing bodies, paths or bytes.
      const wrap = <A extends unknown[], R>(fn: (siteId: unknown, ...rest: A) => Promise<R>) =>
        async (siteId: unknown, ...rest: A): Promise<R> => {
          methods.requireSites();
          await deps.db.tenant(tenantId, async (tx) => { await gate(tx, "share", siteId); });
          return fn(siteId, ...rest);
        };
      return {
        getSite: wrap(methods.getSite),
        listSiteReleases: wrap(methods.listSiteReleases),
        getSiteRelease: wrap(methods.getSiteRelease),
        publishSite: wrap((siteId, body: unknown, key: unknown) => methods.publishSite(siteId, body, key, tokenPublishSiteRequestSchema)),
        previewSite: wrap((siteId, body: unknown) => methods.previewSite(siteId, body, tokenPreviewSiteRequestSchema)),
        activateSiteRelease: wrap(methods.activateSiteRelease),
        putSiteBlob: wrap(methods.putSiteBlob),
        syncSite: wrap(methods.syncSite),
      };
    },
  };
}
export type AutomationSites = ReturnType<typeof createAutomationSites>;
export type AutomationSiteSession = ReturnType<AutomationSites["forToken"]>;
