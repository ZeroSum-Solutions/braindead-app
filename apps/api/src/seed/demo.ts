// Idempotent demo tenant seed (local and hosted). Never touches Supabase Auth.
import type { Pool } from "pg";
import { createSession, derivedId, type Principal } from "@zs/core";
import { asService, createScopedDatabase } from "@zs/db";
import { assertLocalPool } from "../config.js";
import { hostedPool, type HostedDatabaseTarget } from "../hosted.js";
import {
  DEMO_BOOKING_PAGE, DEMO_CONTACTS, DEMO_CURRENCY, DEMO_DEALS, DEMO_OWNER_EMAIL,
  DEMO_RESOURCES, DEMO_STAGES, DEMO_TENANT_NAME, DEMO_WON_STAGE, DEMO_ZONE,
} from "./demo-data.js";

export interface SeedDependencies {
  readonly service: Pool; readonly runtime: Pool;
  readonly clock: { now(): Date }; readonly generateId: () => string;
}
export interface SeedSummary {
  readonly principal: Principal; readonly owner: { readonly memberId: string; readonly email: string };
  readonly resources: readonly { id: string; name: string }[]; readonly pipelineId: string;
  readonly bookingPageId: string; readonly contacts: number; readonly deals: number; readonly bookings: number;
}
export interface HostedSeedDependencies {
  readonly service: HostedDatabaseTarget; readonly runtime: HostedDatabaseTarget;
  readonly clock: { now(): Date }; readonly generateId: () => string;
}
export interface HostedSeedSummary extends SeedSummary { readonly seedMemberRemoved: boolean }

const id = (...parts: string[]) => derivedId("zs-demo", ...parts);
const CONSENT_AT = "2026-01-15T15:00:00.000Z";

export async function seedDemo(deps: SeedDependencies): Promise<SeedSummary> {
  assertLocalPool(deps.service); assertLocalPool(deps.runtime);
  return seedTenant(deps);
}
export function hostedOwnerSteps(tenantId: string, projectRef: string): readonly string[] {
  const run = "mise exec -- pnpm --filter @zs/api", backup = `~/Backups/zs-business/${projectRef}-<date>.dump`;
  return [
    `${run} db:hosted-provision-owner --tenant ${tenantId} --email <addr> --dry-run`,
    `${run} db:hosted-backup --out ${backup}`,
    `${run} db:hosted-provision-owner --tenant ${tenantId} --email <addr> --apply --backup ${backup} --receipt <file.json>`,
  ];
}
export function assertNoHostedSeedArgs(argv: readonly string[]): void {
  if (argv.length > 0)
    throw new Error("seed:hosted takes no arguments. Give the tenant its owner with db:hosted-provision-owner, which the seed prints.");
}
export async function seedHostedDemo(
  deps: HostedSeedDependencies,
): Promise<HostedSeedSummary & { readonly nextSteps: readonly string[] }> {
  if (deps.service.projectRef !== deps.runtime.projectRef || deps.runtime.role !== "zs_runtime")
    throw new Error("Refusing to run: service and runtime targets must be one project, and runtime must be zs_runtime");
  const service = hostedPool(deps.service), runtime = hostedPool(deps.runtime);
  try {
    const summary = await seedHostedTenant({ service, runtime, clock: deps.clock, generateId: deps.generateId });
    return { ...summary, nextSteps: hostedOwnerSteps(summary.principal.tenantId, deps.runtime.projectRef) };
  } finally { await Promise.all([service.end(), runtime.end()]); }
}
export async function seedHostedTenant(deps: SeedDependencies): Promise<HostedSeedSummary> {
  const summary = await seedTenant(deps);
  // Drop synthetic member so hosted tenants stay empty until db:hosted-provision-owner runs.
  const removed = await asService(deps.service, async (tx) => (await tx.query(
    "DELETE FROM tenant_members WHERE tenant_id=$1 AND id=$2 AND user_id=$3",
    [summary.principal.tenantId, summary.owner.memberId, summary.principal.actorId],
  )).rowCount === 1);
  return { ...summary, seedMemberRemoved: removed };
}

async function seedTenant(deps: SeedDependencies): Promise<SeedSummary> {
  const principal: Principal = { tenantId: id("tenant"), actorId: id("owner") }, { tenantId } = principal;
  const pipelineId = id("pipeline"), bookingPageId = id("booking-page");
  const owner = { memberId: id("member", "owner"), email: DEMO_OWNER_EMAIL };
  const stageIds = new Map(DEMO_STAGES.map((s) => [s, id("stage", s)]));
  const resources = DEMO_RESOURCES.map((r) => ({ ...r, id: id("resource", r.key) }));
  const nowDate = deps.clock.now(), pg = DEMO_BOOKING_PAGE;

  await asService(deps.service, async (tx) => {
    const stmts: [string, unknown[]][] = [
      ["INSERT INTO tenants (tenant_id,name) VALUES ($1,$2) ON CONFLICT DO NOTHING", [tenantId, DEMO_TENANT_NAME]],
      ...resources.map((r): [string, unknown[]] => [
        "INSERT INTO booking_resources (tenant_id,id,name,time_zone,weekly,overrides,slot_length_minutes,slot_step_minutes,"
          + "buffer_before_minutes,buffer_after_minutes,minimum_notice_minutes,booking_horizon_minutes) "
          + "VALUES ($1,$2,$3,$4,$5::jsonb,'[]'::jsonb,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING",
        [tenantId, r.id, r.name, DEMO_ZONE, JSON.stringify(r.weekly), r.slotLengthMinutes, r.slotStepMinutes,
          r.bufferBeforeMinutes, r.bufferAfterMinutes, r.minimumNoticeMinutes, r.bookingHorizonMinutes],
      ]),
      ["INSERT INTO tenant_members (tenant_id,id,email,user_id,role,created_at,updated_at) "
        + "VALUES ($1,$2,$3,$4,'owner',$5,$5) ON CONFLICT DO NOTHING",
        [tenantId, owner.memberId, owner.email, principal.actorId, nowDate.toISOString()]],
      ["INSERT INTO crm_pipelines (tenant_id,id,name) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING",
        [tenantId, pipelineId, "Custom & bridal"]],
      ...DEMO_STAGES.map((s, pos): [string, unknown[]] => [
        "INSERT INTO crm_stages (tenant_id,id,pipeline_id,name,position,outcome) VALUES ($1,$2,$3,$4,$5,$6) "
          + "ON CONFLICT (tenant_id,id) DO UPDATE SET outcome = EXCLUDED.outcome WHERE crm_stages.outcome <> EXCLUDED.outcome",
        [tenantId, stageIds.get(s), pipelineId, s, pos, s === DEMO_WON_STAGE ? "won" : "open"],
      ]),
      ["INSERT INTO booking_pages (tenant_id,id,title,description,published,disclosure_version,disclosure_text,created_at) "
        + "VALUES ($1,$2,$3,$4,true,$5,$6,$7) ON CONFLICT DO NOTHING",
        [tenantId, bookingPageId, pg.title, pg.description, pg.disclosureVersion, pg.disclosureText, nowDate]],
      ...resources.map((r, pos): [string, unknown[]] => [
        "INSERT INTO booking_page_resources (tenant_id,page_id,resource_id,position) "
          + "VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING",
        [tenantId, bookingPageId, r.id, pos],
      ]),
    ];
    for (const [sql, params] of stmts) await tx.query(sql, params);
  });

  const session = createSession({ db: createScopedDatabase(deps.runtime), clock: deps.clock, generateId: deps.generateId }, principal);
  const contactIds: string[] = [];
  for (const [i, c] of DEMO_CONTACTS.entries()) {
    const consent = {
      email: c.email ? { status: "granted" as const, source: "Showroom sign-up card", recordedAt: CONSENT_AT } : null, sms: null,
    };
    const out = await session.upsertContact({ displayName: c.name, email: c.email, phone: c.phone, consent }, `seed:contact:${i}`);
    contactIds.push(out.result.contact.id);
  }
  for (const [i, d] of DEMO_DEALS.entries()) {
    const deal = { contactId: contactIds[d.contact], pipelineId, stageId: stageIds.get("Inquiry"), title: d.title };
    const created = await session.createDeal(deal, `seed:deal:${i}`);
    let rev = created.result.revision;
    if (d.stage !== "Inquiry") {
      const moved = await session.moveDealStage(
        created.result.id, { pipelineId, stageId: stageIds.get(d.stage), expectedRevision: rev }, `seed:deal-move:${i}`,
      );
      rev = moved.result.revision;
    }
    if (d.details)
      await session.setDealDetails(created.result.id, {
        expectedRevision: rev, value: { amountMinor: d.details.valueMinor, currency: DEMO_CURRENCY },
        leadSource: d.details.leadSource,
      }, `seed:deal-details:${i}`);
  }
  if ((await session.listBookings({ limit: "1" })).items.length === 0) {
    const from = nowDate.toISOString(), to = new Date(nowDate.getTime() + 14 * 86400000).toISOString();
    for (const r of resources) {
      const { slots } = await session.findSlots({ resourceId: r.id, from, to });
      for (const pick of [2, 9, 17]) if (slots[pick]) {
        const startsAt = slots[pick]!.startsAt;
        await session.createBooking({ resourceId: r.id, startsAt }, `seed:booking:${r.key}:${startsAt}`);
      }
    }
  }
  return {
    principal, owner, resources: resources.map((r) => ({ id: r.id, name: r.name })),
    pipelineId, bookingPageId, contacts: contactIds.length, deals: DEMO_DEALS.length,
    bookings: (await session.listBookings({ limit: "100" })).items.length,
  };
}
