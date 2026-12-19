// hub-access.md H-17: dispatches site compilation by top-level `kind` (untagged -> publisher).
import type { SiteSpec } from "@zs/contracts";
import { validationError } from "../edge/errors.js";
import type { SiteCompiler } from "./compiler.js";

export const SITE_KINDS = Object.freeze(["plain", "linkpage"] as const);
export interface SiteKindCompilers { readonly plain?: SiteCompiler; readonly publisher?: SiteCompiler; readonly linkpage?: SiteCompiler }
const refuse = (msg: string, detail: string) => validationError(msg, [{ path: ["spec", "kind"], message: detail }]);

export const createKindSiteCompiler = (compilers: SiteKindCompilers): SiteCompiler => {
  const known = SITE_KINDS.join(", ");
  return {
    async compile(spec: SiteSpec, ctx) {
      const kind = Object.hasOwn(spec, "kind") ? spec.kind : undefined;
      if (kind === undefined) {
        if (!compilers.publisher) throw refuse("Invalid site spec", `Required: one of ${known}`);
        return compilers.publisher.compile(spec, ctx);
      }
      if (kind !== "plain" && kind !== "linkpage") throw refuse("Unknown site kind", `Must be one of ${known}`);
      const compiler = compilers[kind];
      if (!compiler) throw refuse("Invalid site spec", `The ${kind} site kind is not available`);
      return compiler.compile(spec, ctx);
    },
  };
};
