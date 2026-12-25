/** The demo's approvals queue (approvals.md A-11, A-16, A-17): draft replies and looked-up company details. */
import * as C from "@zs/contracts";
import { APPROVAL_PAGE_SIZE, type CursorQuery, type EnrichmentApi, type Page, type WriteOptions } from "../types";
import { DEMO_AGENT_ACTOR_ID, DEMO_OWNER, DEMO_STAFF } from "./seed";
import * as S from "./shared";

interface ApprovalsCtx extends S.DemoCtx {
  drafts(): C.ReplyRecord[]; contact(id: string): C.ContactRecord | undefined; sendDraft(replyId: string): C.ReplyRecord;
  enrichment: Pick<EnrichmentApi, "listEnrichmentProposals" | "decideEnrichmentProposal">;
}
const OWNER_MEMBER = "4c2e8a10-6b3d-4f5a-9e71-0d2c4b6a8e01", STAFF_MEMBER = "4c2e8a10-6b3d-4f5a-9e71-0d2c4b6a8e02";
const LOOKUP_ACTOR = "4c2e8a10-6b3d-4f5a-9e71-0d2c4b6a8e03";
const requesterOf = (userId: string): C.ApprovalRequester => userId === DEMO_AGENT_ACTOR_ID ? { kind: "agent", agent: "inquiry_followup" }
  : userId === DEMO_OWNER.userId ? { kind: "person", memberId: OWNER_MEMBER, role: "owner", email: DEMO_OWNER.email }
  : { kind: "person", memberId: STAFF_MEMBER, role: "staff", email: DEMO_STAFF.email };
const badCursor = () => S.notFound();

export function createDemoApprovals(ctx: ApprovalsCtx) {
  /** One send per draft, bound to the address it had when it was proposed. `null` once an owner rejected it. */
  const sends = new Map<string, { id: string; destination: string | null; at: string; approved?: boolean } | null>();
  const seen = new Map<string, C.ApprovalView>(), closed = new Map<string, "approved" | "rejected">();

  function sendOf(reply: C.ReplyRecord): C.ApprovalView | null {
    const contact = ctx.contact(reply.contactId);
    if (!sends.has(reply.id)) sends.set(reply.id, { id: ctx.newId(), destination: contact?.email ?? null, at: reply.createdAt });
    const send = sends.get(reply.id);
    return send && !send.approved ? { ...S.makeApproval({
      id: send.id, actionType: "inbox.reply.send", target: { tenantId: S.DEMO_TENANT_ID, type: "inbox_reply", id: reply.id },
      payload: { replyId: reply.id, destination: send.destination }, summary: `Send the reply "${reply.subject}"`,
      status: "pending", standing: "pending", requestedBy: reply.draftedBy.userId,
      requestedAt: send.at, expiresAt: S.isoAt(Date.parse(send.at), 7 * S.DAY_MS),
      send: { contactId: reply.contactId, channel: "email", destination: send.destination, subject: reply.subject, body: reply.body },
    }), requester: requesterOf(reply.draftedBy.userId), contact: { id: reply.contactId, displayName: contact?.displayName ?? null } } : null;
  }
  const detailOf = (p: C.EnrichmentProposal): C.ApprovalView => ({ ...S.makeApproval({
    id: p.approvalId, actionType: "contact.profile.apply", target: { tenantId: S.DEMO_TENANT_ID, type: "contact", id: p.contactId },
    payload: { contactId: p.contactId, resultId: p.resultId },
    summary: `Save the company ${p.field.replace("_", " ")} found for this contact`, status: "pending", standing: "pending",
    requestedBy: LOOKUP_ACTOR, requestedAt: p.requestedAt, expiresAt: p.expiresAt,
  }), requester: { kind: "system", name: "enrichment" }, contact: { id: p.contactId, displayName: p.contactName } });
  /** A-11: what the caller may see and still decide, newest first. */
  async function pending(): Promise<C.ApprovalView[]> {
    const details = await ctx.enrichment.listEnrichmentProposals(), { role, userId } = ctx.actor(), now = ctx.now().toISOString();
    const rows = [...ctx.drafts().flatMap((reply) => sendOf(reply) ?? []), ...details.map(detailOf)]
      .filter((a) => a.expiresAt > now && (role === "owner" || a.requestedBy === userId))
      .sort(S.newestFirst((a) => a.requestedAt));
    for (const row of rows) seen.set(row.id, row);
    return rows;
  }
  const decided = (id: string, status: "approved" | "rejected"): C.ApprovalRecord => {
    const { contact: _contact, requester: _requester, ...record } = seen.get(id)!;
    closed.set(id, status);
    return { ...record, status, standing: status, decidedBy: ctx.actor().userId, decidedAt: ctx.now().toISOString() };
  };
  const replyIdOf = (approval: C.ApprovalView) => approval.send ? approval.target.id : null;
  const known = (id: string) => S.findOwned(seen, id);
  /** The send of a draft that is still the one asked about. One that was approved and then refused may run again (A-7). */
  const open = (id: string, replyId: string) => {
    const send = sends.get(replyId);
    if (send?.id !== id || !ctx.drafts().some((d) => d.id === replyId)) throw S.conflict("approval_not_pending");
    if (!send.approved && known(id).expiresAt <= ctx.now().toISOString()) throw S.conflict("approval_expired");
    return send;
  };

  return {
    listApprovals: async (q: CursorQuery = {}): Promise<Page<C.ApprovalView>> =>
      S.clone(S.paginate(await pending(), q.limit ?? APPROVAL_PAGE_SIZE, q.cursor, badCursor)),
    countApprovals: async (): Promise<C.ApprovalSummary> => ({ pending: (await pending()).length }),
    async getApproval(approvalId: string): Promise<C.ApprovalView> {
      const open = (await pending()).find((a) => a.id === approvalId), status = closed.get(approvalId);
      if (open) return S.clone(open);
      if (!status || ctx.actor().role !== "owner") throw S.notFound();
      return S.clone({ ...known(approvalId), status, standing: status });
    },
    async approveApproval(approvalId: string, opts: WriteOptions): Promise<C.ApproveApprovalResponse> {
      await S.ensureOwner(ctx);
      const approval = known(approvalId), replyId = replyIdOf(approval);
      const answer = (result: C.JsonValue): C.ApproveApprovalResponse => ({
        approval: { actionId: approvalId, result: decided(approvalId, "approved") }, execution: { actionId: approvalId, result },
      });
      if (replyId === null) { await ctx.enrichment.decideEnrichmentProposal(approvalId, "approve", opts); return answer(null); }
      return ctx.idempotent("approval.approve", { approvalId }, opts, () => {
        open(approvalId, replyId).approved = true; // As in the API, the decision stands when the send is then refused.
        const current = ctx.contact(approval.send!.contactId)?.email ?? null;
        if (current !== null && current !== approval.send!.destination) {
          // A-16: the send comes back as a new request for the address the customer has now.
          const next = { id: ctx.newId(), destination: current, at: ctx.now().toISOString() };
          sends.set(replyId, next);
          throw S.conflict("destination_changed", { destination: current, approvalId: next.id });
        }
        return answer(ctx.sendDraft(replyId) as unknown as C.JsonValue);
      });
    },
    async rejectApproval(approvalId: string, opts: WriteOptions): Promise<C.ApprovalRecord> {
      await S.ensureOwner(ctx);
      const replyId = replyIdOf(known(approvalId));
      if (replyId === null) { await ctx.enrichment.decideEnrichmentProposal(approvalId, "reject", opts); return decided(approvalId, "rejected"); }
      return ctx.idempotent("approval.reject", { approvalId }, opts, () => {
        if (open(approvalId, replyId).approved) throw S.conflict("approval_not_pending");
        sends.set(replyId, null);
        return decided(approvalId, "rejected");
      });
    },
  };
}
