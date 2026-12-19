// M4b site action handlers: database only; blobs precede dispatch and edge sync follows commit.
import {
  activateSiteReleaseCommandSchema, Conflict, createSiteCommandSchema, NotFound,
  publishSiteReleaseCommandSchema, siteReleaseDigest, TenantDenied, ValidationFailed, type Target,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import type { ActionHandler } from "../actions/dispatch.js";
import { parseOrFail } from "../crm/rows.js";
import { assertImagesApproved } from "../images/gate.js";
import { findRelease, getSite } from "./reads.js";

const requireSiteType = (target: Target) => {
  if (target.type !== "site") throw new ValidationFailed("Site actions require a site target");
  return { tenantId: target.tenantId, type: "site" as const, id: target.id };
};
const resolveSite = async (tx: Transaction, target: Target): Promise<Target | null> => {
  const t = requireSiteType(target);
  return (await tx.query("SELECT 1 FROM sites WHERE tenant_id=$1 AND id=$2", [t.tenantId, t.id])).rowCount === 1 ? t : null;
};
async function lockSite(tx: Transaction, tenantId: string, siteId: string) {
  if ((await tx.query("SELECT 1 FROM sites WHERE tenant_id=$1 AND id=$2 FOR UPDATE", [tenantId, siteId])).rowCount !== 1)
    throw new TenantDenied();
  return (await tx.query<{ release_id: string; version: string }>(
    "SELECT release_id, version FROM site_pointers WHERE tenant_id=$1 AND site_id=$2", [tenantId, siteId])).rows[0] ?? null;
}
async function activateAndResult(tx: Transaction, tenantId: string, siteId: string, releaseId: string,
  version: number, actorId: string, now: Date, write: boolean) {
  if (write) {
    await tx.query(
      `INSERT INTO site_pointers (tenant_id, site_id, release_id, version, updated_at) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (tenant_id, site_id) DO UPDATE SET
         release_id=EXCLUDED.release_id, version=EXCLUDED.version, updated_at=EXCLUDED.updated_at`,
      [tenantId, siteId, releaseId, version, now]);
    await tx.query(
      "INSERT INTO site_activations (tenant_id, site_id, version, release_id, actor_id, activated_at) VALUES ($1,$2,$3,$4,$5,$6)",
      [tenantId, siteId, version, releaseId, actorId, now]);
    await tx.query("UPDATE sites SET updated_at=$3 WHERE tenant_id=$1 AND id=$2", [tenantId, siteId, now]);
  }
  const [site, release] = await Promise.all([getSite(tx, tenantId, siteId), findRelease(tx, tenantId, siteId, releaseId)]);
  if (!release) throw new TenantDenied();
  return {
    result: { site: { ...site }, release: { ...release } },
    event: { type: "site.edge.changed", payload: { siteId, releaseId, version } },
  };
}

export const createSiteHandler: ActionHandler = {
  resolveTarget: async (_tx, target) => requireSiteType(target),
  async handle({ tx, command, binding, now }) {
    const { payload } = parseOrFail(createSiteCommandSchema, command);
    const ins = await tx.query(
      "INSERT INTO sites (tenant_id, id, name, created_at, updated_at) VALUES ($1,$2,$3,$4,$4) ON CONFLICT (tenant_id, id) DO NOTHING",
      [binding.tenantId, payload.siteId, payload.name, now]);
    if (ins.rowCount !== 1) throw new Conflict("Site ID is already in use", { reason: "id_in_use" });
    return { result: { ...(await getSite(tx, binding.tenantId, payload.siteId)) } };
  },
};
const checkStale = (actual: string | null, expected: string | null | undefined, message: string) => {
  if (expected !== undefined && actual !== expected) throw new Conflict(message, { reason: "stale_release" });
};
export const publishSiteReleaseHandler: ActionHandler = {
  resolveTarget: resolveSite,
  async handle({ tx, command, binding, now }) {
    const { payload: p } = parseOrFail(publishSiteReleaseCommandSchema, command);
    const { tenantId, actorId } = binding;
    if (await siteReleaseDigest(p.files) !== p.digest) throw new ValidationFailed("Release digest does not match its files");
    await assertImagesApproved(tx, tenantId, p.files);
    const ptr = await lockSite(tx, tenantId, p.siteId);
    checkStale(ptr?.release_id ?? null, p.expectedCurrentReleaseId, "Another release went live since this edit started");
    const ins = await tx.query(
      `INSERT INTO site_releases (tenant_id, id, site_id, number, spec, entry, digest, file_count, total_bytes, created_by, created_at)
       SELECT $1,$2,$3, coalesce((SELECT max(number) FROM site_releases WHERE tenant_id=$1 AND site_id=$3), 0) + 1,
         $4,$5,$6,$7,$8,$9,$10 ON CONFLICT (tenant_id, id) DO NOTHING`,
      [tenantId, p.releaseId, p.siteId, JSON.stringify(p.spec), p.entry, p.digest,
        p.files.length, p.files.reduce((sum, f) => sum + f.bytes, 0), actorId, now]);
    if (ins.rowCount !== 1) throw new Conflict("Release ID is already in use", { reason: "id_in_use" });
    await tx.query(
      `INSERT INTO site_release_files (tenant_id, release_id, path, media_type, sha256, bytes)
       SELECT $1, $2, f.path, f.media_type, f.sha256, f.bytes
         FROM unnest($3::text[], $4::text[], $5::text[], $6::int4[]) AS f(path, media_type, sha256, bytes)`,
      [tenantId, p.releaseId, p.files.map((f) => f.path), p.files.map((f) => f.mediaType),
        p.files.map((f) => f.sha256), p.files.map((f) => f.bytes)]);
    return activateAndResult(tx, tenantId, p.siteId, p.releaseId, Number(ptr?.version ?? 0) + 1, actorId, now, true);
  },
};
export const activateSiteReleaseHandler: ActionHandler = {
  resolveTarget: resolveSite,
  async handle({ tx, command, binding, now }) {
    const { payload: p } = parseOrFail(activateSiteReleaseCommandSchema, command);
    const { tenantId, actorId } = binding;
    const ptr = await lockSite(tx, tenantId, p.siteId);
    checkStale(ptr?.release_id ?? null, p.expectedCurrentReleaseId, "Another release went live since this view was loaded");
    if (!await findRelease(tx, tenantId, p.siteId, p.releaseId)) throw new NotFound("Release not found");
    const same = ptr?.release_id === p.releaseId;
    return activateAndResult(tx, tenantId, p.siteId, p.releaseId, Number(ptr?.version ?? 0) + (same ? 0 : 1), actorId, now, !same);
  },
};
export const siteHandlers: Readonly<Record<string, ActionHandler>> = Object.freeze({
  "site.create": createSiteHandler,
  "site.release.publish": publishSiteReleaseHandler,
  "site.release.activate": activateSiteReleaseHandler,
});
