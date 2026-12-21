// Session-level dispatch/member helpers kept outside worker-loop.ts so handlers stay cycle-free with edge/session.ts.
import type { ActionResult } from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { only, toJson } from "../edge/dispatch-util.js";
import { directDispatch, type EdgeDependencies } from "../edge/session.js";
import { requireMember } from "../members/access.js";
import { actionCommand } from "./worker-loop.js";

export const dispatchAs = (
  deps: EdgeDependencies, tenantId: string, actorId: string, allowed: readonly string[], actionType: string,
  type: string, id: string, key: string, payload: unknown, cfg?: Readonly<Record<string, unknown>>,
): Promise<ActionResult> => directDispatch(deps, tenantId, actorId, only(...allowed), cfg)(
  actionCommand(tenantId, actionType, type, id, key, toJson(payload)));

export const memberTx = (
  deps: EdgeDependencies, tenantId: string, actorId: string, perm: Parameters<typeof requireMember>[3],
) => <T>(work: (tx: Transaction) => Promise<T>) =>
  deps.db.tenant(tenantId, async (tx) => { await requireMember(tx, tenantId, actorId, perm); return work(tx); });
