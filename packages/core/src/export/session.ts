// data-export.md EX-4..EX-6: member edge of the owner export. Mounted by the HTTP API only; no MCP tool or automation reaches it.
import * as C from "@zs/contracts";
import { readClock } from "../booking/slots.js";
import { qFirst } from "../common.js";
import { mustFind, parseId, parseInput, parsePrincipal, writeWith } from "../edge/dispatch-util.js";
import { memberDispatch, type EdgeDependencies, type Principal } from "../edge/session.js";
import { requireMember } from "../members/access.js";
import { exportExpiry } from "./handlers.js";
import { readExportPage } from "./reads.js";

export function createExportSession(deps: EdgeDependencies, principal: Principal) {
  const { tenantId, actorId } = parsePrincipal(principal), write = writeWith(memberDispatch(deps, principal), tenantId);
  return {
    start: (key: unknown) => write(key, C.EXPORT_START_ACTION, C.EXPORT_TARGET, tenantId, {}, C.exportStartOutputSchema),
    async readFile(rawId: unknown, rawFile: unknown, rawQuery: unknown): Promise<C.ExportPage> {
      const id = parseId(rawId, "export ID"), file = parseInput(C.exportFileSchema, rawFile, "export file");
      const { after = null } = parseInput(C.exportPageQuerySchema, rawQuery, "query");
      return deps.db.tenant(tenantId, async (tx) => {
        // Holds the membership lock to the end of the read, so a demotion waits for this page and stops the next.
        await requireMember(tx, tenantId, actorId, "export");
        const { created_at: until } = mustFind(await qFirst<{ created_at: Date }>(tx,
          "SELECT created_at FROM actions WHERE tenant_id=$1 AND id=$2 AND actor_id=$3 AND action_type=$4",
          [tenantId, id, actorId, C.EXPORT_START_ACTION]));
        const now = new Date(readClock(deps.clock));
        if (now >= exportExpiry(until)) throw new C.Conflict("The export has expired", { reason: "export_expired" });
        return readExportPage(tx, tenantId, file, { after, until }, now);
      });
    },
  };
}
export type ExportSession = ReturnType<typeof createExportSession>;
