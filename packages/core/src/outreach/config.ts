// OS-1: injected tenant allowlist for outreach; travels as dispatch config, never in payloads.
import { uuidSchema } from "@zs/contracts";
import { z } from "zod";

export const outreachAccessSchema = z.strictObject({ tenants: z.array(uuidSchema).max(100) });
export type OutreachAccessInput = { readonly tenants: readonly string[] };

export function outreachAllowed(access: OutreachAccessInput | undefined, tenantId: string): boolean {
  const parsed = access !== undefined ? outreachAccessSchema.safeParse(access) : null;
  return Boolean(parsed?.success && parsed.data.tenants.some((id) => id.toLowerCase() === tenantId.toLowerCase()));
}

export function parseOutreachTenants(value: string | undefined): string[] {
  if (!value?.trim()) return [];
  return value.split(",").map((entry) => {
    const id = uuidSchema.safeParse(entry.trim());
    if (!id.success) throw new Error("OUTREACH_TENANTS must hold comma-separated tenant UUIDs");
    return id.data.toLowerCase();
  });
}
