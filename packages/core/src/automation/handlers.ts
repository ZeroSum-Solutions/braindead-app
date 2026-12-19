// M5 Activepieces actions (W-2, W-5, W-9..W-12, W-14). Proposals only write pending approvals (A-7 executes).
import {
  Conflict, PROPOSAL_ACTIONS, TenantDenied, ValidationFailed, createAutomationTokenCommandSchema,
  createBookingCommandSchema, createDealCommandSchema, createOrFindContactCommandSchema,
  createProposalCommandSchema, createWebhookEndpointCommandSchema, moveDealStageCommandSchema,
  replayWebhookDeliveryCommandSchema, revokeAutomationTokenCommandSchema, rotateWebhookSecretCommandSchema,
  updateWebhookEndpointCommandSchema,
  type ApprovalStatus, type AutomationScope, type ProposalAction, type ProposalRecord, type Target,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import type { ActionHandler } from "../actions/dispatch.js";
import { loadApproval, standing } from "../approvals/records.js";
import { iso, parseOrFail, tenantVisible } from "../crm/rows.js";
import { validationError } from "../edge/errors.js";
import { requireMember } from "../members/access.js";
import {
  automationActorId, deliveryRecord, DELIVERY_COLUMNS, endpointRecord, ENDPOINT_COLUMNS,
  loadDelivery, loadEndpoint, loadToken, tokenActive, tokenRecord, type DeliveryRow, type EndpointRow,
} from "./records.js";
import { countOf, idInUseError, many, one, optIso, targetResolver, type HandlerInput, type HandlerOutput } from "./worker-loop.js";

export const CREATE_ENDPOINT_ACTION = "webhook.endpoint.create";
export const UPDATE_ENDPOINT_ACTION = "webhook.endpoint.update";
export const ROTATE_ENDPOINT_ACTION = "webhook.endpoint.rotate";
export const REPLAY_DELIVERY_ACTION = "webhook.delivery.replay";
export const CREATE_TOKEN_ACTION = "automation.token.create";
export const REVOKE_TOKEN_ACTION = "automation.token.revoke";
export const CREATE_PROPOSAL_ACTION = "automation.proposal.create";

export const INTEGRATION_ACTIONS: readonly string[] = Object.freeze([
  CREATE_ENDPOINT_ACTION, UPDATE_ENDPOINT_ACTION, ROTATE_ENDPOINT_ACTION, REPLAY_DELIVERY_ACTION,
  CREATE_TOKEN_ACTION, REVOKE_TOKEN_ACTION,
]);
export const AUTOMATION_LIMITS = Object.freeze({ endpoints: 10, activeTokens: 20, pendingProposalsPerToken: 50 });

const limitReached = (reason: "endpoint_limit" | "token_limit" | "proposal_limit") =>
  new Conflict("A limit was reached", { reason });
// Non-UUID prefix keeps advisory lock keys disjoint from other subsystems (members/access.ts).
const lockLimits = (tx: Transaction, tenantId: string, what: string) =>
  tx.query("SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 0))",
    [`automation-limits:${what}:${tenantId}`]);

const endpointExists = async (tx: Transaction, t: Target) => (await loadEndpoint(tx, t.tenantId, t.id)) !== null;
const tokenExists = async (tx: Transaction, t: Target) => (await loadToken(tx, t.tenantId, t.id)) !== null;
const deliveryExists = async (tx: Transaction, t: Target) => (await loadDelivery(tx, t.tenantId, t.id)) !== null;

const ownerAction = (
  type: string, exists: (tx: Transaction, target: Target) => Promise<boolean>, requireNew: boolean,
  run: (input: HandlerInput) => Promise<HandlerOutput>, mapError?: ActionHandler["mapError"],
): ActionHandler => ({
  resolveTarget: targetResolver(type, { checkTenant: requireNew, exists, requireNew }),
  async handle(input) {
    await requireMember(input.tx, input.binding.tenantId, input.binding.actorId, "integrations");
    return run(input);
  },
  ...(mapError ? { mapError } : {}),
});

type SafeSchema = { safeParse(v: unknown): { success: true; data: unknown } | { success: false; error: { message: string } } };
const PROPOSED_COMMANDS: Readonly<Record<string, SafeSchema>> = {
  "crm.contact.create-or-find": createOrFindContactCommandSchema,
  "crm.deal.create": createDealCommandSchema,
  "crm.deal.move-stage": moveDealStageCommandSchema,
  "booking.create": createBookingCommandSchema,
};
const proposalFor = (actionType: string): { action: ProposalAction; scope: AutomationScope } => {
  const found = Object.entries(PROPOSAL_ACTIONS).find(([, entry]) => entry.actionType === actionType);
  if (!found) throw new ValidationFailed("That action cannot be proposed");
  return { action: found[0] as ProposalAction, scope: found[1].scope };
};

export const proposalRecord = (row: {
  id: string; action_type: string; target_type: string; target_id: string; status: string;
  requested_at: Date; expires_at: Date; decided_at: Date | null; executed_action_id: string | null;
}, now: Date): ProposalRecord => ({
  id: row.id, action: proposalFor(row.action_type).action, target: { type: row.target_type, id: row.target_id },
  standing: standing({ status: row.status as ApprovalStatus, expires_at: row.expires_at }, now),
  executed: row.executed_action_id !== null, requestedAt: iso(row.requested_at),
  expiresAt: iso(row.expires_at), decidedAt: optIso(row.decided_at),
});

export const automationHandlers: Readonly<Record<string, ActionHandler>> = Object.freeze({
  [CREATE_ENDPOINT_ACTION]: ownerAction("webhook_endpoint", endpointExists, true,
    async ({ tx, command, binding, now }) => {
      const { payload } = parseOrFail(createWebhookEndpointCommandSchema, command);
      await lockLimits(tx, binding.tenantId, "endpoints");
      const used = await countOf(tx, "SELECT count(*)::text AS count FROM webhook_endpoints WHERE tenant_id=$1", [binding.tenantId]);
      if (used >= AUTOMATION_LIMITS.endpoints) throw limitReached("endpoint_limit");
      await tx.query(
        `INSERT INTO webhook_endpoints (tenant_id,id,url,description,events,scan_from,activated_at,created_by,created_at,updated_at)
         VALUES ($1,$2,$3,$4,$5::automation_event_type[],$6,$6,$7,$6,$6)`,
        [binding.tenantId, payload.endpointId, payload.url, payload.description, payload.events, now, binding.actorId]);
      const row = (await loadEndpoint(tx, binding.tenantId, payload.endpointId))!;
      return {
        result: endpointRecord(row, now),
        event: { type: "webhook.endpoint.created", payload: { endpointId: row.id, events: [...row.events] } },
      };
    }, idInUseError("webhook_endpoints_pkey", "The endpoint ID is already in use")),

  [UPDATE_ENDPOINT_ACTION]: ownerAction("webhook_endpoint", endpointExists, false,
    async ({ tx, command, binding, now }) => {
      const { payload } = parseOrFail(updateWebhookEndpointCommandSchema, command);
      const row = (await loadEndpoint(tx, binding.tenantId, payload.endpointId, true))!;
      if (Number(row.revision) !== payload.expectedRevision)
        throw new Conflict("The endpoint changed", { reason: "stale_revision", currentRevision: Number(row.revision) });
      const enabled = payload.enabled ?? row.enabled;
      // W-7: reactivating resets scan_from/activated_at/ingested_at so pre-pause events never fire.
      const updated = (await one<EndpointRow>(tx,
        `UPDATE webhook_endpoints SET url=$3, events=$4::automation_event_type[], description=$5, enabled=$6,
           scan_from=CASE WHEN $7 THEN $8 ELSE scan_from END, activated_at=CASE WHEN $7 THEN $8 ELSE activated_at END,
           ingested_at=CASE WHEN $7 THEN NULL ELSE ingested_at END, revision=revision+1, updated_at=$8
         WHERE tenant_id=$1 AND id=$2 RETURNING ${ENDPOINT_COLUMNS}`,
        [binding.tenantId, row.id, payload.url ?? row.url, payload.events ?? row.events,
          payload.description === undefined ? row.description : payload.description, enabled, enabled && !row.enabled, now]))!;
      return { result: endpointRecord(updated, now) };
    }),

  [ROTATE_ENDPOINT_ACTION]: ownerAction("webhook_endpoint", endpointExists, false,
    async ({ tx, command, binding, now }) => {
      const { payload } = parseOrFail(rotateWebhookSecretCommandSchema, command);
      const row = (await loadEndpoint(tx, binding.tenantId, payload.endpointId, true))!;
      const grace = payload.graceMinutes > 0;
      const rotated = (await one<EndpointRow>(tx,
        `UPDATE webhook_endpoints SET secret_version=secret_version+1, previous_secret_version=$3, previous_valid_until=$4,
           revision=revision+1, updated_at=$5 WHERE tenant_id=$1 AND id=$2 RETURNING ${ENDPOINT_COLUMNS}`,
        [binding.tenantId, row.id, grace ? row.secret_version : null,
          grace ? new Date(now.getTime() + payload.graceMinutes * 60_000) : null, now]))!;
      return {
        result: endpointRecord(rotated, now),
        event: { type: "webhook.endpoint.rotated", payload: { endpointId: row.id, secretVersion: rotated.secret_version } },
      };
    }),

  [REPLAY_DELIVERY_ACTION]: ownerAction("webhook_delivery", deliveryExists, false,
    async ({ tx, command, binding, now }) => {
      const { payload } = parseOrFail(replayWebhookDeliveryCommandSchema, command);
      const row = (await loadDelivery(tx, binding.tenantId, payload.deliveryId, true))!;
      if (row.status !== "dead") throw new Conflict("Only a dead letter can be replayed", { reason: "not_dead_letter" });
      const updated = (await one<DeliveryRow>(tx,
        `UPDATE webhook_deliveries SET status='pending', attempts=0, step_errors=0, replays=replays+1, replayed_at=$3,
           next_attempt_at=$3, final_reason=NULL, last_error=NULL, updated_at=$3
         WHERE tenant_id=$1 AND id=$2 RETURNING ${DELIVERY_COLUMNS}`,
        [binding.tenantId, row.id, now]))!;
      return { result: deliveryRecord(updated) };
    }),

  [CREATE_TOKEN_ACTION]: ownerAction("automation_token", tokenExists, true,
    async ({ tx, command, binding, now }) => {
      const { payload } = parseOrFail(createAutomationTokenCommandSchema, command);
      await lockLimits(tx, binding.tenantId, "tokens");
      const active = await countOf(tx,
        `SELECT count(*)::text AS count FROM automation_tokens
          WHERE tenant_id=$1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > $2)`, [binding.tenantId, now]);
      if (active >= AUTOMATION_LIMITS.activeTokens) throw limitReached("token_limit");
      const expiresAt = payload.expiresInDays === null ? null : new Date(now.getTime() + payload.expiresInDays * 86_400_000);
      await tx.query(
        `INSERT INTO automation_tokens (tenant_id,id,name,scopes,created_by,created_at,expires_at)
         VALUES ($1,$2,$3,$4::automation_token_scope[],$5,$6,$7)`,
        [binding.tenantId, payload.tokenId, payload.name, payload.scopes, binding.actorId, now, expiresAt]);
      // H-14: foreign/unknown sites are hidden by RLS and refused alike.
      if (payload.siteIds.length > 0) {
        const own = await many<{ id: string }>(tx,
          "SELECT id FROM sites WHERE tenant_id=$1 AND id = ANY($2::uuid[])", [binding.tenantId, payload.siteIds]);
        if (own.length !== payload.siteIds.length)
          throw validationError("Invalid request", [{ path: ["siteIds"], message: "Unknown site" }]);
        await tx.query("INSERT INTO automation_token_sites (tenant_id,token_id,site_id) SELECT $1,$2,unnest($3::uuid[])",
          [binding.tenantId, payload.tokenId, payload.siteIds]);
      }
      const row = (await loadToken(tx, binding.tenantId, payload.tokenId))!;
      return {
        result: tokenRecord(row),
        event: { type: "automation.token.created", payload: { tokenId: row.id, scopes: [...row.scopes] } },
      };
    }, idInUseError("automation_tokens_pkey", "The token ID is already in use")),

  // W-9, H-3: exclusive lock drains in-flight shared reads before revoking and withdraws pending proposals.
  [REVOKE_TOKEN_ACTION]: ownerAction("automation_token", tokenExists, false,
    async ({ tx, command, binding, now }) => {
      const { payload } = parseOrFail(revokeAutomationTokenCommandSchema, command);
      const row = (await loadToken(tx, binding.tenantId, payload.tokenId, "update"))!;
      if (row.revoked_at === null) {
        await tx.query("UPDATE automation_tokens SET revoked_at=$3, revoked_by=$4 WHERE tenant_id=$1 AND id=$2",
          [binding.tenantId, row.id, now, binding.actorId]);
        await tx.query(
          `UPDATE approvals SET status='revoked', revoked_by=$3, revoked_at=$4, revoke_note='The automation token was revoked'
            WHERE tenant_id=$1 AND requested_by=$2 AND status='pending'`,
          [binding.tenantId, automationActorId(binding.tenantId, row.id), binding.actorId, now]);
      }
      return {
        result: tokenRecord((await loadToken(tx, binding.tenantId, row.id))!),
        event: { type: "automation.token.revoked", payload: { tokenId: row.id } },
      };
    }),

  [CREATE_PROPOSAL_ACTION]: {
    async resolveTarget(tx, target) {
      if (target.type !== "approval") throw new ValidationFailed("A proposal requires an approval target");
      if (!(await tenantVisible(tx, target.tenantId))) return null;
      if (await loadApproval(tx, target.tenantId, target.id))
        throw new Conflict("The ID is already in use", { reason: "id_in_use" });
      return { tenantId: target.tenantId, type: "approval", id: target.id };
    },
    async handle({ tx, command, binding, clock }) {
      const { payload } = parseOrFail(createProposalCommandSchema, command);
      const tenantId = binding.tenantId;
      if (binding.actorId !== automationActorId(tenantId, payload.tokenId)) throw new TenantDenied();
      const token = await loadToken(tx, tenantId, payload.tokenId, "update");
      const now = clock(); // Read clock after lock so lock wait counts toward expiry.
      if (!token || !tokenActive(token, now) || !token.scopes.includes(proposalFor(payload.action.actionType).scope))
        throw new TenantDenied();
      parseOrFail(PROPOSED_COMMANDS[payload.action.actionType]!, {
        actionType: payload.action.actionType, target: { tenantId, ...payload.action.target },
        payload: payload.action.payload, approvalReference: { tenantId, id: payload.proposalId },
        idempotencyKey: `approval:${payload.proposalId}`,
      });
      if (payload.action.actionType === "crm.contact.create-or-find") {
        const consent = (payload.action.payload as { consent?: { email?: unknown; sms?: unknown } }).consent;
        if (consent?.email !== null || consent?.sms !== null)
          throw new ValidationFailed("A proposal cannot carry consent evidence");
      }
      const pending = await countOf(tx,
        `SELECT count(*)::text AS count FROM approvals
          WHERE tenant_id=$1 AND requested_by=$2 AND status='pending' AND expires_at > $3`,
        [tenantId, binding.actorId, now]);
      if (pending >= AUTOMATION_LIMITS.pendingProposalsPerToken) throw limitReached("proposal_limit");
      const expiresAt = new Date(now.getTime() + payload.expiresInMinutes * 60_000);
      await tx.query(
        `INSERT INTO approvals
           (tenant_id,id,action_type,target_type,target_id,payload,summary,requested_by,requested_at,expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [tenantId, payload.proposalId, payload.action.actionType, payload.action.target.type, payload.action.target.id,
          JSON.stringify(payload.action.payload), payload.summary, binding.actorId, now, expiresAt]);
      const row = (await loadApproval(tx, tenantId, payload.proposalId))!;
      return {
        result: proposalRecord(row, now),
        event: { type: "approval.requested", payload: { approvalId: row.id, actionType: row.action_type, requestedBy: binding.actorId } },
      };
    },
    mapError: idInUseError("approvals_pkey", "The proposal ID is already in use"),
  },
});
