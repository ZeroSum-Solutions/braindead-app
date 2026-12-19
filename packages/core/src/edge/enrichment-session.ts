// Member-facing enrichment edge (enrichment.md E-4, E-6, E-7, E-17).
import * as C from "@zs/contracts";
import { readClock } from "../booking/slots.js";
import type { EnrichmentConfigInput } from "../enrichment/config.js";
import {
  ENRICHMENT_BLOCK_ACTION, ENRICHMENT_REQUEST_ACTION, ENRICHMENT_UNBLOCK_ACTION, REGION_ATTEST_ACTION,
} from "../enrichment/handlers.js";
import { getContactEnrichment, getEnrichmentRequest, listEnrichmentProposals } from "../enrichment/reads.js";
import { requireMember } from "../members/access.js";
import { directCommand, mustFind, parsePrincipal, toJson } from "./dispatch-util.js";
import { derivedId } from "./ids.js";
import { directDispatch, memberAuthorize, parseInput, type EdgeDependencies, type Principal } from "./session.js";

/** E-5: worker actor for filing enrichment approvals (no member, no permission). */
export const enrichmentActorId = (tenantId: string): string => derivedId(tenantId, "enrichment", "actor");
export function createEnrichmentSession(
  deps: EdgeDependencies, principal: Principal, enrichment: EnrichmentConfigInput | undefined,
) {
  const { tenantId, actorId } = parsePrincipal(principal), now = () => new Date(readClock(deps.clock));
  const run = directDispatch(deps, tenantId, actorId, memberAuthorize(tenantId, actorId), enrichment ? { enrichment } : {});
  const idOf = (raw: unknown, what: string) => parseInput(C.uuidSchema, raw, what);
  const write = async <T>(
    rawKey: unknown, action: string, type: string, id: string, payload: unknown, schema: Parameters<typeof parseInput<T>>[0],
  ) => parseInput(schema, await run(directCommand(
    tenantId, parseInput(C.idempotencyKeySchema, rawKey, "Idempotency-Key"), action, type, id, toJson(payload))), "result");
  /** E-17: reads require `enrich` or `customers`. */
  const readE = <T>(work: Parameters<typeof deps.db.tenant<T>>[1]) => deps.db.tenant(tenantId, async (tx) => {
    const a = await requireMember(tx, tenantId, actorId, null);
    if (!C.roleCan(a.role, "enrich") && !C.roleCan(a.role, "customers")) throw new C.TenantDenied();
    return work(tx);
  });
  return {
    async requestEnrichment(body: unknown, key: unknown) {
      const req = parseInput(C.createEnrichmentRequestSchema, body);
      const k = parseInput(C.idempotencyKeySchema, key, "Idempotency-Key");
      const requestId = derivedId(tenantId, k, C.ENRICHMENT_REQUEST_TARGET);
      return write(k, ENRICHMENT_REQUEST_ACTION, C.ENRICHMENT_REQUEST_TARGET, requestId,
        { requestId, op: req.op, contactId: req.contactId }, C.enrichmentRequestOutputSchema);
    },
    getRequest: async (rawId: unknown) => {
      const id = idOf(rawId, "request ID");
      return parseInput(C.enrichmentRequestRecordSchema,
        mustFind(await readE((tx) => getEnrichmentRequest(tx, tenantId, id))), "result");
    },
    getContactEnrichment: async (rawId: unknown) => {
      const id = idOf(rawId, "contact ID");
      return parseInput(C.contactEnrichmentSchema,
        mustFind(await readE((tx) => getContactEnrichment(tx, tenantId, id, now()))), "result");
    },
    listProposals: async () => parseInput(C.enrichmentProposalListSchema,
      { items: await readE((tx) => listEnrichmentProposals(tx, tenantId, actorId, now())) }, "result"),
    block: (rawId: unknown, body: unknown, key: unknown) => {
      const id = idOf(rawId, "contact ID"), { reason } = parseInput(C.blockEnrichmentRequestSchema, body);
      return write(key, ENRICHMENT_BLOCK_ACTION, "contact", id, { contactId: id, reason }, C.profileOutputSchema);
    },
    unblock: (rawId: unknown, key: unknown) => {
      const id = idOf(rawId, "contact ID");
      return write(key, ENRICHMENT_UNBLOCK_ACTION, "contact", id, { contactId: id }, C.profileOutputSchema);
    },
    attestRegion: (rawId: unknown, key: unknown) => {
      const id = idOf(rawId, "contact ID");
      return write(key, REGION_ATTEST_ACTION, "contact", id, { contactId: id }, C.profileOutputSchema);
    },
  };
}
export type EnrichmentSession = ReturnType<typeof createEnrichmentSession>;
