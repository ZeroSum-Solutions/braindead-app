import { z } from "zod";
import {
  emptyObjectSchema, idCmdSchema, idSchema, instantSchema, int, intRange, listResponseSchema,
  nonnegInt, obj, pageQuerySchema, pageSchema, posInt, postgresText, safeRevInt, str, unique,
} from "./primitives.js";
import { contactEmailInputSchema, contactPhoneSchema } from "./crm.js";
import { createBookingRequestSchema, createDealRequestSchema, moveDealStageRequestSchema } from "./http.js";

/** M5 Activepieces webhooks and proposals (activepieces.md W-1..W-16; hub-access.md H-1..H-14). */
export const AUTOMATION_EVENT_TYPES = Object.freeze(["lead.created", "booking.created", "deal.won", "message.received"] as const);
export const automationEventTypeSchema = z.enum(AUTOMATION_EVENT_TYPES);
export type AutomationEventType = z.infer<typeof automationEventTypeSchema>;
export const webhookUrlSchema = z.url({ protocol: /^https?$/ }).max(2048).refine((u) => !/[\s\u0000]/.test(u), "Invalid URL");
const eventListSchema = z.array(automationEventTypeSchema).min(1).max(AUTOMATION_EVENT_TYPES.length)
  .refine(unique, "Events must not repeat");

export const createWebhookEndpointRequestSchema = obj({
  url: webhookUrlSchema, events: eventListSchema, description: postgresText(1, 200).nullable().default(null),
});
export const updateWebhookEndpointRequestSchema = obj({
  url: webhookUrlSchema.optional(), events: eventListSchema.optional(), description: postgresText(1, 200).nullable().optional(),
  enabled: z.boolean().optional(), expectedRevision: safeRevInt(Number.MAX_SAFE_INTEGER - 1),
});
export const WEBHOOK_ROTATION_DEFAULT_MINUTES = 1440;
export const rotateWebhookSecretRequestSchema = obj({ graceMinutes: intRange(0, 10_080).default(WEBHOOK_ROTATION_DEFAULT_MINUTES) });

const epCmd = <A extends string, P extends z.ZodType & z.ZodObject<{ endpointId: z.ZodType }>>(a: A, p: P) =>
  idCmdSchema(a, "webhook_endpoint", p, "endpointId");
const tokenCmd = <A extends string, P extends z.ZodType & z.ZodObject<{ tokenId: z.ZodType }>>(a: A, p: P) =>
  idCmdSchema(a, "automation_token", p, "tokenId");
export const createWebhookEndpointCommandSchema = epCmd("webhook.endpoint.create", obj({
  endpointId: idSchema, url: webhookUrlSchema, events: eventListSchema, description: postgresText(1, 200).nullable(),
}));
export const updateWebhookEndpointCommandSchema = epCmd("webhook.endpoint.update",
  updateWebhookEndpointRequestSchema.extend({ endpointId: idSchema }));
export const rotateWebhookSecretCommandSchema = epCmd("webhook.endpoint.rotate",
  obj({ endpointId: idSchema, graceMinutes: intRange(0, 10_080) }));
export const replayWebhookDeliveryCommandSchema = idCmdSchema("webhook.delivery.replay", "webhook_delivery",
  obj({ deliveryId: idSchema }), "deliveryId");

export const webhookEndpointSchema = obj({
  id: idSchema, tenantId: idSchema, url: z.string(), events: z.array(automationEventTypeSchema),
  description: z.string().nullable(), enabled: z.boolean(), revision: posInt, secretVersion: posInt,
  previousSecretValidUntil: instantSchema.nullable(), createdAt: instantSchema, updatedAt: instantSchema,
});
export type WebhookEndpoint = z.infer<typeof webhookEndpointSchema>;
export const webhookEndpointWithSecretSchema = obj({
  endpoint: webhookEndpointSchema, signingSecret: z.string().regex(/^whsec_[A-Za-z0-9+/]{43}=$/),
});
export const webhookEndpointListSchema = listResponseSchema(webhookEndpointSchema);
export type WebhookEndpointList = z.infer<typeof webhookEndpointListSchema>;

export const webhookDeliveryStatusSchema = z.enum(["pending", "leased", "delivered", "dead"]);
export type WebhookDeliveryStatus = z.infer<typeof webhookDeliveryStatusSchema>;
export const webhookDeliveryFinalReasonSchema = z.enum([
  "max_attempts", "endpoint_gone", "endpoint_disabled", "url_refused", "worker_error", "approval_withdrawn",
]);
export const webhookDeliverySchema = obj({
  id: idSchema, endpointId: idSchema, eventId: z.string(), eventType: automationEventTypeSchema,
  status: webhookDeliveryStatusSchema, attempts: nonnegInt, nextAttemptAt: instantSchema,
  lastStatusCode: int.nullable(), lastError: z.string().nullable(), finalReason: webhookDeliveryFinalReasonSchema.nullable(),
  deliveredAt: instantSchema.nullable(), createdAt: instantSchema, updatedAt: instantSchema,
});
export type WebhookDelivery = z.infer<typeof webhookDeliverySchema>;
export const listWebhookDeliveriesQuerySchema = pageQuerySchema.omit({ cursor: true })
  .extend({ status: webhookDeliveryStatusSchema.optional() });
export const webhookDeliveryPageSchema = pageSchema(webhookDeliverySchema);
export type WebhookDeliveryPage = z.infer<typeof webhookDeliveryPageSchema>;
export const replayWebhookDeliveryRequestSchema = emptyObjectSchema;

export const PROPOSE_SCOPES = Object.freeze(["contacts:propose", "deals:propose", "bookings:propose"] as const);
export const READ_SCOPES = Object.freeze([
  "contacts:read", "deals:read", "bookings:read", "inbox:read", "results:read", "business:read", "connections:read",
] as const);
export const SITE_SCOPES = Object.freeze(["sites:publish"] as const);
export const AUTOMATION_SCOPES = Object.freeze([...PROPOSE_SCOPES, ...READ_SCOPES, ...SITE_SCOPES] as const);
export const automationScopeSchema = z.enum(AUTOMATION_SCOPES);
export type AutomationScope = z.infer<typeof automationScopeSchema>;
export const readScopeSchema = z.enum(READ_SCOPES);
export type ReadScope = z.infer<typeof readScopeSchema>;
export const hasReadScope = (scopes: readonly AutomationScope[]) => scopes.some((s) => (READ_SCOPES as readonly string[]).includes(s));
export const hasSiteScope = (scopes: readonly AutomationScope[]) => scopes.some((s) => (SITE_SCOPES as readonly string[]).includes(s));
export const scopesNeedExpiry = (scopes: readonly AutomationScope[]) => hasReadScope(scopes) || hasSiteScope(scopes);
export const MAX_TOKEN_SITES = 10;

export const READ_SCOPE_DISCLOSURES: Readonly<Record<ReadScope, string>> = Object.freeze({
  "contacts:read": "Customer names, emails, phones, marketing consent.",
  "deals:read": "Deal titles, values, stages, lead sources and their contacts.",
  "bookings:read": "Bookings with times, resources and the linked customer's name and ID.",
  "inbox:read": "Website requests and replies with customer identities and message text, and the names and emails of staff who replied.",
  "results:read": "Lead, booking and revenue totals by source.",
  "business:read": "The business profile (name, contact details, address, currency, zone, opening hours, tone of voice and policies).",
  "connections:read": "Orders from every store the business connects, now or later: customer names and emails, line items and totals.",
});
export const SITE_SCOPE_DISCLOSURES: Readonly<Record<(typeof SITE_SCOPES)[number], string>> = Object.freeze({
  "sites:publish": "Publish and roll back the named sites. Cannot read customers.",
});
export const PROPOSE_SCOPE_DESCRIPTIONS: Readonly<Record<(typeof PROPOSE_SCOPES)[number], string>> = Object.freeze({
  "contacts:propose": "Propose adding a customer; an owner approves before anything is created. Reads nothing.",
  "deals:propose": "Propose creating a deal or moving it to another stage; an owner approves. Reads nothing.",
  "bookings:propose": "Propose a booking on a resource; an owner approves. Reads nothing.",
});
export const automationScopeInfoSchema = obj({
  scope: automationScopeSchema, kind: z.enum(["propose", "read", "publish"]), disclosure: str(1, 500),
});
export const automationScopeListSchema = listResponseSchema(automationScopeInfoSchema);
export type AutomationScopeList = z.infer<typeof automationScopeListSchema>;
export const AUTOMATION_SCOPE_INFO: AutomationScopeList = Object.freeze({
  items: AUTOMATION_SCOPES.map((scope) => scope === "sites:publish"
    ? { scope, kind: "publish" as const, disclosure: SITE_SCOPE_DISCLOSURES[scope] }
    : scope.endsWith(":read")
      ? { scope, kind: "read" as const, disclosure: READ_SCOPE_DISCLOSURES[scope as ReadScope] }
      : { scope, kind: "propose" as const, disclosure: PROPOSE_SCOPE_DESCRIPTIONS[scope as (typeof PROPOSE_SCOPES)[number]] }),
});

export const READ_TOKEN_DEFAULT_DAYS = 90;
const expiryDaysSchema = intRange(1, 365);
const scopeListSchema = z.array(automationScopeSchema).min(1).max(AUTOMATION_SCOPES.length).refine(unique, "Scopes must not repeat");
const siteIdListSchema = z.array(idSchema).max(MAX_TOKEN_SITES).refine(unique, "Sites must not repeat");
const READ_EXPIRY_MSG = "A token with a read scope or sites:publish needs an expiry of 1 to 365 days";
const SITE_IDS_MSG = "siteIds (1 to 10 sites) are required with sites:publish and refused without it";
export const createAutomationTokenRequestSchema = obj({
  name: postgresText(1, 100), scopes: scopeListSchema,
  expiresInDays: expiryDaysSchema.nullable().optional(), siteIds: siteIdListSchema.optional(),
}).refine((v) => v.expiresInDays !== null || !scopesNeedExpiry(v.scopes), { message: READ_EXPIRY_MSG, path: ["expiresInDays"] })
  .refine((v) => (hasSiteScope(v.scopes) ? (v.siteIds?.length ?? 0) >= 1 : v.siteIds === undefined),
    { message: SITE_IDS_MSG, path: ["siteIds"] })
  .transform((v) => ({
    name: v.name, scopes: v.scopes, siteIds: v.siteIds ?? [],
    expiresInDays: v.expiresInDays ?? (scopesNeedExpiry(v.scopes) ? READ_TOKEN_DEFAULT_DAYS : null),
  }));
export const createAutomationTokenCommandSchema = tokenCmd("automation.token.create", obj({
  tokenId: idSchema, name: postgresText(1, 100), scopes: scopeListSchema,
  expiresInDays: expiryDaysSchema.nullable(), siteIds: siteIdListSchema.default([]),
}).refine((v) => !scopesNeedExpiry(v.scopes) || v.expiresInDays !== null, { message: READ_EXPIRY_MSG, path: ["expiresInDays"] })
  .refine((v) => (hasSiteScope(v.scopes) ? v.siteIds.length >= 1 : v.siteIds.length === 0), { message: SITE_IDS_MSG, path: ["siteIds"] }));
export const revokeAutomationTokenCommandSchema = tokenCmd("automation.token.revoke", obj({ tokenId: idSchema }));
export const revokeAutomationTokenRequestSchema = emptyObjectSchema;

export const automationTokenSchema = obj({
  id: idSchema, tenantId: idSchema, name: z.string(), scopes: z.array(automationScopeSchema),
  siteIds: z.array(idSchema).default([]), actorId: idSchema, createdBy: idSchema,
  createdAt: instantSchema, expiresAt: instantSchema.nullable(), revokedAt: instantSchema.nullable(), revokedBy: idSchema.nullable(),
});
export type AutomationToken = z.infer<typeof automationTokenSchema>;
export const automationTokenWithSecretSchema = obj({
  token: automationTokenSchema, secret: z.string().regex(/^zsap1_[A-Za-z0-9_-]{86}$/),
});
export const automationTokenListSchema = listResponseSchema(automationTokenSchema);
export type AutomationTokenList = z.infer<typeof automationTokenListSchema>;

// W-12: contact proposals carry no consent evidence (automations cannot attest human consent).
const contactInputSchema = obj({
  displayName: postgresText(1, 200).nullable().default(null),
  email: contactEmailInputSchema.nullable().default(null), phone: contactPhoneSchema.nullable().default(null),
}).refine((v) => v.email !== null || v.phone !== null, "At least one identity is required");
export const proposalSummarySchema = postgresText(1, 500);
const proposalMeta = { summary: proposalSummarySchema.optional(), expiresInMinutes: intRange(1, 43_200).default(10_080) };
const moveStageInputSchema = obj({ dealId: idSchema, ...moveDealStageRequestSchema.shape });
export const proposalInputSchemas = {
  "contact.upsert": contactInputSchema, "deal.create": createDealRequestSchema,
  "deal.move_stage": moveStageInputSchema, "booking.create": createBookingRequestSchema,
} as const;
export const proposalRequestSchema = z.discriminatedUnion("action", [
  obj({ action: z.literal("contact.upsert"), input: contactInputSchema, ...proposalMeta }),
  obj({ action: z.literal("deal.create"), input: createDealRequestSchema, ...proposalMeta }),
  obj({ action: z.literal("deal.move_stage"), input: moveStageInputSchema, ...proposalMeta }),
  obj({ action: z.literal("booking.create"), input: createBookingRequestSchema, ...proposalMeta }),
]);
export const PROPOSAL_ACTIONS = Object.freeze({
  "contact.upsert": { actionType: "crm.contact.create-or-find", scope: "contacts:propose" },
  "deal.create": { actionType: "crm.deal.create", scope: "deals:propose" },
  "deal.move_stage": { actionType: "crm.deal.move-stage", scope: "deals:propose" },
  "booking.create": { actionType: "booking.create", scope: "bookings:propose" },
} as const satisfies Record<string, { actionType: string; scope: AutomationScope }>);
export type ProposalAction = keyof typeof PROPOSAL_ACTIONS;
export const createProposalCommandSchema = idCmdSchema("automation.proposal.create", "approval", obj({
  proposalId: idSchema, tokenId: idSchema,
  action: obj({
    actionType: z.enum(["crm.contact.create-or-find", "crm.deal.create", "crm.deal.move-stage", "booking.create"]),
    target: obj({ type: str(1, 100), id: idSchema }), payload: z.record(z.string(), z.unknown()),
  }),
  summary: proposalSummarySchema, expiresInMinutes: intRange(1, 43_200),
}), "proposalId", "Target must equal the proposal ID");
export const proposalStandingSchema = z.enum(["pending", "approved", "rejected", "revoked", "expired"]);
export const proposalRecordSchema = obj({
  id: idSchema, action: z.enum(["contact.upsert", "deal.create", "deal.move_stage", "booking.create"]),
  target: obj({ type: z.string(), id: idSchema }), standing: proposalStandingSchema,
  executed: z.boolean(), requestedAt: instantSchema, expiresAt: instantSchema, decidedAt: instantSchema.nullable(),
});
export type ProposalRecord = z.infer<typeof proposalRecordSchema>;
export const automationWhoAmISchema = obj({
  tokenId: idSchema, tenantId: idSchema, name: z.string(), scopes: z.array(automationScopeSchema),
  siteIds: z.array(idSchema), expiresAt: instantSchema.nullable(),
});
export type AutomationWhoAmI = z.infer<typeof automationWhoAmISchema>;
const usageCounts = { requests: nonnegInt, reads: nonnegInt, proposals: nonnegInt, refusals: nonnegInt };
export const automationUsageHourSchema = obj({ hour: instantSchema, ...usageCounts });
export const automationUsageSchema = obj({
  tokenId: idSchema, from: instantSchema, to: instantSchema,
  hours: z.array(automationUsageHourSchema), totals: obj(usageCounts),
});
export type AutomationUsage = z.infer<typeof automationUsageSchema>;
export type AutomationTokenWithSecret = z.infer<typeof automationTokenWithSecretSchema>;
export type WebhookDeliveryFinalReason = z.infer<typeof webhookDeliveryFinalReasonSchema>;
export type WebhookEndpointWithSecret = z.infer<typeof webhookEndpointWithSecretSchema>;
