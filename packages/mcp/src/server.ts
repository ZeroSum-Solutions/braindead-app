// Thin stdio MCP adapter over @zs/core (member token auth ONLY; never automation tokens).
import { McpServer, type ToolCallback } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolRequestSchema, ErrorCode, McpError, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  archiveStageRequestSchema, cancelBookingRequestSchema, createBookingRequestSchema, createDealRequestSchema,
  createOutreachCampaignRequestSchema, createStageRequestSchema, draftReplyRequestSchema, idempotencyKeySchema,
  importOutreachProspectsRequestSchema, killFollowUpRequestSchema, listApprovalsQuerySchema, listBookingsQuerySchema,
  listContactsQuerySchema, listDealsQuerySchema, listFollowUpRunsQuerySchema, listSourcesQuerySchema,
  listThreadsQuerySchema, moveDealStageRequestSchema, observeSourceRequestSchema, renameStageRequestSchema,
  reorderStagesRequestSchema, requestApprovalRequestSchema, resultsQuerySchema, setBookingOutcomeRequestSchema,
  setDealDetailsRequestSchema, slotsQuerySchema, threadIdSchema, upsertContactRequestSchema, uuidSchema,
} from "@zs/contracts";
import {
  authenticate, createOutreachSession, mapError, parseInput,
  type EdgeDependencies, type Session, type SessionCheck, type TokenVerifier,
} from "@zs/core";

export type AccessTokenSource = string | (() => string | Promise<string>);
export interface McpDependencies extends EdgeDependencies {
  readonly verifier: TokenVerifier; readonly sessionCheck: SessionCheck;
  readonly accessToken: AccessTokenSource; readonly name?: string; readonly version?: string;
}
type ToolOutput = Record<string, unknown>;
type Annotations = typeof write | typeof read;
type ToolSpec = readonly [string, string, z.ZodObject, Annotations, (args: Record<string, unknown>, s: Session) => Promise<ToolOutput>];
type SessionMethod = { [K in keyof Session]: Session[K] extends (...args: never[]) => Promise<ToolOutput> ? K : never }[keyof Session];
type ReadMethod = { [K in keyof Session]: Session[K] extends (arg: never) => Promise<ToolOutput> ? K : never }[keyof Session];
type Outreach = ReturnType<typeof createOutreachSession>;

const write = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const destructive = { ...write, destructiveHint: true };
const read = { readOnlyHint: true, openWorldHint: false };
const empty = z.strictObject({});
const idObj = (k: string) => z.strictObject({ [k]: uuidSchema });
// Zod 4 .extend() preserves object-level refinements (e.g. upsert_contact email-or-phone) and strictness.
const keyed = (s: z.ZodObject, extra: z.ZodRawShape = {}) => s.extend({ idempotencyKey: idempotencyKeySchema, ...extra });
const keyOnly = (k: string) => z.strictObject({ idempotencyKey: idempotencyKeySchema, [k]: uuidSchema });
const toolResult = (value: ToolOutput, isError = false): CallToolResult => ({
  ...(isError ? { isError } : {}), content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value,
});
const splitKey = ({ idempotencyKey, ...rest }: Record<string, unknown>) => [idempotencyKey as string, rest] as const;

export function createMcpServer(deps: McpDependencies): McpServer {
  const edge: EdgeDependencies = { db: deps.db, clock: deps.clock, generateId: deps.generateId, ...(deps.outreach ? { outreach: deps.outreach } : {}) };
  const token = deps.accessToken;
  const auth = async () => authenticate(edge, deps.verifier, deps.sessionCheck, typeof token === "string" ? token : await token());
  const server = new McpServer({ name: deps.name ?? "zs-business", version: deps.version ?? "0.0.0" });
  const calls = new Map<string, (args: unknown) => Promise<CallToolResult>>();

  const w = (n: string, d: string, s: z.ZodObject, fn: (k: string, b: Record<string, unknown>, s: Session) => Promise<ToolOutput>, a: Annotations = write): ToolSpec =>
    [n, d, s, a, (args, sess) => { const [k, b] = splitKey(args); return fn(k, b, sess); }];
  const wm = (n: string, d: string, s: z.ZodObject, m: SessionMethod): ToolSpec =>
    w(n, d, keyed(s), (k, b, sess) => (sess[m] as (body: unknown, key: string) => Promise<ToolOutput>)(b, k));
  const wid = (n: string, d: string, idKey: string, s: z.ZodObject, m: SessionMethod, a: Annotations = write): ToolSpec =>
    w(n, d, keyed(s, { [idKey]: uuidSchema }), (k, b, sess) => {
      const { [idKey]: id, ...rest } = b;
      return (sess[m] as (id: string, body: unknown, key: string) => Promise<ToolOutput>)(id as string, rest, k);
    }, a);
  const rm = (n: string, d: string, s: z.ZodObject, m: ReadMethod): ToolSpec =>
    [n, d, s, read, (args, sess) => (sess[m] as (q: unknown) => Promise<ToolOutput>)(args)];
  const rid = (n: string, d: string, idKey: string, m: ReadMethod, s: z.ZodObject = idObj(idKey)): ToolSpec =>
    [n, d, s, read, (args, sess) => (sess[m] as (id: string) => Promise<ToolOutput>)(args[idKey] as string)];

  const specs: ToolSpec[] = [
    wm("create_booking", "Book a slot on a booking resource. Fails with Conflict if the slot is taken. Reuse the idempotencyKey to retry safely.", createBookingRequestSchema, "createBooking"),
    wid("cancel_booking", "Cancel a booking and free its slot. The customer gets a cancellation email unless notifyCustomer is false. A booking that already ended cannot be cancelled. Reuse the idempotencyKey to retry safely.", "bookingId", cancelBookingRequestSchema, "cancelBooking", destructive),
    wid("set_booking_outcome", "Mark a booking that has started as completed (the customer came) or no_show (they did not). Review requests go only to completed bookings. A mark can be replaced by the other value but not cleared; a booking that has not started or is cancelled is refused. Reuse the idempotencyKey to retry safely.", "bookingId", setBookingOutcomeRequestSchema, "setBookingOutcome"),
    wm("upsert_contact", "Create a contact, or return the existing one that has the same email or phone.", upsertContactRequestSchema, "upsertContact"),
    wm("create_deal", "Create a deal for a contact in a pipeline stage.", createDealRequestSchema, "createDeal"),
    wid("move_deal_stage", "Move a deal to another stage of its pipeline. expectedRevision must match the deal's current revision.", "dealId", moveDealStageRequestSchema, "moveDealStage"),
    wid("set_deal_details", "Set a deal's value (minor units with an ISO 4217 currency, or null) and lead source (or null). expectedRevision must match the deal's current revision.", "dealId", setDealDetailsRequestSchema, "setDealDetails"),
    wid("create_stage", "Add a stage at the end of a pipeline (name up to 100 characters; outcome open, won or lost, default open). A pipeline holds at most 30 live stages. Answers with the whole pipeline.", "pipelineId", createStageRequestSchema, "createStage"),
    wid("rename_stage", "Rename a live stage. Two live stages of one pipeline cannot share a name. Answers with the whole pipeline.", "stageId", renameStageRequestSchema, "renameStage"),
    wid("reorder_stages", "Set the order of a pipeline's live stages: stageIds lists every live stage once, first to last. If the pipeline changed meanwhile the call fails with stage_set_changed; read list_pipelines and retry.", "pipelineId", reorderStagesRequestSchema, "reorderStages"),
    wid("archive_stage", "Archive a stage: it leaves the board and takes no new deals, and it can be restored. A stage that holds deals needs moveDealsTo (another live stage of the pipeline), and the deals move with it. The last live stage cannot be archived.", "stageId", archiveStageRequestSchema, "archiveStage"),
    w("restore_stage", "Bring an archived stage back, at the end of its pipeline.", keyOnly("stageId"), (k, b, s) => s.restoreStage(b.stageId as string, k)),
    wm("draft_reply", "Draft an email reply to a customer (contactId, body, optional one-line subject; without one the server writes \"Message from <business name>\"). Nothing is sent: the draft waits as a pending approval (inbox.reply.send) until an owner approves it in the dashboard or API.", draftReplyRequestSchema, "draftReply"),
    w("discard_reply", "Discard a drafted reply that has not been approved; its pending approval is withdrawn where you may.", keyOnly("replyId"), (k, b, s) => s.discardReply(b.replyId as string, {}, k)),
    wm("request_approval", "Propose one exact action (actionType, target, payload) for an owner to approve. It does not run now: an owner must approve it before it runs, and it expires after expiresInMinutes (default 7 days). Returns the pending approval.", requestApprovalRequestSchema, "requestApproval"),
    wm("observe_source", "Record where a fact about a contact, deal, booking, resource or intake item came from, and how long it stays fresh. An observation older than the stored one is not applied.", observeSourceRequestSchema, "observeSource"),
    wm("stop_followup_agent", "Stop the inquiry follow-up agent for this business at once (optional note). No new drafts are written until an owner resumes it.", killFollowUpRequestSchema, "killFollowUp"),
    // IE-33: list_threads/get_thread omit includeEmail on MCP.
    rm("list_threads", "List inbox threads (one per customer, plus website requests not yet linked to one), latest activity first.", listThreadsQuerySchema, "listThreads"),
    rid("get_thread", "Read one inbox thread (c_<contactId> or v_<intakeItemId>) with its requests and replies, oldest first.", "threadId", "getThread", z.strictObject({ threadId: threadIdSchema })),
    rm("home_results", "Leads, bookings and won revenue by source, this week so far against the same span of last week, in an IANA zone. Owners only.", resultsQuerySchema, "homeResults"),
    rm("list_contacts", "List contacts, newest first or by name; optionally only those matching a search (name, email or phone) or a list of IDs.", listContactsQuerySchema, "listContacts"),
    rid("get_contact", "Read one contact with its marketing consent.", "contactId", "getContact"),
    rm("list_deals", "List deals, most recently updated first; optionally one pipeline or one contact.", listDealsQuerySchema, "listDeals"),
    ["list_pipelines", "List pipelines with their ordered stages.", empty, read, async (_a, s) => ({ items: await s.listPipelines() })],
    rm("list_bookings", "List bookings by start time; optionally one resource, and only those overlapping [from, to).", listBookingsQuerySchema, "listBookings"),
    ["list_resources", "List bookable resources (calendars).", empty, read, async (_a, s) => ({ items: await s.listResources() })],
    rm("find_slots", "Find free slots on a resource between two UTC instants (at most 31 days).", slotsQuerySchema, "findSlots"),
    rm("list_approvals", "List approvals, newest first; optionally only one status (pending leaves out expired requests, which can no longer be decided). Owners see every approval, other members the ones they requested.", listApprovalsQuerySchema, "listApprovals"),
    rid("get_approval", "Read one approval with its standing (pending, approved, rejected, revoked or expired), the customer it concerns, who asked and, once run, the action it ran.", "approvalId", "getApproval"),
    rm("list_sources", "List the source records of one subject (contact, deal, booking, booking_resource or intake_item), each with whether it is still fresh.", listSourcesQuerySchema, "listSources"),
    ["get_followup_agent", "Read the inquiry follow-up agent's settings, whether it is stopped (per business or globally) and why it cannot draft now.", empty, read, (_a, s) => s.getFollowUpStatus()],
    rm("list_followup_runs", "List the follow-up agent's runs, newest first, with how many inquiries each drafted or skipped.", listFollowUpRunsQuerySchema, "listFollowUpRuns"),
    rid("get_followup_run", "Read one follow-up agent run with every decision it made: the drafted reply and its pending approval, or why it skipped.", "runId", "getFollowUpRun"),
  ];
  // OS-22: outreach tools require OUTREACH_TENANTS; no approve tool exists.
  if (deps.outreach) {
    const out = (s: Session): Outreach => createOutreachSession(edge, s.principal);
    specs.push(
      w("create_outreach_campaign", "Create a draft cold-email campaign: 1 to 5 steps, a sending window and the mailboxes to send from. Nothing sends until an owner approves its activation.", keyed(createOutreachCampaignRequestSchema), (k, b, s) => out(s).createCampaign(b as never, k)),
      w("import_outreach_prospects", "Add prospects to a draft or paused campaign. The answer lists each rejected row and why.", keyed(importOutreachProspectsRequestSchema, { campaignId: uuidSchema }), (k, { campaignId, ...b }, s) => out(s).importProspects(campaignId as string, b as never, k)),
      w("request_outreach_activation", "Ask an owner to approve starting a campaign. Returns the pending approvalId; it does not start anything.", keyOnly("campaignId"), (k, b, s) => out(s).requestActivation(b.campaignId as string, k)),
      w("pause_outreach_campaign", "Stop a campaign from sending at once. Only an owner can start it again.", keyOnly("campaignId"), (k, b, s) => out(s).pauseCampaign(b.campaignId as string, k)),
      w("stop_outreach_prospect", "Stop one prospect: no further steps are sent to them.", keyOnly("prospectId"), (k, b, s) => out(s).stopProspect(b.prospectId as string, k)),
      ["list_outreach_campaigns", "List outreach campaigns, newest first.", empty, read, (_a, s) => out(s).listCampaigns()],
      ["get_outreach_campaign", "Read one campaign: its settings, steps, prospect counts by status and today's sends per mailbox.", idObj("campaignId"), read, (a, s) => out(s).getCampaign(a.campaignId as string)],
    );
  }
  for (const [name, description, inputSchema, annotations, run] of specs) {
    const call = async (args: unknown) => {
      try {
        const session = await auth();
        return toolResult(await run(parseInput(inputSchema, args ?? {}, `arguments for ${name}`) as Record<string, unknown>, session));
      } catch (error) { return toolResult(mapError(error).body, true); }
    };
    server.registerTool(name, { description, inputSchema, annotations }, ((args: unknown) => call(args)) as ToolCallback<z.ZodObject>);
    calls.set(name, call);
  }
  server.server.setRequestHandler(CallToolRequestSchema, (request) => {
    const call = calls.get(request.params.name);
    if (!call) throw new McpError(ErrorCode.InvalidParams, `Tool ${request.params.name} not found`);
    return call(request.params.arguments);
  });
  return server;
}
