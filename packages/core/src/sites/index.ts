import {
  activateSiteReleaseCommandSchema, createSiteCommandSchema, publishSiteReleaseCommandSchema,
  siteOutputSchema, siteReleaseOutputSchema,
  type ActionCommand, type ActivateSiteReleaseCommand, type CreateSiteCommand, type PublishSiteReleaseCommand,
} from "@zs/contracts";
import type { z } from "zod";
import { dispatchWith } from "../crm/rows.js";

export { siteHandlers } from "./handlers.js";
export {
  createKindSiteCompiler, plainSiteCompiler, SITE_KINDS, verifyCompiledSite,
  type CompiledSite, type CompiledSiteFile, type SiteBlobReader, type SiteCompileContext,
  type SiteCompiler, type SiteKindCompilers, type VerifiedRelease,
} from "./compiler.js";
export { createBlobReader, noBlobs, putSiteBlob, sniffBlobType, storeReleaseFiles } from "./blobs.js";
export { createMemorySiteStore, type MemorySiteStore } from "./memory-store.js";
export { loadSiteEdgeState, projectSiteEdge, retractHostPointer, syncSiteEdge, type ProjectOptions, type SiteEdgeState } from "./sync.js";
export { attachSiteHost, detachSiteHost, type DetachedHost, type SiteHostInput } from "./hosts.js";
export { findSite, getRelease, getSite, listReleases, listSites } from "./reads.js";

const siteWrite = <Cmd, Out extends z.ZodType>(cmdSchema: z.ZodType, outSchema: Out) =>
  dispatchWith<Cmd, z.infer<Out>>(cmdSchema as z.ZodType<ActionCommand>, outSchema);
export const createSite = siteWrite<CreateSiteCommand, typeof siteOutputSchema>(createSiteCommandSchema, siteOutputSchema);
export const publishSiteRelease = siteWrite<PublishSiteReleaseCommand, typeof siteReleaseOutputSchema>(
  publishSiteReleaseCommandSchema, siteReleaseOutputSchema);
export const activateSiteRelease = siteWrite<ActivateSiteReleaseCommand, typeof siteReleaseOutputSchema>(
  activateSiteReleaseCommandSchema, siteReleaseOutputSchema);
