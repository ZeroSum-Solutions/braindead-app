// M4b tenant-scoped site reads (RLS enforced).
import {
  NotFound, siteFileSchema, siteRecordSchema, siteReleaseDetailSchema, siteReleaseRecordSchema,
  type SiteFile, type SiteRecord, type SiteReleaseDetail, type SiteReleaseRecord,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { qAll, qFirst } from "../common.js";

export const [SITE_RELEASE_LIST_LIMIT, SITE_LIST_LIMIT] = [100, 100] as const;
const SITE_COLS = `s.id, s.name, p.release_id AS current_release_id, coalesce(p.version, 0)::int8 AS pointer_version,
  array(SELECT h.host FROM site_hosts h WHERE h.tenant_id=s.tenant_id AND h.site_id=s.id ORDER BY h.host) AS hosts,
  s.created_at, s.updated_at`;
const SITE_FROM = "sites s LEFT JOIN site_pointers p ON p.tenant_id=s.tenant_id AND p.site_id=s.id";
const REL_COLS = "id, site_id, number, entry, digest, file_count, total_bytes, created_by, created_at";
interface SiteRow {
  id: string; name: string; current_release_id: string | null; pointer_version: string;
  hosts: string[]; created_at: Date; updated_at: Date;
}
interface RelRow {
  id: string; site_id: string; number: number; entry: string; digest: string;
  file_count: number; total_bytes: string; created_by: string; created_at: Date;
}
const toSite = (r: SiteRow): SiteRecord => siteRecordSchema.parse({
  id: r.id, name: r.name, currentReleaseId: r.current_release_id, pointerVersion: Number(r.pointer_version),
  hosts: r.hosts, createdAt: r.created_at.toISOString(), updatedAt: r.updated_at.toISOString(),
});
const toRelease = (r: RelRow): SiteReleaseRecord => siteReleaseRecordSchema.parse({
  id: r.id, siteId: r.site_id, number: r.number, entry: r.entry, digest: r.digest, fileCount: r.file_count,
  totalBytes: Number(r.total_bytes), createdBy: r.created_by, createdAt: r.created_at.toISOString(),
});
export const findSite = async (tx: Transaction, t: string, s: string) => {
  const row = await qFirst<SiteRow>(tx, `SELECT ${SITE_COLS} FROM ${SITE_FROM} WHERE s.tenant_id=$1 AND s.id=$2`, [t, s]);
  return row ? toSite(row) : null;
};
export const getSite = async (tx: Transaction, t: string, s: string) => {
  const site = await findSite(tx, t, s);
  if (!site) throw new NotFound();
  return site;
};
export const listSites = async (tx: Transaction, t: string): Promise<SiteRecord[]> => (await qAll<SiteRow>(tx,
  `SELECT ${SITE_COLS} FROM ${SITE_FROM} WHERE s.tenant_id=$1 ORDER BY s.created_at, s.id LIMIT ${SITE_LIST_LIMIT}`, [t])).map(toSite);
export const findRelease = async (tx: Transaction, t: string, s: string, r: string) => {
  const row = await qFirst<RelRow>(tx, `SELECT ${REL_COLS} FROM site_releases WHERE tenant_id=$1 AND site_id=$2 AND id=$3`, [t, s, r]);
  return row ? toRelease(row) : null;
};
export const listReleases = async (tx: Transaction, t: string, s: string): Promise<SiteReleaseRecord[]> => {
  await getSite(tx, t, s);
  return (await qAll<RelRow>(tx,
    `SELECT ${REL_COLS} FROM site_releases WHERE tenant_id=$1 AND site_id=$2 ORDER BY number DESC LIMIT ${SITE_RELEASE_LIST_LIMIT}`,
    [t, s])).map(toRelease);
};
export const loadReleaseFiles = async (tx: Transaction, t: string, r: string): Promise<SiteFile[]> =>
  (await qAll<{ path: string; media_type: string; sha256: string; bytes: number }>(tx,
    `SELECT path, media_type, sha256, bytes FROM site_release_files WHERE tenant_id=$1 AND release_id=$2 ORDER BY path COLLATE "C"`,
    [t, r])).map((x) => siteFileSchema.parse({ path: x.path, mediaType: x.media_type, sha256: x.sha256, bytes: x.bytes }));
export async function getRelease(tx: Transaction, t: string, s: string, r: string): Promise<SiteReleaseDetail> {
  const release = await findRelease(tx, t, s, r);
  if (!release) throw new NotFound();
  const { spec } = (await qFirst<{ spec: Record<string, unknown> }>(tx,
    "SELECT spec FROM site_releases WHERE tenant_id=$1 AND id=$2", [t, r]))!;
  return siteReleaseDetailSchema.parse({ ...release, spec, files: await loadReleaseFiles(tx, t, r) });
}
