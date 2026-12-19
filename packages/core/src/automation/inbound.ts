// M5 Activepieces inbound edge (W-9..W-13, H-3..H-5): token-derived identity, deterministic proposal IDs, own-proposal reads.
import {
  automationWhoAmISchema, idempotencyKeySchema, NotFound, PROPOSAL_ACTIONS, proposalRecordSchema,
  proposalRequestSchema, TenantDenied, uuidSchema,
  type AutomationScope, type AutomationWhoAmI, type JsonValue, type ProposalAction, type ProposalRecord,
} from "@zs/contracts";
import { loadApproval } from "../approvals/records.js";
import { Unauthenticated } from "../edge/errors.js";
import { derivedId } from "../edge/ids.js";
import { directDispatch, parseInput, type Authorize, type EdgeDependencies } from "../edge/session.js";
import { CREATE_PROPOSAL_ACTION, proposalRecord } from "./handlers.js";
import { verifyAutomationToken, type AutomationKeySecrets } from "./keys.js";
import { guardToken, INVALID_TOKEN } from "./guard.js";
import { automationActorId, loadToken, tokenActive } from "./records.js";
import { actionCommand, clockNow } from "./worker-loop.js";

/** Verified token principal; never built from a request body. */
export interface AutomationPrincipal {
  readonly tenantId: string; readonly tokenId: string; readonly actorId: string;
  readonly name: string; readonly scopes: readonly AutomationScope[]; readonly expiresAt: Date | null;
}

// W-11, H-3: exclusive lock inside dispatch tx before replay lookup so revocation blocks replays too.
const proposalAuthorize = (clock: { now(): Date }, tokenId: string, scope: AutomationScope): Authorize =>
  async (tx, binding) => {
    if (binding.actionType !== CREATE_PROPOSAL_ACTION) throw new TenantDenied();
    const { row } = await guardToken(tx, clock, binding.tenantId, tokenId, "update");
    if (!row.scopes.includes(scope)) throw new TenantDenied();
  };

/** Canonical transport-independent summary for REST and MCP (H-4). */
const describe = (action: ProposalAction, input: Record<string, unknown>, tokenName: string): string =>
  `Automation token (${tokenName}) proposes to ${{
    "contact.upsert": `add or find the customer ${String(input.email ?? input.phone ?? "")}`,
    "deal.create": `create the deal "${String(input.title ?? "")}"`,
    "deal.move_stage": "move a deal to another stage",
    "booking.create": `book ${String(input.startsAt ?? "")}`,
  }[action]}`.slice(0, 500);

const buildProposedAction = (
  action: ProposalAction, input: Record<string, JsonValue>, minted: (type: string) => string,
): { target: { type: string; id: string }; payload: Record<string, JsonValue> } => {
  if (action === "deal.move_stage") return { target: { type: "deal", id: String(input.dealId) }, payload: { ...input } };
  if (action === "contact.upsert") {
    const id = minted("contact");
    return {
      target: { type: "contact", id },
      payload: {
        contactId: id, displayName: input.displayName ?? null, email: input.email ?? null, phone: input.phone ?? null,
        mode: "interactive", consent: { email: null, sms: null },
      },
    };
  }
  const [type, idKey] = action === "deal.create" ? ["deal", "dealId"] : ["booking", "bookingId"];
  const id = minted(type);
  return { target: { type, id }, payload: { ...input, [idKey]: id } };
};

export function createAutomationInbound(deps: EdgeDependencies, config: { readonly keySecrets: AutomationKeySecrets }) {
  // W-9, H-5: pure CPU tag check before any DB access.
  const verifyTag = (header: string | undefined): { readonly tenantId: string; readonly tokenId: string } => {
    const match = /^Bearer (zsap1_[A-Za-z0-9_-]{86})$/.exec(header ?? "");
    const ref = match ? verifyAutomationToken(config.keySecrets, match[1]!) : null;
    if (!ref) throw new Unauthenticated(INVALID_TOKEN);
    return ref;
  };
  const principalFor = async (ref: { readonly tenantId: string; readonly tokenId: string }): Promise<AutomationPrincipal> => {
    const row = await deps.db.tenant(ref.tenantId, (tx) => loadToken(tx, ref.tenantId, ref.tokenId));
    if (!row || !tokenActive(row, clockNow(deps.clock))) throw new Unauthenticated(INVALID_TOKEN);
    return {
      tenantId: ref.tenantId, tokenId: ref.tokenId, actorId: automationActorId(ref.tenantId, ref.tokenId),
      name: row.name, scopes: [...row.scopes], expiresAt: row.expires_at,
    };
  };

  return {
    verifyTag,
    principalFor,
    authenticate: async (header: string | undefined) => principalFor(verifyTag(header)),
    async whoAmI(principal: AutomationPrincipal): Promise<AutomationWhoAmI> {
      const { row } = await deps.db.tenant(principal.tenantId, (tx) =>
        guardToken(tx, deps.clock, principal.tenantId, principal.tokenId, "share"));
      return parseInput(automationWhoAmISchema, {
        tokenId: row.id, tenantId: row.tenant_id, name: row.name, scopes: [...row.scopes],
        siteIds: [...row.site_ids], expiresAt: row.expires_at?.toISOString() ?? null,
      }, "result");
    },
    async propose(principal: AutomationPrincipal, body: unknown, rawKey: unknown): Promise<ProposalRecord> {
      const request = parseInput(proposalRequestSchema, body);
      const flowKey = parseInput(idempotencyKeySchema, rawKey, "Idempotency-Key");
      const { tenantId, tokenId, actorId } = principal;
      const { actionType, scope } = PROPOSAL_ACTIONS[request.action];
      if (!principal.scopes.includes(scope)) throw new TenantDenied(); // Fast pre-check; locked row inside tx decides.
      const key = `activepieces:${derivedId(tenantId, tokenId, flowKey)}`;
      const input = request.input as Record<string, JsonValue>;
      const proposalId = derivedId(tenantId, key, "approval-record");
      const action = buildProposedAction(request.action, input, (type) => derivedId(tenantId, key, type));
      const output = await directDispatch(deps, tenantId, actorId, proposalAuthorize(deps.clock, tokenId, scope))(
        actionCommand(tenantId, CREATE_PROPOSAL_ACTION, "approval", proposalId, key, {
          proposalId, tokenId, action: { actionType, ...action },
          summary: request.summary ?? describe(request.action, input, principal.name),
          expiresInMinutes: request.expiresInMinutes,
        }));
      return parseInput(proposalRecordSchema, output.result, "result");
    },
    /** W-13: own-proposal visibility only, under H-3 token guard. */
    async getProposal(principal: AutomationPrincipal, proposalId: unknown): Promise<ProposalRecord> {
      const id = parseInput(uuidSchema, proposalId, "proposal ID");
      return deps.db.tenant(principal.tenantId, async (tx) => {
        const { now } = await guardToken(tx, deps.clock, principal.tenantId, principal.tokenId, "share");
        const row = await loadApproval(tx, principal.tenantId, id);
        if (!row || row.requested_by !== principal.actorId) throw new NotFound();
        return parseInput(proposalRecordSchema, proposalRecord(row, now), "result");
      });
    },
  };
}
export type AutomationInbound = ReturnType<typeof createAutomationInbound>;
