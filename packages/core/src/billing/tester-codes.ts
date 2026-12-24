// Tester codes (plans.md PL-29): one invited owner gives their own new company TESTER_GRANT with no card.
import { createHash } from "node:crypto";
import {
  Conflict, NotFound, redeemTesterCodeCommandSchema, TESTER_CODE_REDEEM_ACTION, TESTER_GRANT, ValidationFailed,
} from "@zs/contracts";
import type { ActionHandler } from "../actions/dispatch.js";
import { currentTenant } from "../booking/create.js";
import { parseOrFail } from "../crm/rows.js";
import { one } from "./shared.js";

/** Takes the 16 characters testerCodeSchema returns. */
export const testerCodeHash = (code: string) => createHash("sha256").update(code, "utf8").digest("hex");
/** Tries for one tenant, right or wrong. */
export const TESTER_CODE_TRIES = Object.freeze({ limit: 10, windowMs: 3_600_000 });
/** Only the redeem route sets it, so nothing can run the action past the route's limit. */
export type TesterCodeDispatchConfig = { readonly testerCodes?: true };

const REFUSALS: Readonly<Record<string, readonly [reason: string, message: string]>> = {
  already_redeemed: ["tester_code_used", "The business already used a tester code"],
  not_free: ["plan_not_free", "A tester code is for a business on the Free plan"],
  checkout_open: ["checkout_open", "A checkout is still open; finish it or wait until it ends"],
  invalid: ["tester_code_invalid", "This tester code does not work for this account"],
};
const redeemHandler: ActionHandler<TesterCodeDispatchConfig> = {
  async resolveTarget(tx, target) {
    if (target.type !== "tenant_plan") throw new ValidationFailed("Redeeming a tester code requires a tenant_plan target");
    const tenantId = await currentTenant(tx);
    return tenantId && tenantId === target.tenantId && tenantId === target.id ? { tenantId, type: target.type, id: tenantId } : null;
  },
  async handle({ tx, command, binding, now, config }) {
    const { payload } = parseOrFail(redeemTesterCodeCommandSchema, command);
    if (config.testerCodes !== true) throw new NotFound();
    // The database function decides everything and does the whole write; the dispatcher took the plan lock before `now`.
    const r = (await one<{ outcome: string; granted_until: Date | null }>(tx,
      "SELECT outcome, granted_until FROM public.redeem_tester_code($1,$2,$3,$4)",
      [binding.tenantId, binding.actorId, payload.codeHash, now]))!;
    if (r.outcome === "granted") return { result: { plan: TESTER_GRANT.plan, grantedUntil: r.granted_until!.toISOString() } };
    const [reason, message] = REFUSALS[r.outcome]!;
    throw new Conflict(message, { reason });
  },
};
export const testerCodeHandlers: Readonly<Record<string, ActionHandler>> = Object.freeze({
  [TESTER_CODE_REDEEM_ACTION]: redeemHandler as ActionHandler,
});
