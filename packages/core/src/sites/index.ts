import {
  activateSiteReleaseCommandSchema, createSiteCommandSchema, publishSiteReleaseCommandSchema,
  siteOutputSchema, siteReleaseOutputSchema,
  type ActionCommand, type ActionResult, type ActivateSiteReleaseCommand,
  type CreateSiteCommand, type PublishSiteReleaseCommand, type SiteOutput, type SiteReleaseOutput,
} from "@zs/contracts";
import type { z } from "zod";
import { parseOrFail } from "../crm/rows.js";

export { siteHandlers } from "./handlers.js";
export {
  plainSiteCompiler, verifyCompiledSite,
  type CompiledSite, type CompiledSiteFile, type SiteBlobReader,
  type SiteCompileContext, type SiteCompiler, type VerifiedRelease,
} from "./compiler.js";
export { createBlobReader, noBlobs, putSiteBlob, sniffBlobType } from "./blobs.js";
export { createKindSiteCompiler, SITE_KINDS, type SiteKindCompilers } from "./kinds.js";
export { createMemorySiteStore, type MemorySiteStore } from "./memory-store.js";
export { storeReleaseFiles } from "./publish.js";
export { loadSiteEdgeState, projectSiteEdge, retractHostPointer, syncSiteEdge, type ProjectOptions, type SiteEdgeState } from "./sync.js";
export { attachSiteHost, detachSiteHost, type DetachedHost, type SiteHostInput } from "./hosts.js";
export { findSite, getRelease, getSite, listReleases, listSites } from "./reads.js";

interface SiteWriteContext { readonly dispatch: (command: ActionCommand) => Promise<ActionResult> }
const siteWrite = <Cmd, Out extends z.ZodType>(cmdSchema: z.ZodType, outSchema: Out) =>
  async (command: Cmd, ctx: SiteWriteContext): Promise<z.infer<Out>> =>
    parseOrFail(outSchema, await ctx.dispatch(parseOrFail(cmdSchema, command) as ActionCommand));

export const createSite = siteWrite<CreateSiteCommand, typeof siteOutputSchema>(createSiteCommandSchema, siteOutputSchema);
export const publishSiteRelease = siteWrite<PublishSiteReleaseCommand, typeof siteReleaseOutputSchema>(
  publishSiteReleaseCommandSchema, siteReleaseOutputSchema,
);
export const activateSiteRelease = siteWrite<ActivateSiteReleaseCommand, typeof siteReleaseOutputSchema>(
  activateSiteReleaseCommandSchema, siteReleaseOutputSchema,
);
