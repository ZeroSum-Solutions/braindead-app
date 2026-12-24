import { randomInt, randomUUID } from "node:crypto";
import type { Transaction } from "../src/scoped.js";

interface TenantTable { name: string; rls: boolean; forced: boolean; policy: boolean; public_grants: boolean }
const q = (n: string) => `"${n.replaceAll('"', '""')}"`;
export const RUNTIME_INSERTED = new Set(["inbound_emails", "agent_tasks", "agent_stops", "agent_send_holds", "alert_devices", "approval_alerts",
  "home_briefings"]);
export interface DeferredRow { readonly sql: string; readonly params: unknown[] }

export async function catalogTenantTables(tx: Transaction): Promise<TenantTable[]> {
  return (await tx.query<TenantTable>(`SELECT c.relname AS name, c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
    EXISTS(SELECT 1 FROM pg_policy p WHERE p.polrelid=c.oid AND p.polqual IS NOT NULL AND p.polwithcheck IS NOT NULL) AS policy,
    (EXISTS(SELECT 1 FROM aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) acl WHERE acl.grantee=0)
     OR EXISTS(SELECT 1 FROM pg_attribute col, LATERAL aclexplode(col.attacl) acl WHERE col.attrelid=c.oid AND acl.grantee=0))
      AS public_grants
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind IN ('r','p')
      AND EXISTS(SELECT 1 FROM pg_attribute a WHERE a.attrelid=c.oid AND a.attname='tenant_id' AND NOT a.attisdropped)
    ORDER BY c.relname`)).rows;
}

const FIXED: Record<string, Record<string, () => unknown>> = {
  wallet_reservations: { job_kind: () => "enrichment" }, enrichment_results: { field: () => "name" },
  media_assets: { content_type: () => "image/png", origin: () => "upload" }, tenant_setups: { template_id: () => "agency" },
  image_variants: { preset: () => "background_remove", currency: () => "usd" },
  plan_invoices: { id: () => `in_fixture_${randomInt(0, 1e9)}` }, plan_subscriptions: { id: () => `sub_fixture_${randomInt(0, 1e9)}` },
};
const OVER: Record<string, () => Record<string, unknown>> = {
  connections: () => ({ account_label: "fixture", external_account_id: "1", account_domain: "fixture.myshopify.com",
    composio_account_id: `ca_${randomUUID()}` }),
  shopify_claims: () => ({ code_hash: randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", "") }),
  connection_attempts: () => ({ browser_hash: "a".repeat(43), account_domain: "fixture.myshopify.com",
    composio_account_id: `ca_${randomUUID()}` }),
  outreach_mailboxes: () => ({ email: `fixture-${randomUUID()}@example.com`, status: "disconnected" }),
  outreach_campaigns: () => ({ window_start_min: 480, window_end_min: 630, content_digest: "a".repeat(64) }),
  outreach_campaign_steps: () => ({ step_number: 1, subject: "fixture", delay_business_days: 0 }),
  outreach_prospects: () => ({ email: `fixture-${randomUUID()}@example.com` }),
  outreach_sends: () => ({ status: "not_sent", recipient_address: "fixture@example.com" }),
  agent_tasks: () => ({ seat: "assistant", task_type: "inquiry_followup_run" }),
  agent_stops: () => ({ stopped: true }), agent_send_holds: () => ({ decision: null }),
  alert_devices: () => ({ endpoint: "https://fcm.googleapis.com/fixture", p256dh: "B".repeat(87), auth: "a".repeat(22) }),
  home_briefings: () => ({ covers_from: "2026-10-17T11:00:00Z" }),
  outreach_inbound_events: () => ({ kind: "reply" }),
  inbound_emails: () => ({ provider: "resend", address_id: "fk", from_address: "fixture@example.com" }),
  document_intake_jobs: () => ({ file_sha256: "a".repeat(64), page_count: 1, status: "review",
    parser_version: "fixture-1", diff_digest: "b".repeat(64) }),
};

export async function seedTenantTables(tx: Transaction, tenantId: string, tables: TenantTable[]): Promise<DeferredRow[]> {
  const deferred: DeferredRow[] = [], later = new Map<string, Record<string, unknown>>(), pending = new Map(tables.map((t) => [t.name, t]));
  if (pending.has("message_templates") && pending.has("message_template_revisions")) {
    const tid = randomUUID();
    await tx.query("INSERT INTO public.message_templates (tenant_id,id,agent_kind,current_revision,created_at)"
      + " VALUES ($1,$2,'appointment_reminder',1,now())", [tenantId, tid]);
    await tx.query("INSERT INTO public.message_template_revisions (tenant_id,id,template_id,revision,channel,purpose,subject,body,"
      + "variables,timing_hours,content_digest,created_by,created_at) VALUES ($1,$2,$3,1,'email','transactional','Hello',"
      + "'Hello {customer_first_name}','{customer_first_name}',24,repeat('a',64),$4,now())", [tenantId, randomUUID(), tid, randomUUID()]);
    pending.delete("message_templates"); pending.delete("message_template_revisions");
  }
  while (pending.size) {
    let progress = false;
    for (const name of pending.keys()) {
      const table = `public.${q(name)}`;
      if ((await tx.query(`select 1 from ${table} where tenant_id=$1 limit 1`, [tenantId])).rowCount) {
        pending.delete(name); progress = true; continue;
      }
      if (name === "automation_token_sites") {
        if (pending.has("sites") || pending.has("automation_tokens")) continue;
        const sid = (await tx.query<{ id: string }>("select id from public.sites where tenant_id=$1 limit 1", [tenantId])).rows[0]?.id;
        if (!sid) continue;
        const tid = randomUUID();
        await tx.query("insert into public.automation_tokens (tenant_id,id,name,scopes,created_by,created_at,expires_at)"
          + " values ($1,$2,'fixture','{sites:publish}',$3,'2026-10-17T12:00:00Z','2026-11-17T12:00:00Z')",
        [tenantId, tid, randomUUID()]);
        await tx.query("insert into public.automation_token_sites (tenant_id,token_id,site_id) values ($1,$2,$3)", [tenantId, tid, sid]);
        pending.delete(name); progress = true; continue;
      }
      const fields = (await tx.query<{ name: string; type: string; required: boolean; automatic: boolean; enum_value: string | null }>(
        "SELECT a.attname AS name,t.typname AS type,a.attnotnull AS required,"
        + " (a.atthasdef OR a.attidentity<>'' OR a.attgenerated<>'') AS automatic,"
        + " (SELECT enumlabel FROM pg_enum WHERE enumtypid=t.oid ORDER BY enumsortorder LIMIT 1) AS enum_value"
        + " FROM pg_attribute a JOIN pg_type t ON t.oid=a.atttypid"
        + " WHERE a.attrelid=$1::regclass AND a.attnum>0 AND NOT a.attisdropped ORDER BY a.attnum", [table])).rows;
      const row: Record<string, unknown> = { tenant_id: tenantId };
      for (const f of fields) {
        if (f.name === "tenant_id" || !f.required || f.automatic) continue;
        const ts = (z: string) => (/end|expires/.test(f.name) ? `2026-10-17T13:00:00${z}` : `2026-10-17T12:00:00${z}`);
        const defs: Record<string, unknown> = {
          uuid: randomUUID(), text: "fixture", varchar: "fixture", bpchar: "fixture", int2: 1, int4: 1, int8: 1, numeric: 1,
          float4: 1, float8: 1, bool: false, json: {}, jsonb: {}, date: "2026-10-17", time: "12:00:00", interval: "1 hour",
          timestamp: ts(""), timestamptz: ts("Z"), tstzrange: "[2026-10-17T12:00:00Z,2026-10-17T13:00:00Z)",
        };
        const fixed = FIXED[name]?.[f.name];
        if (fixed) row[f.name] = fixed();
        else if (f.name === "phone_number" && f.type === "text") row[f.name] = `+1555${String(randomInt(0, 1e7)).padStart(7, "0")}`;
        else if (f.type === "text" && f.name.endsWith("_e164")) row[f.name] = "+15555550100";
        else if (name.startsWith("voice") && f.name === "call_sid") row[f.name] = `CA${"0".repeat(32)}`;
        else if ((name === "media_assets" || name === "image_variants") && /sha256$/.test(f.name)) row[f.name] = "0".repeat(64);
        else if (f.enum_value !== null) row[f.name] = f.enum_value;
        else if (f.type in defs) row[f.name] = defs[f.type];
        else throw new Error(`Cannot construct ${name}.${f.name} (${f.type})`);
      }
      if (OVER[name]) Object.assign(row, OVER[name]());
      const keys = (await tx.query<{ columns: string[]; references: string[]; table: string }>(
        "SELECT array(SELECT a.attname::text FROM unnest(k.conkey) WITH ORDINALITY key(num,ord) JOIN pg_attribute a"
        + " ON a.attrelid=k.conrelid AND a.attnum=key.num ORDER BY key.ord) AS columns, array(SELECT a.attname::text"
        + " FROM unnest(k.confkey) WITH ORDINALITY key(num,ord) JOIN pg_attribute a ON a.attrelid=k.confrelid AND a.attnum=key.num"
        + " ORDER BY key.ord) AS references, k.confrelid::regclass::text AS table FROM pg_constraint k"
        + " WHERE k.conrelid=$1::regclass AND k.contype='f'", [table])).rows;
      let ready = true;
      for (const k of keys) {
        if (!k.columns.some((c) => c !== "tenant_id" && c in row)) continue;
        const ref = tables.find((c) => `public.${q(c.name)}` === k.table || c.name === k.table || q(c.name) === k.table);
        // A deferred row is not in its table yet; the rows are inserted in this order.
        const rec = (ref && later.get(ref.name)) ?? (await tx.query(`select ${k.references.map(q).join(",")} from ${ref ? `public.${q(ref.name)}` : k.table}`
          + ` ${ref ? "where tenant_id=$1" : ""} limit 1`, ref ? [tenantId] : [])).rows[0] as Record<string, unknown> | undefined;
        if (!rec) { ready = false; break; }
        k.columns.forEach((c, i) => { row[c] = rec[k.references[i]!]; });
      }
      if (!ready) continue;
      const cols = Object.keys(row).map(q);
      const ins = { sql: `insert into ${table}(${cols.join(",")}) select ${cols.join(",")}`
        + ` from jsonb_populate_record(NULL::${table},$1::jsonb)`, params: [JSON.stringify(row)] };
      if (RUNTIME_INSERTED.has(name)) { deferred.push(ins); later.set(name, row); } else await tx.query(ins.sql, ins.params);
      pending.delete(name); progress = true;
    }
    if (!progress) throw new Error(`Cannot resolve fixture dependencies: ${[...pending.keys()].join(", ")}`);
  }
  return deferred;
}
