// Connections C-31, C-33: a drafted reply to "where is my order". The order goes only to the matched address (`assertOrderReplyAddress`).
import {
  APPROVAL_DEFAULT_MINUTES, Conflict, MAX_REPLY_LENGTH, NotFound, ORDER_REPLY_DRAFT_ACTION, TenantDenied, ValidationFailed,
  draftOrderReplyCommandSchema, draftOrderReplyOutputSchema, draftOrderReplyRequestSchema, type ActionCommand, type ActionResult, type Fact,
  type OrderStatus, type Permission, type ShopifyOrderLookupResponse,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import type { DispatchConfig } from "../actions/dispatch.js";
import { planGate } from "../billing/plan-gate.js";
import { readClock } from "../booking/slots.js";
import { readCompanyFacts } from "../business/facts.js";
import { pgErrCode, qFirst, qHit } from "../common.js";
import { actionHandler, createTarget, idInUse, rowOwned } from "../crm/rows.js";
import { keyedEnvelope, parseInput, parseKey } from "../edge/dispatch-util.js";
import { ConnectionsRefused } from "../edge/errors.js";
import { derivedId, orderReplyApprovalId } from "../edge/ids.js";
import type { EdgeDependencies } from "../edge/session.js";
import { SEND_REPLY_ACTION, currentEmail, requireEmail } from "../inbox/replies.js";
import { timestampToMicros } from "../reads/cursor.js";
import { runCharges } from "./limits.js";
import { chargeLimiter, tryConnector, withDeadline } from "./shared.js";

export const ORDER_REPLY_SUBJECT = "About your order", ORDER_REPLY_SUMMARY = `Send the reply "${ORDER_REPLY_SUBJECT}"`;
const NOT_MATCHED_TEXT = "We could not match that order number to this email address, so we cannot share any order details here."
  + " Please check the number in your order confirmation, and write to us from the email address you used to place the order.";
const MORE_TEXT = "There may be more to this order than this email shows. Write to us if something is missing.";
const PROGRESS: Readonly<Record<OrderStatus["progress"], string>> = Object.freeze({
  not_shipped: "It has not shipped yet.", preparing: "We are getting it ready to ship.", part_shipped: "Part of it has shipped.",
  shipped: "It has shipped.", on_hold: "It is on hold for now.", scheduled: "It is scheduled to ship later.",
  no_shipping_needed: "Nothing in it needs to be shipped.", unknown: "We cannot see a shipping status for it here.",
});
// Beside its shipments the order's own status is only about the part that is in none of them, so the two never disagree.
const REST: Readonly<Record<OrderStatus["progress"], string | null>> = Object.freeze({
  not_shipped: "Part of it has not shipped yet.", preparing: "Part of it is not ready to ship yet.",
  part_shipped: "Part of it has not shipped yet.", on_hold: "Part of it is on hold for now.",
  scheduled: "Part of it is scheduled to ship later.", shipped: null, no_shipping_needed: null, unknown: null,
});
const SHIPMENT: Readonly<Record<OrderStatus["shipments"][number]["status"], string>> = Object.freeze({
  preparing: "being prepared", shipped: "shipped", in_transit: "on its way", out_for_delivery: "out for delivery",
  ready_for_pickup: "ready for you to pick up", picked_up: "picked up", delivery_attempted: "the carrier tried to deliver it",
  delayed: "delayed", delivered: "delivered", problem: "the carrier reports a problem", unknown: "status not available",
});
function longDate(iso: string, timeZone: string | null): string {
  const format = (zone: string) =>
    new Intl.DateTimeFormat("en-US", { timeZone: zone, year: "numeric", month: "long", day: "numeric" }).format(new Date(iso));
  try { return format(timeZone ?? "UTC"); } catch { return format("UTC"); }
}
/** C-33: fixed wording. Nothing the customer wrote is in it, and an unmatched reply says nothing about any order. */
export function orderReplyBody(order: OrderStatus | null, business: string, timeZone: string | null): string {
  const close = `\n\n${[...(business.replace(/\s+/g, " ").trim() || "The team")].slice(0, 120).join("")}`;
  if (order === null) return `Hello,\n\n${NOT_MATCHED_TEXT}${close}`;
  const state = order.cancelled ? "This order was cancelled." : (order.shipments.length === 0 ? PROGRESS : REST)[order.progress];
  let body = `Hello,\n\nHere is what we have for your order ${order.name}, placed on ${longDate(order.placedAt, timeZone)}.`
    + (state === null ? "" : `\n\n${state}`);
  const room = MAX_REPLY_LENGTH - close.length - MORE_TEXT.length - 2;
  let more = order.truncated;
  for (const [i, s] of order.shipments.entries()) {
    const parcels = s.parcels.map((p) => [
      [p.carrier, p.trackingNumber && `tracking number ${p.trackingNumber}`].filter(Boolean).join(", "),
      p.trackingUrl && `Track it: ${p.trackingUrl}`].filter(Boolean).join("\n")).filter(Boolean);
    // Each of several parcels under its own number, so a link is never read as the one of the number above it.
    const lines = parcels.length < 2 ? parcels.map((p) => `\n${p}`) : parcels.map((p, j) => `\n\nParcel ${j + 1}:\n${p}`);
    // Whole shipments only: a cut link or number would be wrong.
    const next = `${body}\n\nShipment ${i + 1}: ${SHIPMENT[s.status]}.${lines.join("")}`;
    if (next.length > room) { more = true; break; }
    body = next;
  }
  return `${body}${more ? `\n\n${MORE_TEXT}` : ""}${close}`;
}

type Answered = Extract<ShopifyOrderLookupResponse, { outcome: "matched" | "not_matched" }>;
/** Handed over in the dispatch config, never in the payload: the action row keeps no order data (C-33). */
interface OrderReplyCheck { readonly replyEmail: string; readonly answer: Answered; readonly store: StoreMark | undefined }
/** The store as it was before it was asked. `customers/redact` moves the mark (C-34), so an answer from before it is not written after it. */
interface StoreMark { readonly id: string; readonly mark: string }
const storeMark = (tx: Transaction, t: string, lock = "") => qFirst<StoreMark>(tx, `SELECT id, ${timestampToMicros("updated_at")} AS mark FROM connections
  WHERE tenant_id=$1 AND tier='native' AND toolkit='shopify' AND status='active'${lock}`, [t]);
const checked = (check: OrderReplyCheck): DispatchConfig => ({ orderReplyCheck: check });
const checkOf = (config: DispatchConfig): OrderReplyCheck => {
  const check = config["orderReplyCheck"] as OrderReplyCheck | undefined;
  if (!check) throw new ValidationFailed("An order reply is drafted only after an order lookup");
  return check;
};

const valueOf = <T>(fact: Fact<T>): T | null => (fact.status === "known" ? fact.value : null);

export const draftOrderReplyHandler = actionHandler(
  createTarget("inbox_replies", "inbox_reply", "reply", "An order reply needs an inbox_reply target"), draftOrderReplyCommandSchema,
  async ({ tx, command, binding: { tenantId: t, actorId }, clock, config, payload: p }) => {
    const { replyEmail, answer, store } = checkOf(config), order = answer.outcome === "matched" ? answer : null;
    // The connection first: nothing that holds a connection's lock may wait for a draft that holds the contact's.
    const current = order ? await storeMark(tx, t, " FOR SHARE") : undefined;
    if (order && current?.id !== order.connectionId) throw new Conflict("The store is no longer connected", { reason: "store_not_connected" });
    if (order && (store?.id !== current!.id || store.mark !== current!.mark))
      throw new Conflict("The store changed during the lookup", { reason: "concurrent_update" });
    if (!(await rowOwned(tx, "SELECT 1 FROM crm_contacts WHERE tenant_id=$1 AND id=$2 FOR UPDATE", [t, p.contactId])))
      throw new TenantDenied("Contact is not owned by this tenant");
    // The worker compared this address. If it is no longer the customer's, the answer is about someone else.
    if ((await currentEmail(tx, t, p.contactId)) !== replyEmail)
      throw new Conflict("The customer's address changed during the lookup", { reason: "concurrent_update" });
    const { name, timeZone } = await readCompanyFacts(tx, t); // The one read of the business (business-profile.md BP-21).
    const text = orderReplyBody(order?.order ?? null, valueOf(name) ?? "", valueOf(timeZone));
    const now = clock();
    // A matched reply's first proposal has an ID made from the reply: that row is the address lock.
    const approvalId = order ? orderReplyApprovalId(t, p.replyId) : derivedId(t, command.idempotencyKey, "approval-record");
    try {
      await tx.query("INSERT INTO inbox_replies (tenant_id,id,contact_id,channel,subject,body,drafted_by,created_at)"
        + " VALUES ($1,$2,$3,'email',$4,$5,$6,$7)",
      [t, p.replyId, p.contactId, ORDER_REPLY_SUBJECT, text, actorId, now]);
    } catch (e) { if (pgErrCode(e) === "23505") throw idInUse("reply"); throw e; }
    await tx.query(
      `INSERT INTO approvals (tenant_id,id,action_type,target_type,target_id,payload,summary,requested_by,requested_at,expires_at)
       VALUES ($1,$2,$3,'inbox_reply',$4,$5,$6,$7,$8,$9)`,
      [t, approvalId, SEND_REPLY_ACTION, p.replyId, JSON.stringify({ replyId: p.replyId, destination: replyEmail }),
        ORDER_REPLY_SUMMARY, actorId, now, new Date(now.getTime() + APPROVAL_DEFAULT_MINUTES * 60_000)]);
    return {
      result: { replyId: p.replyId, approvalId, matched: order !== null, connectionId: order?.connectionId ?? null, orderId: order?.orderId ?? null },
      event: { type: ORDER_REPLY_DRAFT_ACTION, payload: { replyId: p.replyId, approvalId, contactId: p.contactId, matched: order !== null } },
    };
  });

const REFUSALS = {
  not_connected: ["No store is connected", "store_not_connected"], needs_reconnect: ["The store must be connected again", "store_needs_reconnect"],
  permission_denied: ["The store does not let us read who placed an order", "order_access_denied"],
} as const;
/** C-33: the lookup happens between two transactions, never inside one; a retry with the same key asks nobody. */
export function createOrderReplyDraft(host: {
  readonly deps: EdgeDependencies; readonly tenantId: string;
  readonly runWith: (config: DispatchConfig) => (command: ActionCommand) => Promise<ActionResult>;
  readonly read: <T>(p: Permission, work: (tx: Transaction) => Promise<T>) => Promise<T>;
}) {
  const { deps, tenantId, runWith, read } = host;
  return async (body: unknown, key: unknown, signal?: AbortSignal) => {
    const req = parseInput(draftOrderReplyRequestSchema, body), { id, ...rest } = keyedEnvelope(tenantId, parseKey(key), "inbox_reply");
    const finish = async (config: DispatchConfig) => parseInput(draftOrderReplyOutputSchema,
      await runWith(config)({ actionType: ORDER_REPLY_DRAFT_ACTION, ...rest, payload: { replyId: id, ...req } }), "result");
    const first = await read("inbox.drafts", async (tx) => {
      if (await qHit(tx, "SELECT 1 FROM actions WHERE tenant_id=$1 AND idempotency_key=$2", [tenantId, rest.idempotencyKey])) return "replay";
      // Off is checked before anything is charged: a switched-off feature must not use up the business's limit.
      if (!deps.connections?.orderReplies || !deps.connections.shopify) throw new NotFound();
      if (!(await rowOwned(tx, "SELECT 1 FROM crm_contacts WHERE tenant_id=$1 AND id=$2", [tenantId, req.contactId])))
        throw new TenantDenied("Contact is not owned by this tenant");
      // The dispatcher checks the plan again. Here it saves a read of the store for a draft that cannot be written.
      await planGate(tx, tenantId, ORDER_REPLY_DRAFT_ACTION, new Date(readClock(deps.clock)));
      return { replyEmail: await requireEmail(tx, tenantId, req.contactId), store: await storeMark(tx, tenantId) };
    });
    if (first === "replay") return finish({});
    const { replyEmail, store } = first;
    const { limiter, shopify } = deps.connections!;
    await chargeLimiter(limiter, runCharges(tenantId), signal);
    const answer = await tryConnector(shopify!.orderLookup({ tenantId, orderNumber: req.orderNumber, replyEmail }, withDeadline(signal)));
    if (answer.outcome === "matched" || answer.outcome === "not_matched") return finish(checked({ replyEmail, answer, store }));
    if (answer.outcome === "off") throw new NotFound();
    if (answer.outcome === "rate_limited") throw new ConnectionsRefused("rate_limited", 10);
    if (answer.outcome === "busy" || answer.outcome === "unavailable") throw new ConnectionsRefused("unavailable");
    const [message, reason] = REFUSALS[answer.outcome];
    throw new Conflict(message, { reason });
  };
}
