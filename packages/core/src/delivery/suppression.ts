// Suppression list writes (delivery.md D-9). Server-built principal only.
import {
  inboundSmsReplySchema, liftSuppressionCommandSchema, recordSuppressionCommandSchema,
  SMS_REPLY_RECORD_ACTION, smsReplyCommandSchema, suppressionResultSchema,
  SUPPRESSION_LIFT_ACTION, SUPPRESSION_RECORD_ACTION, ValidationFailed,
  type ActionCommand, type ActionResult, type DeliveryChannel, type InboundSmsReply,
  type JsonValue, type SuppressionResult, type Target,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import type { z } from "zod";
import type { ActionHandler } from "../actions/dispatch.js";
import { currentTenant } from "../booking/create.js";
import { parseOrFail } from "../crm/rows.js";
import { derivedId } from "../edge/ids.js";

export const suppressionTargetId = (tenantId: string, channel: DeliveryChannel, address: string) =>
  derivedId(tenantId, channel, address, "suppression");

const resolveSuppression = async (tx: Transaction, target: Target): Promise<Target | null> => {
  if (target.type !== "suppression") throw new ValidationFailed("Suppression actions require a suppression target");
  const tenantId = await currentTenant(tx);
  return tenantId && tenantId === target.tenantId ? { tenantId, type: "suppression", id: target.id } : null;
};

const suppressionAction = <S extends z.ZodType<{ payload: { address: string; channel?: DeliveryChannel } }>>(
  schema: S,
  run: (ctx: Parameters<ActionHandler["handle"]>[0], payload: z.infer<S>["payload"]) => Promise<JsonValue>,
): ActionHandler => ({
  resolveTarget: resolveSuppression,
  async handle(ctx) {
    const { payload } = parseOrFail(schema, ctx.command);
    if (ctx.command.target.id !== suppressionTargetId(ctx.binding.tenantId, payload.channel ?? "sms", payload.address))
      throw new ValidationFailed("Target must name the suppressed address");
    return { result: await run(ctx, payload) };
  },
});

export const recordSuppressionHandler = suppressionAction(recordSuppressionCommandSchema, async ({ tx, binding, now }, p) => {
  // Pairs with shared advisory lock in outreach worker send decision (OS-14).
  await tx.query("SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 0))",
    [`suppression:${binding.tenantId}:${p.channel}:${p.address}`]);
  const w = await tx.query(
    `INSERT INTO suppressions (tenant_id, channel, address, reason, source, created_at)
     VALUES ($1,$2::crm_consent_channel,$3,$4,$5,$6)
     ON CONFLICT (tenant_id, channel, address) DO UPDATE SET reason=EXCLUDED.reason, source=EXCLUDED.source
       WHERE suppressions.reason='stop' AND EXCLUDED.reason<>'stop'`,
    [binding.tenantId, p.channel, p.address, p.reason, p.source, now]);
  return { channel: p.channel, suppressed: true, changed: w.rowCount === 1 };
});

export const liftSuppressionHandler = suppressionAction(liftSuppressionCommandSchema, async ({ tx, binding }, p) => {
  const del = await tx.query(
    "DELETE FROM suppressions WHERE tenant_id=$1 AND channel='sms' AND address=$2 AND reason='stop'",
    [binding.tenantId, p.address]);
  const still = (await tx.query(
    "SELECT 1 FROM suppressions WHERE tenant_id=$1 AND channel='sms'::crm_consent_channel AND address=$2",
    [binding.tenantId, p.address])).rowCount === 1;
  return { channel: "sms", suppressed: still, changed: del.rowCount === 1 };
});

/** twilio.md T-8: the action row is the record; replays return its stored result. */
export const recordSmsReplyHandler = suppressionAction(smsReplyCommandSchema, async (_ctx, p) =>
  ({ keyword: p.keyword, reply: p.reply }));

export const suppressionHandlers: Readonly<Record<string, ActionHandler>> = Object.freeze({
  [SUPPRESSION_RECORD_ACTION]: recordSuppressionHandler,
  [SUPPRESSION_LIFT_ACTION]: liftSuppressionHandler,
  [SMS_REPLY_RECORD_ACTION]: recordSmsReplyHandler,
});

interface WriteCtx { readonly dispatch: (c: ActionCommand) => Promise<ActionResult> }
const call = <R>(inS: z.ZodType, outS: z.ZodType<R>) => async (cmd: ActionCommand, ctx: WriteCtx): Promise<R> =>
  parseOrFail(outS, (await ctx.dispatch(parseOrFail(inS, cmd) as ActionCommand)).result);
export const recordSuppression = call<SuppressionResult>(recordSuppressionCommandSchema, suppressionResultSchema);
export const recordSmsReply = call<InboundSmsReply>(smsReplyCommandSchema, inboundSmsReplySchema);
export const liftSuppression = call<SuppressionResult>(liftSuppressionCommandSchema, suppressionResultSchema);

const KEYWORDS: Readonly<Record<string, "stop" | "start" | "help">> = Object.fromEntries([
  ...["stop", "stopall", "unsubscribe", "cancel", "end", "quit", "revoke", "optout"].map((w) => [w, "stop" as const]),
  ...["start", "unstop", "yes"].map((w) => [w, "start" as const]),
  ...["help", "info"].map((w) => [w, "help" as const]),
]);
const EDGE = /^[\s\p{P}]$/u;

export function smsKeyword(body: string): "stop" | "start" | "help" | null {
  let [s, e] = [0, body.length];
  while (s < e && EDGE.test(body[s]!)) s += 1;
  while (e > s && EDGE.test(body[e - 1]!)) e -= 1;
  if (e - s > 64) return null;
  const word = body.slice(s, e).toLowerCase().replace(/[\s-]/g, "");
  return Object.hasOwn(KEYWORDS, word) ? KEYWORDS[word]! : null;
}
