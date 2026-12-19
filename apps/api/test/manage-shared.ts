import { randomUUID } from "node:crypto";
import { KEY_SECRET, PREVIOUS_KEY_SECRET, provisionPage, type ApiHarness, type TenantSetup } from "./helpers.js";

export const slotAt = (hour: number, day = 19) =>
  `2026-10-${String(day).padStart(2, "0")}T${String(hour).padStart(2, "0")}:00:00.000Z`;

export const makeAddressPicker = (prefix: string) => {
  let n = 0;
  return () => `${prefix}.${(++n % 250) + 1}`;
};

export const generousIntake = () => ({
  clientIp: { header: "x-real-ip" },
  keySecrets: { current: KEY_SECRET, previous: PREVIOUS_KEY_SECRET },
  limits: {
    addressWrites: { limit: 1000, windowMs: 600_000 },
    addressReads: { limit: 1000, windowMs: 600_000 },
    tenantWrites: { limit: 1000, windowMs: 3_600_000 },
  },
});

export async function freshPublishedPage(h: ApiHarness, tenant: TenantSetup, opts: { disclosureVersion?: string } = {}) {
  const resourceId = randomUUID();
  const weekly = JSON.stringify([1, 2, 3, 4, 5].map((weekday) => ({ weekday, windows: [{ startMinute: 540, endMinute: 1020 }] })));
  await h.fixture.service((tx) => tx.query(
    `INSERT INTO booking_resources (tenant_id,id,name,time_zone,weekly,overrides,slot_length_minutes,slot_step_minutes,
       buffer_before_minutes,buffer_after_minutes,minimum_notice_minutes,booking_horizon_minutes)
     VALUES ($1,$2,'Fitting room','UTC',$3::jsonb,'[]'::jsonb,60,60,0,0,0,20160)`, [tenant.tenantId, resourceId, weekly]));
  return { resourceId, ...(await provisionPage(h, tenant, { resourceIds: [resourceId], ...opts })) };
}

export const visitorBody = (resourceId: string, over: Record<string, unknown> = {}) => ({
  resourceId, startsAt: slotAt(9), name: "Mira Rowe",
  email: `mira.${randomUUID().slice(0, 8)}@haldenrowe.example`,
  phone: null, notes: null, consent: { email: false, sms: false },
  disclosureVersion: "v1", channel: "widget", website: "", ...over,
});
