// BP-6, BP-7, BP-9, BP-13, BP-14, BP-18..BP-21: the business profile update action.
import {
  BUSINESS_PROFILE_TARGET, ValidationFailed, updateBusinessProfileCommandSchema, type JsonValue, type Target,
} from "@zs/contracts";
import type { ActionHandler } from "../actions/dispatch.js";
import { asObj } from "../common.js";
import { clockInstant, parseOrFail, tenantVisible } from "../crm/rows.js";
import { validationError } from "../edge/errors.js";
import { requireMember } from "../members/access.js";
import { zoneKnown } from "../setup/handlers.js";
import { expectRevision, lockProfile, saveProfile } from "./profile.js";

export const UPDATE_BUSINESS_ACTION = "business.profile.update";
export const updateBusinessHandler: ActionHandler = {
  async resolveTarget(tx, t: Target) {
    if (t.type !== BUSINESS_PROFILE_TARGET) throw new ValidationFailed("Business profile actions require a business_profile target");
    return t.id === t.tenantId && await tenantVisible(tx, t.tenantId)
      ? { tenantId: t.tenantId, type: BUSINESS_PROFILE_TARGET, id: t.id } : null;
  },
  // BP-13, BP-14, BP-21: backfill defaults when replaying pre-extension results.
  upgradeStoredResult: async (_tx, res) => {
    const obj = asObj(res);
    return obj ? { description: null, services: [], hours: null, tone: null, policies: [], factMarks: {}, ...obj } as JsonValue : res;
  },
  async handle({ tx, command, binding, now }) {
    const access = await requireMember(tx, binding.tenantId, binding.actorId, "business");
    const { payload } = parseOrFail(updateBusinessProfileCommandSchema, command);
    const { changes, expectedRevision } = payload, at = clockInstant(now);
    const cur = await lockProfile(tx, binding.tenantId);
    expectRevision(cur, expectedRevision);
    if (typeof changes.timeZone === "string" && !(await zoneKnown(tx, changes.timeZone, true)))
      throw validationError("Unknown time zone", [{ path: ["changes", "timeZone"], message: "Expected UTC or an IANA time zone name" }]);
    const saved = await saveProfile(tx, {
      tenantId: binding.tenantId, actorId: binding.actorId, memberId: access.memberId, at, cur, changes });
    return { result: JSON.parse(JSON.stringify(saved)) as JsonValue };
  },
};
export const businessHandlers: Readonly<Record<string, ActionHandler>> = Object.freeze({ [UPDATE_BUSINESS_ACTION]: updateBusinessHandler });
