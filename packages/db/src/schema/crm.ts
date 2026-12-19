import { sql } from "drizzle-orm";
import { bigint, check, index, integer, pgEnum, pgTable, primaryKey, text, unique, uniqueIndex, uuid, type AnyPgColumn } from "drizzle-orm/pg-core";
import { tenants } from "./index.js";
import { fk, tenantPolicy, ts } from "./tenant-policy.js";

const textLen = (name: string, col: AnyPgColumn) => check(name, sql`char_length(${col}) BETWEEN 1 AND 200`);
export const dealLeadSources = ["website", "referral", "phone", "email", "walk_in", "social", "ads", "other"] as const;
const sqlIn = (col: AnyPgColumn, values: readonly string[]) =>
  sql`${col} IN (${sql.join(values.map((v) => sql`${sql.raw(`'${v}'`)}`), sql`, `)})`;
const dealCurrencies = (
  "AED AFN ALL AMD ANG AOA ARS AUD AWG AZN BAM BBD BDT BGN BHD BIF BMD BND BOB BRL BSD BTN BWP BYN BZD CAD CDF CHF CLP CNY COP CRC CUC CUP CVE CZK DJF DKK DOP DZD "
  + "EGP ERN ETB EUR FJD FKP GBP GEL GHS GIP GMD GNF GTQ GYD HKD HNL HRK HTG HUF IDR ILS INR IQD IRR ISK JMD JOD JPY KES KGS KHR KMF KPW KRW KWD KYD KZT LAK LBP LKR "
  + "LRD LSL LYD MAD MDL MGA MKD MMK MNT MOP MRU MUR MVR MWK MXN MYR MZN NAD NGN NIO NOK NPR NZD OMR PAB PEN PGK PHP PKR PLN PYG QAR RON RSD RUB RWF SAR SBD SCR SDG SEK "
  + "SGD SHP SLE SLL SOS SRD SSP STN SVC SYP SZL THB TJS TMT TND TOP TRY TTD TWD TZS UAH UGX USD UYU UZS VED VES VND VUV WST XAF XCD XCG XDR XOF XPF XSU YER ZAR ZMW ZWG ZWL"
).split(" ");

export const crmConsentChannel = pgEnum("crm_consent_channel", ["email", "sms"]);
export const crmConsentStatus = pgEnum("crm_consent_status", ["granted", "denied"]);

export const crmContacts = pgTable("crm_contacts", {
  tenantId: uuid("tenant_id").notNull(), id: uuid("id").notNull(), displayName: text("display_name"),
  normalizedEmail: text("normalized_email").default(sql`('unset-' || gen_random_uuid()::text || '@placeholder.invalid')`),
  e164Phone: text("e164_phone"), createdAt: ts("created_at").notNull(), updatedAt: ts("updated_at").notNull(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  fk("crm_contacts_tenant_id_fkey", [t.tenantId], [tenants.tenantId]),
  textLen("crm_contacts_display_name_length", t.displayName),
  check("crm_contacts_email_canonical", sql`char_length(${t.normalizedEmail}) <= 254 AND ${t.normalizedEmail} = lower(${t.normalizedEmail})
    AND ${t.normalizedEmail} ~ '^(?!\\.)(?!.*\\.\\.)[a-z0-9_''+.-]*[a-z0-9_+-]@([a-z0-9][a-z0-9-]*\\.)+[a-z]{2,}$'`),
  check("crm_contacts_phone_e164", sql`${t.e164Phone} ~ '^\\+[1-9][0-9]{1,14}$'`),
  check("crm_contacts_identity_required", sql`${t.normalizedEmail} IS NOT NULL OR ${t.e164Phone} IS NOT NULL`),
  uniqueIndex("crm_contacts_tenant_email").on(t.tenantId, t.normalizedEmail).where(sql`${t.normalizedEmail} IS NOT NULL`),
  uniqueIndex("crm_contacts_tenant_phone").on(t.tenantId, t.e164Phone).where(sql`${t.e164Phone} IS NOT NULL`),
  index("crm_contacts_tenant_recent").on(t.tenantId, t.createdAt.desc().nullsFirst(), t.id),
  index("crm_contacts_tenant_name").on(t.tenantId, sql`lower(COALESCE(${t.displayName}, ${t.normalizedEmail}, ${t.e164Phone}))`, t.id),
  tenantPolicy(t.tenantId),
]).enableRLS();

export const crmContactConsent = pgTable("crm_contact_consent", {
  tenantId: uuid("tenant_id").notNull(), contactId: uuid("contact_id").notNull(),
  channel: crmConsentChannel("channel").notNull(), status: crmConsentStatus("status").notNull(),
  source: text("source").notNull(), recordedAt: ts("recorded_at").notNull(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.contactId, t.channel] }),
  fk("crm_contact_consent_tenant_id_fkey", [t.tenantId], [tenants.tenantId]),
  fk("crm_contact_consent_tenant_id_contact_id_fkey", [t.tenantId, t.contactId], [crmContacts.tenantId, crmContacts.id]),
  textLen("crm_contact_consent_source_length", t.source),
  tenantPolicy(t.tenantId),
]).enableRLS();

export const crmPipelines = pgTable("crm_pipelines", {
  tenantId: uuid("tenant_id").notNull(), id: uuid("id").notNull(), name: text("name").notNull(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  fk("crm_pipelines_tenant_id_fkey", [t.tenantId], [tenants.tenantId]),
  textLen("crm_pipelines_name_length", t.name),
  tenantPolicy(t.tenantId),
]).enableRLS();

export const crmStages = pgTable("crm_stages", {
  tenantId: uuid("tenant_id").notNull(), id: uuid("id").notNull(), pipelineId: uuid("pipeline_id").notNull(),
  name: text("name").notNull(), position: integer("position").notNull(),
  outcome: text("outcome").$type<"open" | "won" | "lost">().notNull().default("open"), archivedAt: ts("archived_at"),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  unique("crm_stages_pipeline_member").on(t.tenantId, t.pipelineId, t.id),
  unique("crm_stages_pipeline_position").on(t.tenantId, t.pipelineId, t.position),
  fk("crm_stages_tenant_id_fkey", [t.tenantId], [tenants.tenantId]),
  fk("crm_stages_tenant_id_pipeline_id_fkey", [t.tenantId, t.pipelineId], [crmPipelines.tenantId, crmPipelines.id]),
  textLen("crm_stages_name_length", t.name),
  check("crm_stages_position_nonnegative", sql`${t.position} >= 0`),
  check("crm_stages_outcome", sql`${t.outcome} IN ('open', 'won', 'lost')`),
  tenantPolicy(t.tenantId),
]).enableRLS();

export const crmDeals = pgTable("crm_deals", {
  tenantId: uuid("tenant_id").notNull(), id: uuid("id").notNull(), contactId: uuid("contact_id").notNull(),
  pipelineId: uuid("pipeline_id").notNull(), stageId: uuid("stage_id").notNull(), title: text("title").notNull(),
  revision: bigint("revision", { mode: "number" }).notNull(), createdAt: ts("created_at").notNull(), updatedAt: ts("updated_at").notNull(),
  // Added in H-1; kept last to match DB column order.
  valueMinor: bigint("value_minor", { mode: "number" }), currency: text("currency"),
  leadSource: text("lead_source").$type<(typeof dealLeadSources)[number]>(), wonAt: ts("won_at"),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  fk("crm_deals_tenant_id_fkey", [t.tenantId], [tenants.tenantId]),
  fk("crm_deals_tenant_id_contact_id_fkey", [t.tenantId, t.contactId], [crmContacts.tenantId, crmContacts.id]),
  fk("crm_deals_tenant_id_pipeline_id_fkey", [t.tenantId, t.pipelineId], [crmPipelines.tenantId, crmPipelines.id]),
  fk("crm_deals_tenant_id_pipeline_id_stage_id_fkey", [t.tenantId, t.pipelineId, t.stageId], [crmStages.tenantId, crmStages.pipelineId, crmStages.id]),
  textLen("crm_deals_title_length", t.title),
  check("crm_deals_value_range", sql`${t.valueMinor} BETWEEN 0 AND 9007199254740991`),
  check("crm_deals_value_currency", sql`(${t.valueMinor} IS NULL) = (${t.currency} IS NULL)`),
  check("crm_deals_currency_code", sqlIn(t.currency, dealCurrencies)),
  check("crm_deals_lead_source", sqlIn(t.leadSource, dealLeadSources)),
  check("crm_deals_revision_range", sql`${t.revision} BETWEEN 1 AND 9007199254740991`),
  index("crm_deals_tenant_contact").on(t.tenantId, t.contactId),
  index("crm_deals_tenant_stage").on(t.tenantId, t.pipelineId, t.stageId),
  index("crm_deals_tenant_recent").on(t.tenantId, t.updatedAt.desc().nullsFirst(), t.id),
  index("crm_deals_tenant_pipeline_recent").on(t.tenantId, t.pipelineId, t.updatedAt.desc().nullsFirst(), t.id),
  index("crm_deals_tenant_won").on(t.tenantId, t.wonAt).where(sql`${t.wonAt} IS NOT NULL`),
  tenantPolicy(t.tenantId),
]).enableRLS();
