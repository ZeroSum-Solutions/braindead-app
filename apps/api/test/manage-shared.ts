import { randomUUID } from "node:crypto";
import { addResource } from "./api-test-kit.js";
import { KEY_SECRET, PREVIOUS_KEY_SECRET, provisionPage, type ApiHarness, type TenantSetup } from "./helpers.js";
export const slotAt = (hour: number, day = 19) =>
  `2026-10-${String(day).padStart(2, "0")}T${String(hour).padStart(2, "0")}:00:00.000Z`;
export const makeAddressPicker = (prefix: string) => { let n = 0; return () => `${prefix}.${(++n % 250) + 1}`; };
export const generousIntake = () => ({
  clientIp: { header: "x-real-ip" }, keySecrets: { current: KEY_SECRET, previous: PREVIOUS_KEY_SECRET },
  limits: {
    addressWrites: { limit: 1000, windowMs: 600_000 }, addressReads: { limit: 1000, windowMs: 600_000 },
    tenantWrites: { limit: 1000, windowMs: 3_600_000 },
  },
});
export const svcRows = <T>(h: ApiHarness, sql: string, p: unknown[] = []) =>
  h.fixture.service(async (tx) => (await tx.query<T & Record<string, unknown>>(sql, p)).rows);
export const svcCount = async (h: ApiHarness, sql: string, p: unknown[] = []) =>
  Number((await svcRows<{ n: string }>(h, sql, p))[0]!.n);
export async function freshPublishedPage(h: ApiHarness, tenant: TenantSetup, opts: { disclosureVersion?: string } = {}) {
  const resourceId = await addResource(h, tenant.tenantId, { schedule: "weekdays", name: "Fitting room" });
  return { resourceId, ...(await provisionPage(h, tenant, { resourceIds: [resourceId], ...opts })) };
}
export const visitorBody = (resourceId: string, over: Record<string, unknown> = {}) => ({
  resourceId, startsAt: slotAt(9), name: "Mira Rowe", email: `mira.${randomUUID().slice(0, 8)}@haldenrowe.example`,
  phone: null, notes: null, consent: { email: false, sms: false }, disclosureVersion: "v1", channel: "widget", website: "", ...over,
});
