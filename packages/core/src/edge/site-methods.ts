// Shared site methods for /v1/sites (members) and /automation/v1/sites (tokens, hub-access.md H-15).
import * as C from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { assertSitePublishRoom } from "../billing/plan-gate.js";
import { assertImagesApproved } from "../images/gate.js";
import {
  activateSiteRelease, createBlobReader, getRelease, getSite, listReleases, publishSiteRelease, putSiteBlob,
  storeReleaseFiles, syncSiteEdge, verifyCompiledSite, type ProjectOptions, type VerifiedRelease,
} from "../sites/index.js";
import { timeBudget, withinBudget } from "./dispatch-util.js";
import { SiteStoreUnavailable } from "./errors.js";
import { derivedId } from "./ids.js";
import { parseInput, type EdgeDependencies } from "./session.js";

const SITE_SYNC_TIMEOUT_MS = 5_000, SITE_SYNC_MARGIN_MS = 1_000;
function recordedRelease(earlier: { action_type: string; payload: unknown }, siteId: string): VerifiedRelease | null {
  const p = earlier.payload as { siteId?: unknown; entry?: unknown; digest?: unknown; files?: unknown };
  if (earlier.action_type !== "site.release.publish" || p.siteId !== siteId) return null;
  const entry = C.sitePathSchema.safeParse(p.entry), digest = C.sha256HexSchema.safeParse(p.digest);
  const files = C.siteFilesSchema.safeParse(p.files);
  return entry.success && digest.success && files.success
    ? { entry: entry.data, digest: digest.data, files: files.data, bytes: new Map() } : null;
}
type PubReq = ReturnType<typeof C.publishSiteRequestSchema.parse>;
type BodySchema = Parameters<typeof parseInput<PubReq>>[0];
export interface SiteMethodsHost {
  readonly deps: Pick<EdgeDependencies, "clock" | "db" | "sites" | "timeLeft">;
  readonly tenantId: string;
  readonly read: <T>(siteId: string, work: (tx: Transaction) => Promise<T>) => Promise<T>;
  readonly dispatch: (command: C.ActionCommand) => Promise<C.ActionResult>;
  readonly syncAuthorize: (siteId: string) => (tx: Transaction) => Promise<void>;
  readonly envelope: (rawKey: unknown, siteId: string) => {
    readonly target: { readonly tenantId: string; readonly type: "site"; readonly id: string };
    readonly approvalReference: { readonly tenantId: string; readonly id: string };
    readonly idempotencyKey: string;
  };
}
export function createSiteMethods(host: SiteMethodsHost) {
  const { deps, tenantId, read } = host;
  const requireSites = () => { if (!deps.sites) throw new C.NotFound(); return deps.sites; };
  const siteCtx = (raw: unknown) => ({ sites: requireSites(), id: parseInput(C.uuidSchema, raw, "site ID") });
  const syncSite = (sites: NonNullable<EdgeDependencies["sites"]>, siteId: string, opts?: ProjectOptions) => {
    const budget = timeBudget(deps.timeLeft, sites.syncTimeoutMs ?? SITE_SYNC_TIMEOUT_MS, SITE_SYNC_MARGIN_MS);
    if (budget <= 0) return Promise.resolve<C.SiteEdgeStatus>("pending");
    return withinBudget(syncSiteEdge(deps.db, sites.store, tenantId, siteId, host.syncAuthorize(siteId), opts), budget, "pending");
  };
  const syncAfter = (sites: NonNullable<EdgeDependencies["sites"]>, siteId: string, opts?: ProjectOptions) =>
    syncSite(sites, siteId, opts).catch(() => "pending" as const);
  const compile = async (sites: NonNullable<EdgeDependencies["sites"]>, spec: PubReq["spec"]) =>
    verifyCompiledSite(await sites.compiler.compile(spec, { blobs: createBlobReader(sites.store, tenantId) }));
  return {
    requireSites,
    getSite: (siteId: unknown) => { const { id } = siteCtx(siteId); return read(id, (tx) => getSite(tx, tenantId, id)); },
    listSiteReleases: async (siteId: unknown) => {
      const { id } = siteCtx(siteId);
      return { items: await read(id, (tx) => listReleases(tx, tenantId, id)) };
    },
    getSiteRelease: (siteId: unknown, releaseId: unknown) => {
      const { id } = siteCtx(siteId);
      const release = parseInput(C.uuidSchema, releaseId, "release ID");
      return read(id, (tx) => getRelease(tx, tenantId, id, release));
    },
    /** Compile, store files, dispatch release, project to edge; retries reuse stored release without compiling. */
    async publishSite(siteId: unknown, body: unknown, key: unknown, bodySchema: BodySchema = C.publishSiteRequestSchema) {
      const { sites, id } = siteCtx(siteId);
      const req = parseInput(bodySchema, body), rest = host.envelope(key, id);
      const recorded = await read(id, async (tx) => {
        const site = await getSite(tx, tenantId, id);
        const earlier = (await tx.query<{ action_type: string; payload: unknown }>(
          "SELECT action_type, payload FROM actions WHERE tenant_id=$1 AND idempotency_key=$2",
          [tenantId, rest.idempotencyKey])).rows[0];
        if (!earlier && req.expectedCurrentReleaseId !== undefined && site.currentReleaseId !== req.expectedCurrentReleaseId)
          throw new C.Conflict("Another release went live since this edit started", { reason: "stale_release" });
        if (!earlier) await assertSitePublishRoom(tx, tenantId, new Date(deps.clock.now().getTime()));
        if (earlier === undefined) return null;
        const release = recordedRelease(earlier, id);
        if (!release) throw new C.IdempotencyConflict();
        return release;
      });
      const release = recorded ?? await compile(sites, req.spec);
      if (!recorded) await read(id, (tx) => assertImagesApproved(tx, tenantId, release.files));
      const verifiedBlobs = recorded ? undefined : await storeReleaseFiles(sites.store, tenantId, release)
        .catch((cause: unknown) => { throw new SiteStoreUnavailable({ cause }); });
      const output = await publishSiteRelease({
        actionType: "site.release.publish", ...rest,
        payload: {
          siteId: id, releaseId: derivedId(tenantId, rest.idempotencyKey, "site_release"), spec: req.spec,
          entry: release.entry, digest: release.digest, files: [...release.files],
          ...(req.expectedCurrentReleaseId !== undefined ? { expectedCurrentReleaseId: req.expectedCurrentReleaseId } : {}),
        },
      }, { dispatch: host.dispatch });
      return { ...output, edge: await syncAfter(sites, id, verifiedBlobs ? { verifiedBlobs } : {}) };
    },
    async previewSite(siteId: unknown, body: unknown, bodySchema: BodySchema = C.publishSiteRequestSchema) {
      const { sites, id } = siteCtx(siteId), req = parseInput(bodySchema, body);
      await read(id, (tx) => getSite(tx, tenantId, id));
      const release = await compile(sites, req.spec);
      const entry = release.files.find((f) => f.path === release.entry)!;
      const entryHtml = entry.mediaType.startsWith("text/html") && entry.bytes <= C.SITE_PREVIEW_HTML_BYTES
        ? new TextDecoder("utf-8", { fatal: false }).decode(release.bytes.get(entry.path)) : null;
      return { entry: release.entry, digest: release.digest, files: [...release.files], entryHtml };
    },
    async putSiteBlob(siteId: unknown, sha256: unknown, bytes: Uint8Array) {
      const { sites, id } = siteCtx(siteId);
      await read(id, (tx) => getSite(tx, tenantId, id));
      return putSiteBlob(sites.store, tenantId, sha256, bytes);
    },
    async activateSiteRelease(siteId: unknown, releaseId: unknown, body: unknown, key: unknown) {
      const { sites, id } = siteCtx(siteId);
      const release = parseInput(C.uuidSchema, releaseId, "release ID");
      const req = parseInput(C.activateSiteReleaseRequestSchema, body);
      const output = await activateSiteRelease({
        actionType: "site.release.activate", ...host.envelope(key, id),
        payload: { siteId: id, releaseId: release, expectedCurrentReleaseId: req.expectedCurrentReleaseId },
      }, { dispatch: host.dispatch });
      return { ...output, edge: await syncAfter(sites, id) };
    },
    async syncSite(siteId: unknown) {
      const { sites, id } = siteCtx(siteId);
      return { site: await read(id, (tx) => getSite(tx, tenantId, id)), edge: await syncSite(sites, id) };
    },
  };
}
export type SiteMethods = ReturnType<typeof createSiteMethods>;
