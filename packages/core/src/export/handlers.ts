// data-export.md EX-4, EX-5, EX-8: the export's start. The result is copied to the outbox, so it holds counts and instants only.
import * as C from "@zs/contracts";
import type { ActionHandler } from "../actions/dispatch.js";
import { actionHandler, countRows, lockKey, tenantVisible } from "../crm/rows.js";
import { requireMember } from "../members/access.js";
import { countExportRows } from "./reads.js";

const DAY_MS = 86_400_000, MINUTE_MS = 60_000;
export const exportExpiry = (startedAt: Date) => new Date(startedAt.getTime() + C.EXPORT_TTL_MINUTES * MINUTE_MS);
const startExportHandler = actionHandler(
  async (tx, t) => {
    if (t.type !== C.EXPORT_TARGET) throw new C.ValidationFailed("An export requires a tenant target");
    return t.id === t.tenantId && await tenantVisible(tx, t.tenantId) ? { tenantId: t.tenantId, type: C.EXPORT_TARGET, id: t.id } : null;
  },
  C.startExportCommandSchema,
  async ({ tx, binding, clock }) => {
    // EX-5: checked here too, so no other principal or permissive dispatch can start one.
    await requireMember(tx, binding.tenantId, binding.actorId, "export");
    // EX-8: the last lock of the transaction, so the count sees every earlier start; the clock is read after the wait.
    await lockKey(tx, `tenant-export:${binding.tenantId}`);
    const now = clock();
    const used = await countRows(tx, "SELECT count(*) AS n FROM actions WHERE tenant_id=$1 AND action_type=$2 AND created_at>$3",
      [binding.tenantId, C.EXPORT_START_ACTION, new Date(now.getTime() - DAY_MS)]);
    if (used >= C.EXPORT_DAILY_LIMIT) throw new C.Conflict("The daily export limit is reached", { reason: "export_limit" });
    const result: C.ExportStart = {
      startedAt: now.toISOString(), expiresAt: exportExpiry(now).toISOString(), rows: await countExportRows(tx, binding.tenantId, now),
    };
    return { result: { ...result, rows: { ...result.rows } } };
  });
export const exportHandlers: Readonly<Record<string, ActionHandler>> = Object.freeze({ [C.EXPORT_START_ACTION]: startExportHandler });
