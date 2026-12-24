// Connections C-34: finds and erases the order data that drafted order replies left in the hub. Runs as the service role.
import { MESSAGE_SEND_REQUESTED, ORDER_REPLY_DRAFT_ACTION, contactEmailInputSchema } from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { asObj, qAll } from "../common.js";
import { ORDER_REPLY_SUMMARY } from "../connections/order-replies.js";
import { serviceActor } from "../edge/dispatch-util.js";
import { SEND_REPLY_ACTION } from "../inbox/replies.js";

export const ERASED = "[erased]";
const eraserActor = serviceActor("shopify-order-erasure");
const js = (v: unknown) => JSON.stringify(v);
const NOTE = "The store asked us to erase this order";
// Words that people type about a reply and its proposals. Each goes whole: it can name the order in any way.
const TYPED: ReadonlySet<string | null> = new Set(["body", "note", "decisionNote", "revokeNote"]);
/** Blanks what was typed, and every other string that holds the reply's text, at any depth. A proposal gets its ordinary summary. */
const blank = (value: unknown, text: string, key: string | null = null): unknown => {
  if (typeof value === "string") return key === "summary" ? ORDER_REPLY_SUMMARY : TYPED.has(key) || value.includes(text) ? ERASED : value;
  if (Array.isArray(value)) return value.map((v) => blank(v, text, key));
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, blank(v, text, k)]));
};
/** For rows that no role may change this way: each goes and comes back changed. Answers with the rows as they were. */
async function rewrite<T extends object>(tx: Transaction, table: "approvals" | "inbox_replies", where: string, params: readonly unknown[], change: (row: T) => object) {
  const rows = (await qAll<{ row: T }>(tx, `DELETE FROM ${table} WHERE tenant_id=$1 AND ${where} RETURNING to_jsonb(${table}) AS row`, [...params])).map((r) => r.row);
  await tx.query(`INSERT INTO ${table} SELECT * FROM jsonb_populate_recordset(NULL::${table}, $1::jsonb)`, [js(rows.map((r) => ({ ...r, ...change(r) })))]);
  return rows;
}
const UUID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g;
/** Whether a key names the order. Letters alone turn up inside any word (`A` in `approval:`), so such a number must stand by itself. */
const names = (key: string, r: { orderId: string; number: string }) => {
  const text = key.toLowerCase().replace(UUID, ""), number = r.number.replace(/^#/, "").toLowerCase();
  return text.includes(r.orderId) || (/[0-9]/.test(number) ? text.includes(number) : new RegExp(`(?<![a-z0-9])${number}(?![a-z0-9])`).test(text));
};

/** Whose orders a privacy webhook is about: these orders, and any order whose reply goes to this address. */
export interface OrderCustomer { readonly orderIds: readonly string[]; readonly email: string | null }
/** The store's connections, and which customer: null is every order of the store. */
export interface OrderScope {
  readonly connections: readonly { readonly tenant_id: string; readonly id: string }[]; readonly customer: OrderCustomer | null;
}
interface HeldReply { readonly id: string; readonly draft: string; readonly orderId: string; readonly number: string }
/** Order replies whose order data is still here, by tenant. An erased one names no connection any more. */
export async function heldOrderReplies(tx: Transaction, { connections, customer }: OrderScope) {
  // The draft's proposal is bound to the buyer's address for good (C-33).
  const rows = await qAll<HeldReply & { tenant_id: string }>(tx,
    `SELECT a.tenant_id, a.id AS draft, a.result->>'replyId' AS id, a.result->>'orderId' AS "orderId", a.payload->>'orderNumber' AS number
       FROM unnest($1::uuid[], $2::text[]) AS c(tenant_id, id)
       JOIN actions a ON a.tenant_id=c.tenant_id AND a.action_type=$3 AND a.result->>'connectionId'=c.id
       LEFT JOIN approvals p ON p.tenant_id=a.tenant_id AND p.id=(a.result->>'approvalId')::uuid
      WHERE $4::text[] IS NULL OR a.result->>'orderId'=ANY($4) OR p.payload->>'destination'=$5 ORDER BY a.tenant_id, a.id`,
    [connections.map((c) => c.tenant_id), connections.map((c) => c.id), ORDER_REPLY_DRAFT_ACTION, customer?.orderIds ?? null, customer?.email ?? null]);
  return [...new Set(connections.map((c) => c.tenant_id))].map((tenantId) => ({ tenantId, replies: rows.filter((r) => r.tenant_id === tenantId) }));
}

/** C-34: what was erased, by tenant. The caller holds the connections' locks and records the webhook in the same transaction. */
export async function eraseOrderReplies(tx: Transaction, scope: OrderScope, now: Date) {
  const held = (await heldOrderReplies(tx, scope)).filter((h) => h.replies.length > 0);
  for (const { tenantId: t, replies } of held) {
    const ids = replies.map((r) => r.id);
    // Lock order everywhere: approval, event, delivery, reply. Whoever decides, sends or proposes now commits first and is then found
    // below; nobody can start after this (a new proposal reads the first one's row under a lock, approvals/handlers.ts). A proposal that
    // was committed while this waited is not in the list it read, so it reads again until it has locked them all.
    for (let before = -1, locked = 0; locked !== before;) {
      before = locked;
      locked = (await tx.query("SELECT 1 FROM approvals WHERE tenant_id=$1 AND target_type='inbox_reply' AND target_id=ANY($2::uuid[]) ORDER BY id FOR UPDATE", [t, ids])).rows.length;
    }
    // The worker reads the approval before every attempt (delivery.md D-6), so no later one sends.
    await tx.query(
      `UPDATE approvals SET status='revoked', revoked_by=$3, revoked_at=$4, revoke_note=$5
        WHERE tenant_id=$1 AND target_type='inbox_reply' AND target_id=ANY($2::uuid[]) AND status IN ('pending','approved')`,
      [t, ids, eraserActor(t), now, NOTE]);
    // Only a send's payload is the server's own (approvals.md A-16). Any other proposal keeps what the caller sent, whatever that is.
    await rewrite<{ action_type: string; target_id: string; decision_note: string | null; revoke_note: string | null }>(tx, "approvals",
      `target_type='inbox_reply' AND target_id=ANY($2::uuid[]) AND (summary<>$3 OR decision_note IS NOT NULL OR revoke_note<>$4 OR action_type<>$5)`,
      [t, ids, ORDER_REPLY_SUMMARY, NOTE, SEND_REPLY_ACTION],
      (r) => ({ summary: ORDER_REPLY_SUMMARY, decision_note: r.decision_note && ERASED, revoke_note: r.revoke_note === NOTE ? NOTE : r.revoke_note && ERASED,
        ...(r.action_type === SEND_REPLY_ACTION ? {} : { payload: { replyId: r.target_id } }) }));
    // An event not taken in yet never will be; one being taken in commits its delivery before this returns.
    await tx.query(
      `UPDATE outbox SET processed_at=coalesce(processed_at,$4), payload=payload || $5::jsonb
        WHERE tenant_id=$1 AND event_type=$2 AND payload->>'messageId'=ANY($3)`, [t, MESSAGE_SEND_REQUESTED, ids, now, js({ body: ERASED })]);
    const taken = await qAll<{ id: string }>(tx,
      `UPDATE message_deliveries SET body=$3, updated_at=$4, request=CASE WHEN request IS NULL THEN NULL ELSE $5::json END
        WHERE tenant_id=$1 AND message_id=ANY($2::uuid[]) RETURNING message_id AS id`, [t, ids, ERASED, now, js({ subject: null, text: ERASED, headers: {} })]);
    // No role may change a reply's text (inbox-home.md I-4), so its row comes back without it, its history as it was.
    // One that is still open, or that no delivery will settle any more, ends here: `[erased]` is never approved or sent.
    const end = (r: { id: string; status: string }) => r.status === "draft" ? { status: "discarded", discarded_by: eraserActor(t), discarded_at: now }
      : r.status === "approved" && !taken.some((d) => d.id === r.id) ? { status: "failed", settled_at: now } : {};
    const rows = await rewrite<{ id: string; body: string; status: string }>(tx, "inbox_replies", "id=ANY($2::uuid[])", [t, ids],
      (r) => ({ body: ERASED, ...end(r) }));

    const texts = new Map(rows.map((r) => [r.id, r.body])), textOf = (reply: string) => texts.get(reply) ?? ERASED, byReply = new Map(replies.map((r) => [r.id, r]));
    const actions = await qAll<{ id: string; type: string; reply: string; key: string; payload: { action?: object }; result: { actionType?: string } }>(tx,
      `SELECT x.id, x.action_type AS type, r.reply, x.idempotency_key AS key, x.payload, x.result
         FROM (SELECT i AS target, i AS reply FROM unnest($2::text[]) i UNION
           SELECT id::text, target_id::text FROM approvals WHERE tenant_id=$1 AND target_type='inbox_reply' AND target_id=ANY($2::uuid[])) r
         JOIN actions x ON x.tenant_id=$1 AND x.target->>'id'=r.target`, [t, ids]);
    const clean = actions.map((a) => {
      const r = byReply.get(a.reply)!, text = textOf(a.reply);
      // What a caller proposed is as they sent it: in the request, and for anything but a send also in every answer about the proposal.
      const sent = a.type === "approval.request" ? { ...a.payload, action: { ...a.payload.action, payload: { replyId: a.reply } } } : a.payload;
      const payload = blank(sent, text) as object;
      const answer = a.type.startsWith("approval.") && a.result.actionType !== SEND_REPLY_ACTION ? { ...a.result, payload: { replyId: a.reply } } : a.result;
      return { id: a.id, key: names(a.key, r) ? `redacted:${a.id}` : a.key, payload: a.id === r.draft ? { ...payload, orderNumber: ERASED } : payload,
        result: a.id === r.draft ? { ...a.result, connectionId: null, orderId: null } : blank(answer, text) };
    });
    await tx.query(`UPDATE actions a SET idempotency_key=x.key, payload=x.payload, result=x.result
        FROM jsonb_to_recordset($2::jsonb) AS x(id uuid, key text, payload jsonb, result jsonb) WHERE a.tenant_id=$1 AND a.id=x.id`, [t, js(clean)]);
    const replyOf = new Map(actions.map((a) => [a.id, a.reply]));
    const events = await qAll<{ id: string; action_id: string; payload: unknown }>(tx,
      "SELECT id, action_id, payload FROM outbox WHERE tenant_id=$1 AND action_id=ANY($2::uuid[])", [t, actions.map((a) => a.id)]);
    await tx.query(`UPDATE outbox o SET payload=x.payload FROM jsonb_to_recordset($2::jsonb) AS x(id uuid, payload jsonb) WHERE o.tenant_id=$1 AND o.id=x.id`,
      [t, js(events.map((e) => ({ id: e.id, payload: blank(e.payload, textOf(replyOf.get(e.action_id)!)) })))]);
  }
  return held;
}

const ORDER_ID = /^(?:gid:\/\/shopify\/Order\/)?([0-9]{1,20})$/;
/** Who a Shopify privacy webhook is about, and how many entries of its order list could not be read (a missing list is one). */
export function webhookCustomer(body: Record<string, unknown>, field: "orders_to_redact" | "orders_requested"): OrderCustomer & { readonly unread: number } {
  const list = body[field], email = contactEmailInputSchema.safeParse(asObj(body["customer"])?.["email"]);
  const ids = (Array.isArray(list) ? list : [null]).map((v) => (typeof v === "number" || typeof v === "string" ? ORDER_ID.exec(String(v))?.[1] : undefined));
  const orderIds = ids.filter((v) => v !== undefined);
  return { orderIds, email: email.success ? email.data : null, unread: ids.length - orderIds.length };
}
