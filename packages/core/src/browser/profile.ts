// BT-6: tenant/target-scoped profile path (UUID-validated) and artifact storage key.
import { isAbsolute, join } from "node:path";
import { uuidSchema, ValidationFailed } from "@zs/contracts";

export function profilePath(browserRoot: string, tenantId: string, targetId: string): string {
  if (!isAbsolute(browserRoot)) throw new ValidationFailed("BROWSER_ROOT must be an absolute path");
  const tenant = uuidSchema.safeParse(tenantId);
  const target = uuidSchema.safeParse(targetId);
  if (!tenant.success || !target.success) throw new ValidationFailed("A profile path needs a tenant UUID and a target UUID");
  return join(browserRoot, tenant.data.toLowerCase(), target.data.toLowerCase(), "profile");
}

export const artifactKey = (tenantId: string, runId: string, artifactId: string, ext: "pdf" | "png") =>
  `tenants/${tenantId}/browser-runs/${runId}/${artifactId}.${ext}`;
