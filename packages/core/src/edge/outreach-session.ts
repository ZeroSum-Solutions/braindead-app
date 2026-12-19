// Owner edge + operator command for outreach sequencer (outreach-sequencer.md OS-1..OS-9, OS-22).
import * as C from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { readClock } from "../booking/slots.js";
import { requireMember } from "../members/access.js";
import { outreachAllowed } from "../outreach/config.js";
import {
  getOutreachCampaign, listOutreachCampaigns, listOutreachMailboxes, listOutreachProspects,
} from "../outreach/reads.js";
import { campaignMailboxIds, loadCampaign } from "../outreach/records.js";
import { prospectsDigest, unknownVariableProblem } from "../outreach/templates.js";
import { directCommand, mustFind, only, parsePrincipal, toJson } from "./dispatch-util.js";
import { validationError } from "./errors.js";
import { derivedId } from "./ids.js";
import { directDispatch, memberAuthorize, parseInput, type EdgeDependencies, type Principal } from "./session.js";

const clip = (s: string, max: number) => (s.length <= max ? s : `${s.slice(0, max - 3)}...`);
const fmtMin = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

export function createOutreachSession(deps: EdgeDependencies, principal: Principal) {
  const { tenantId, actorId } = parsePrincipal(principal);
  const allowed = () => { if (!outreachAllowed(deps.outreach, tenantId)) throw new C.NotFound(); };
  const run = directDispatch(deps, tenantId, actorId, memberAuthorize(tenantId, actorId),
    deps.outreach ? { outreach: deps.outreach } : {});
  const now = () => new Date(readClock(deps.clock));
  const read = <T>(work: (tx: Transaction) => Promise<T>) =>
    (allowed(), deps.db.tenant(tenantId, async (tx) => (await requireMember(tx, tenantId, actorId, "outreach"), work(tx))));
  const cId = (raw: unknown) => parseInput(C.uuidSchema, raw, "campaign ID");
  const needCampaign = async (tx: Transaction, id: string) => mustFind(await loadCampaign(tx, tenantId, id));
  const write = async <T>(
    key: unknown, action: string, type: string, id: string, payload: unknown, schema: Parameters<typeof parseInput<T>>[0],
  ) => parseInput(schema, await run(directCommand(
    tenantId, parseInput(C.idempotencyKeySchema, key, "Idempotency-Key"), action, type, id, toJson(payload))), "result");
  return {
    async createCampaign(body: unknown, rawKey: unknown) {
      allowed();
      const req = parseInput(C.createOutreachCampaignRequestSchema, body);
      const k = parseInput(C.idempotencyKeySchema, rawKey, "Idempotency-Key");
      const problem = unknownVariableProblem(req.steps);
      if (problem) throw validationError("Invalid request", [{ path: problem.path.split("."), message: problem.code }]);
      const id = derivedId(tenantId, k, C.OUTREACH_CAMPAIGN_TARGET);
      return write(k, C.OUTREACH_CAMPAIGN_CREATE_ACTION, C.OUTREACH_CAMPAIGN_TARGET,
        id, { campaignId: id, ...req }, C.outreachCampaignOutputSchema);
    },
    async importProspects(rawId: unknown, body: unknown, key: unknown) {
      allowed();
      const id = cId(rawId), req = parseInput(C.importOutreachProspectsRequestSchema, body);
      await read((tx) => needCampaign(tx, id));
      return write(key, C.OUTREACH_PROSPECTS_IMPORT_ACTION, C.OUTREACH_CAMPAIGN_TARGET,
        id, { campaignId: id, prospects: req.prospects }, C.importOutreachProspectsOutputSchema);
    },
    /** OS-8: approval binds content digest, prospect digest, and count shown in summary. */
    async requestActivation(rawId: unknown, rawKey: unknown) {
      allowed();
      const id = cId(rawId), k = parseInput(C.idempotencyKeySchema, rawKey, "Idempotency-Key");
      const v = await read(async (tx) => {
        const campaign = await needCampaign(tx, id);
        const open = (await tx.query<{ id: string; status: string }>(
          `SELECT id,status FROM outreach_prospects
            WHERE tenant_id=$1 AND campaign_id=$2 AND status IN ('pending','active') ORDER BY id`, [tenantId, id])).rows;
        const subject = (await tx.query<{ subject: string | null }>(
          "SELECT subject FROM outreach_campaign_steps WHERE tenant_id=$1 AND campaign_id=$2 AND step_number=1",
          [tenantId, id])).rows[0]?.subject ?? "";
        const emails = (await tx.query<{ email: string }>(
          `SELECT m.email FROM outreach_campaign_mailboxes cm
             JOIN outreach_mailboxes m ON m.tenant_id=cm.tenant_id AND m.id=cm.mailbox_id
            WHERE cm.tenant_id=$1 AND cm.campaign_id=$2 ORDER BY m.email`, [tenantId, id])).rows.map((r) => r.email);
        return { campaign, open, subject, emails, mailboxCount: (await campaignMailboxIds(tx, tenantId, id)).length };
      });
      const senders = v.emails.length <= 3 ? v.emails.join(", ")
        : `${v.emails.slice(0, 3).join(", ")} and ${v.emails.length - 3} more`;
      const win = `${fmtMin(v.campaign.window_start_min)}-${fmtMin(v.campaign.window_end_min)}`;
      const summary = `Start the campaign "${clip(v.campaign.name, 80)}": ${v.open.length} prospects from `
        + `${clip(senders, 150)}, ${win}, up to ${v.campaign.daily_cap_per_mailbox} a day per mailbox, `
        + `subject "${clip(v.subject, 150)}"`;
      const approvalId = derivedId(tenantId, k, "approval-record");
      const req = C.requestApprovalRequestSchema.parse({
        action: {
          actionType: C.OUTREACH_CAMPAIGN_ACTIVATE_ACTION, target: { type: C.OUTREACH_CAMPAIGN_TARGET, id },
          payload: {
            campaignId: id, contentDigest: v.campaign.content_digest,
            prospectsDigest: prospectsDigest(v.open), prospectCount: v.open.length,
          },
        },
        summary: clip(summary, 500),
      });
      await write(k, "approval.request", "approval", approvalId, { approvalId, ...req }, C.approvalOutputSchema);
      return parseInput(C.activationRequestResultSchema, { approvalId }, "result");
    },
    async pauseCampaign(rawId: unknown, key: unknown) {
      allowed();
      const id = cId(rawId);
      await read((tx) => needCampaign(tx, id));
      return write(key, C.OUTREACH_CAMPAIGN_PAUSE_ACTION, C.OUTREACH_CAMPAIGN_TARGET,
        id, { campaignId: id }, C.outreachCampaignOutputSchema);
    },
    async stopProspect(rawId: unknown, key: unknown) {
      allowed();
      const id = parseInput(C.uuidSchema, rawId, "prospect ID");
      await read(async (tx) => {
        if ((await tx.query("SELECT 1 FROM outreach_prospects WHERE tenant_id=$1 AND id=$2", [tenantId, id])).rowCount !== 1)
          throw new C.NotFound();
      });
      return write(key, C.OUTREACH_PROSPECT_STOP_ACTION, C.OUTREACH_PROSPECT_TARGET,
        id, { prospectId: id }, C.outreachProspectOutputSchema);
    },
    listCampaigns: async () =>
      parseInput(C.outreachCampaignListSchema, { items: await read((tx) => listOutreachCampaigns(tx, tenantId)) }, "result"),
    getCampaign: async (rawId: unknown) => {
      allowed();
      const id = cId(rawId);
      return parseInput(C.outreachCampaignDetailSchema,
        mustFind(await read((tx) => getOutreachCampaign(tx, tenantId, id, now()))), "result");
    },
    listProspects: async (rawId: unknown, rawQuery: unknown) => {
      allowed();
      const id = cId(rawId), q = parseInput(C.listOutreachProspectsQuerySchema, rawQuery ?? {}, "query");
      return parseInput(C.outreachProspectPageSchema,
        mustFind(await read((tx) => listOutreachProspects(tx, tenantId, id, q))), "result");
    },
    listMailboxes: async () =>
      parseInput(C.outreachMailboxListSchema, { items: await read((tx) => listOutreachMailboxes(tx, tenantId, now())) }, "result"),
  };
}
export type OutreachSession = ReturnType<typeof createOutreachSession>;
export const outreachOperatorActorId = (tId: string) => derivedId(tId, "outreach", "operator");
export const outreachMailboxId = (tId: string, addr: string) => derivedId(tId, "outreach-mailbox", addr.toLowerCase());
/** Operator-only mailbox command path (OS-2, OS-3); never mounted on HTTP routes. */
export function createOutreachOperator(deps: EdgeDependencies, rawTenantId: string) {
  const tenantId = C.uuidSchema.parse(rawTenantId);
  const run = directDispatch(deps, tenantId, outreachOperatorActorId(tenantId),
    only(C.OUTREACH_MAILBOX_CONNECT_ACTION, C.OUTREACH_MAILBOX_DISCONNECT_ACTION),
    deps.outreach ? { outreach: deps.outreach } : {});
  return {
    tenantId, allowed: () => outreachAllowed(deps.outreach, tenantId),
    connectMailbox(input: {
      readonly mailboxId: string; readonly email: string; readonly displayName: string; readonly dailyLimit: number;
      readonly sealedRefreshToken: string; readonly grantedScopes: readonly string[]; readonly idempotencyKey: string;
    }) {
      const { idempotencyKey, ...payload } = input;
      return run(directCommand(tenantId, idempotencyKey, C.OUTREACH_MAILBOX_CONNECT_ACTION,
        C.OUTREACH_MAILBOX_TARGET, input.mailboxId, toJson(payload)));
    },
    disconnectMailbox: (mailboxId: string, idempotencyKey: string) => run(directCommand(
      tenantId, idempotencyKey, C.OUTREACH_MAILBOX_DISCONNECT_ACTION, C.OUTREACH_MAILBOX_TARGET, mailboxId, { mailboxId })),
  };
}
export type OutreachOperator = ReturnType<typeof createOutreachOperator>;
