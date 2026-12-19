// Service-role host attach/detach serialized with advisory lock and `site_host_assignment_seq`.
import { Conflict, NotFound, siteHostSchema } from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { validationError } from "../edge/errors.js";

export interface SiteHostInput { readonly tenantId: string; readonly siteId: string; readonly host: string }
export interface DetachedHost { readonly host: string; readonly assignment: number }

export function parseHost(value: string): string {
  const parsed = siteHostSchema.safeParse(value);
  if (!parsed.success) throw validationError("Invalid host", parsed.error.issues);
  return parsed.data;
}
async function withLockedHost<T>(tx: Transaction, input: SiteHostInput, fn: (host: string) => Promise<T>): Promise<T> {
  const host = parseHost(input.host);
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('site-host:' || $1, 0))", [host]);
  return fn(host);
}

export const attachSiteHost = (tx: Transaction, input: SiteHostInput, now: Date) => withLockedHost(tx, input, async (host) => {
  if ((await tx.query("SELECT 1 FROM sites WHERE tenant_id=$1 AND id=$2", [input.tenantId, input.siteId])).rowCount !== 1)
    throw new NotFound("Site not found");
  const holder = (await tx.query<{ tenant_id: string; site_id: string }>(
    "SELECT tenant_id, site_id FROM site_hosts WHERE host=$1 FOR UPDATE", [host])).rows[0];
  if (holder) {
    if (holder.tenant_id === input.tenantId && holder.site_id === input.siteId) return host;
    throw new Conflict("Host is attached to another site", { reason: "host_in_use" });
  }
  await tx.query("INSERT INTO site_hosts (tenant_id, host, site_id, created_at) VALUES ($1,$2,$3,$4)",
    [input.tenantId, host, input.siteId, now]).catch((err: unknown) => {
    if (typeof err === "object" && err !== null && "code" in err && err.code === "23505")
      throw new Conflict("Host is attached to another site", { reason: "host_in_use" });
    throw err;
  });
  return host;
});

export const detachSiteHost = (tx: Transaction, input: SiteHostInput): Promise<DetachedHost | null> =>
  withLockedHost(tx, input, async (host) => {
    const held = await tx.query("SELECT 1 FROM site_hosts WHERE tenant_id=$1 AND site_id=$2 AND host=$3 FOR UPDATE",
      [input.tenantId, input.siteId, host]);
    if (held.rowCount !== 1) return null;
    const { rows } = await tx.query<{ assignment: string }>("SELECT nextval('public.site_host_assignment_seq') AS assignment");
    await tx.query("DELETE FROM site_hosts WHERE tenant_id=$1 AND site_id=$2 AND host=$3", [input.tenantId, input.siteId, host]);
    return { host, assignment: Number(rows[0]!.assignment) };
  });
