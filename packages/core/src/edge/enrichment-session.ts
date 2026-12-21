// Member-facing enrichment edge (enrichment.md E-4, E-6, E-7, E-17).
import * as C from "@zs/contracts";
import { readClock } from "../booking/slots.js";
import type { EnrichmentConfigInput } from "../enrichment/config.js";
import {
  ENRICHMENT_BLOCK_ACTION, ENRICHMENT_REQUEST_ACTION, ENRICHMENT_UNBLOCK_ACTION, REGION_ATTEST_ACTION,
} from "../enrichment/handlers.js";
import { getContactEnrichment, getEnrichmentRequest, listEnrichmentProposals } from "../enrichment/reads.js";
import { requireMember } from "../members/access.js";
import { mustFind, parseId, parseInput, parseKey, parsePrincipal, serviceActor, writeWith } from "./dispatch-util.js";
import { derivedId } from "./ids.js";
import { directDispatch, memberAuthorize, type EdgeDependencies, type Principal } from "./session.js";

/** E-5: worker actor for filing enrichment approvals (no member, no permission). */
export const enrichmentActorId = serviceActor("enrichment");
export function createEnrichmentSession(
  deps: EdgeDependencies, principal: Principal, enrichment: EnrichmentConfigInput | undefined,
) {
  const { tenantId, actorId } = parsePrincipal(principal), now = () => new Date(readClock(deps.clock));
  const write = writeWith(directDispatch(deps, tenantId, actorId, memberAuthorize(tenantId, actorId),
    enrichment ? { enrichment } : {}), tenantId);
  /** E-17: reads require `enrich` or `customers`. */
  const readE = <T>(work: Parameters<typeof deps.db.tenant<T>>[1]) => deps.db.tenant(tenantId, async (tx) => {
    const a = await requireMember(tx, tenantId, actorId, null);
    if (!C.roleCan(a.role, "enrich") && !C.roleCan(a.role, "customers")) throw new C.TenantDenied();
    return work(tx);
  });
  const contactAct = (action: string) => (rawId: unknown, key: unknown) => {
    const id = parseId(rawId, "contact ID");
    return write(key, action, "contact", id, { contactId: id }, C.profileOutputSchema);
  };
  return {
    requestEnrichment(body: unknown, key: unknown) {
      const req = parseInput(C.createEnrichmentRequestSchema, body), k = parseKey(key);
      const requestId = derivedId(tenantId, k, C.ENRICHMENT_REQUEST_TARGET);
      return write(k, ENRICHMENT_REQUEST_ACTION, C.ENRICHMENT_REQUEST_TARGET, requestId,
        { requestId, op: req.op, contactId: req.contactId }, C.enrichmentRequestOutputSchema);
    },
    getRequest: async (rawId: unknown) => parseInput(C.enrichmentRequestRecordSchema,
      mustFind(await readE((tx) => getEnrichmentRequest(tx, tenantId, parseId(rawId, "request ID")))), "result"),
    getContactEnrichment: async (rawId: unknown) => parseInput(C.contactEnrichmentSchema,
      mustFind(await readE((tx) => getContactEnrichment(tx, tenantId, parseId(rawId, "contact ID"), now()))), "result"),
    listProposals: async () => parseInput(C.enrichmentProposalListSchema,
      { items: await readE((tx) => listEnrichmentProposals(tx, tenantId, actorId, now())) }, "result"),
    block: (rawId: unknown, body: unknown, key: unknown) => {
      const id = parseId(rawId, "contact ID"), { reason } = parseInput(C.blockEnrichmentRequestSchema, body);
      return write(key, ENRICHMENT_BLOCK_ACTION, "contact", id, { contactId: id, reason }, C.profileOutputSchema);
    },
    unblock: contactAct(ENRICHMENT_UNBLOCK_ACTION), attestRegion: contactAct(REGION_ATTEST_ACTION),
  };
}
export type EnrichmentSession = ReturnType<typeof createEnrichmentSession>;
