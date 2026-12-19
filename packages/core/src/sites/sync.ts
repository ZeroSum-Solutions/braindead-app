// Edge projection: immutable manifest + CAS host pointers ordered by (assignment, version).
import {
  SITE_OBJECT_FORMAT, siteHostPointerSchema, siteObjectKeys, type SiteEdgeStatus, type SiteFile,
  type SiteHostPointer, type SiteObjectStore, type SiteReleaseManifest,
} from "@zs/contracts";
import type { ScopedDatabase, Transaction } from "@zs/db";
import { qAll, qFirst, tryJson } from "../common.js";
import { parseHost, type DetachedHost } from "./hosts.js";
import { forEachLimited, STORE_CONCURRENCY } from "./limit.js";
import { loadReleaseFiles } from "./reads.js";

const JSON_TYPE = "application/json";
const encodeJson = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));
export interface SiteEdgeState {
  readonly tenantId: string; readonly siteId: string;
  readonly hosts: readonly { readonly host: string; readonly assignment: number }[];
  readonly live: {
    readonly releaseId: string; readonly version: number; readonly entry: string;
    readonly digest: string; readonly files: readonly SiteFile[];
  } | null;
}
export interface ProjectOptions { readonly verifiedBlobs?: ReadonlySet<string> }
export async function loadSiteEdgeState(tx: Transaction, tenantId: string, siteId: string): Promise<SiteEdgeState> {
  const hosts = (await qAll<{ host: string; assignment: string }>(tx,
    "SELECT host, assignment FROM site_hosts WHERE tenant_id=$1 AND site_id=$2 ORDER BY host", [tenantId, siteId],
  )).map((r) => ({ host: r.host, assignment: Number(r.assignment) }));
  const ptr = await qFirst<{ release_id: string; version: string; entry: string; digest: string }>(tx,
    `SELECT p.release_id, p.version, r.entry, r.digest FROM site_pointers p
       JOIN site_releases r ON r.tenant_id=p.tenant_id AND r.id=p.release_id
      WHERE p.tenant_id=$1 AND p.site_id=$2`, [tenantId, siteId]);
  if (!ptr) return { tenantId, siteId, hosts, live: null };
  const files = await loadReleaseFiles(tx, tenantId, ptr.release_id);
  return { tenantId, siteId, hosts, live: { releaseId: ptr.release_id, version: Number(ptr.version),
    entry: ptr.entry, digest: ptr.digest, files } };
}
async function ensureManifest(store: SiteObjectStore, m: SiteReleaseManifest, verified: ReadonlySet<string>) {
  const key = siteObjectKeys.manifest(m.tenantId, m.releaseId);
  if (await store.head(key)) return;
  const unchecked = [...new Map(m.files.filter((f) => !verified.has(f.sha256)).map((f) => [f.sha256, f])).values()];
  await forEachLimited(unchecked, STORE_CONCURRENCY, async (f) => {
    const blob = await store.head(siteObjectKeys.blob(m.tenantId, f.sha256));
    if (!blob || blob.size !== f.bytes) throw new Error("A release file is missing from the store");
  });
  const written = await store.put(key, encodeJson(m), { contentType: JSON_TYPE, onlyIf: { absent: true } });
  if (!written && !(await store.head(key))) throw new Error("The release manifest is missing from the store");
}
const parsePointer = (body: Uint8Array): SiteHostPointer | null => {
  const raw = tryJson(new TextDecoder().decode(body));
  const p = raw.ok ? siteHostPointerSchema.safeParse(raw.value) : null;
  return p?.success ? p.data : null;
};
const supersedes = (cur: SiteHostPointer, next: SiteHostPointer) =>
  cur.assignment !== next.assignment ? cur.assignment > next.assignment
    : "retired" in cur || (!("retired" in next) && cur.version >= next.version);
async function advancePointer(store: SiteObjectStore, wanted: SiteHostPointer): Promise<"current" | "lost" | "busy"> {
  const key = siteObjectKeys.host(wanted.host);
  for (let i = 0; i < 5; i += 1) {
    const stored = await store.get(key);
    const cur = stored ? parsePointer(stored.body) : null;
    if (cur && supersedes(cur, wanted)) return cur.assignment > wanted.assignment ? "lost" : "current";
    if (await store.put(key, encodeJson(wanted), {
      contentType: JSON_TYPE, onlyIf: stored ? { etagMatches: stored.etag } : { absent: true },
    })) return "current";
  }
  return "busy";
}
export async function projectSiteEdge(store: SiteObjectStore, s: SiteEdgeState, opts: ProjectOptions = {}): Promise<SiteEdgeStatus> {
  if (!s.live) return "synced";
  const { live } = s;
  try {
    await ensureManifest(store, {
      format: SITE_OBJECT_FORMAT, tenantId: s.tenantId, siteId: s.siteId,
      releaseId: live.releaseId, entry: live.entry, digest: live.digest, files: [...live.files],
    }, opts.verifiedBlobs ?? new Set());
    let synced = true;
    await forEachLimited(s.hosts, STORE_CONCURRENCY, async ({ host, assignment }) => {
      if (await advancePointer(store, {
        format: SITE_OBJECT_FORMAT, host, assignment, tenantId: s.tenantId, siteId: s.siteId,
        releaseId: live.releaseId, version: live.version,
      }) !== "current") synced = false;
    });
    return synced ? "synced" : "pending";
  } catch { return "pending"; }
}
export async function syncSiteEdge(
  db: ScopedDatabase, store: SiteObjectStore, tenantId: string, siteId: string,
  authorize?: (tx: Transaction) => Promise<void>, options: ProjectOptions = {},
): Promise<SiteEdgeStatus> {
  const state = await db.tenant(tenantId, async (tx) => { await authorize?.(tx); return loadSiteEdgeState(tx, tenantId, siteId); });
  return projectSiteEdge(store, state, options);
}
export const retractHostPointer = async (store: SiteObjectStore, detached: DetachedHost): Promise<boolean> =>
  (await advancePointer(store, {
    format: SITE_OBJECT_FORMAT, host: parseHost(detached.host), assignment: detached.assignment, retired: true,
  })) !== "busy";
