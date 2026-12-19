import { expect } from "vitest";

type S = { safeParse(v: unknown): { success: boolean; error?: { issues: { path: PropertyKey[] }[] } } };
export const [ID, ID2, ID3, ID4] = [0, 1, 2, 3].map((n) => `6f1c2a9e-3b4d-4e8f-9a1b-2c3d4e5f6a7${n}`) as [string, string, string, string];
export const ok = (s: S, v: unknown, m?: string) => expect(s.safeParse(v).success, m).toBe(true);
export const bad = (s: S, v: unknown, m?: string) => expect(s.safeParse(v).success, m).toBe(false);
export const okAll = (s: S, vs: readonly unknown[]) => vs.forEach((v) => ok(s, v, String(v)));
export const badAll = (s: S, vs: readonly unknown[]) => vs.forEach((v) => bad(s, v, JSON.stringify(v)));
export const chk = (s: S, good: readonly unknown[], fail: readonly unknown[]) => (okAll(s, good), badAll(s, fail));
export const paths = (s: S, v: unknown) => (s.safeParse(v).error?.issues ?? []).map((i) => i.path.join("."));
export const cmd = (actionType: string, type: string, payload: unknown, id = ID, tenantId = ID) => ({
  idempotencyKey: "k1", actionType, target: { tenantId, type, id }, payload, approvalReference: { tenantId, id: tenantId },
});
