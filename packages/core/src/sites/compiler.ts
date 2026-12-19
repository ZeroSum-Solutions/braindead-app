import { createHash } from "node:crypto";
import {
  plainSiteSpecSchema, siteFilesSchema, sitePathSchema, siteReleaseDigest, ValidationFailed,
  type SiteFile, type SiteSpec,
} from "@zs/contracts";
import { validationError } from "../edge/errors.js";

export interface CompiledSiteFile {
  readonly path: string; readonly mediaType: string; readonly bytes: Uint8Array; readonly sha256?: string;
}
export interface CompiledSite { readonly entry: string; readonly files: readonly CompiledSiteFile[]; readonly digest?: string }
export interface SiteBlobReader { read(sha256: string): Promise<Uint8Array> }
export interface SiteCompileContext { readonly blobs: SiteBlobReader }
export interface SiteCompiler { compile(spec: SiteSpec, context: SiteCompileContext): Promise<CompiledSite> }
export interface VerifiedRelease {
  readonly entry: string; readonly digest: string; readonly files: readonly SiteFile[];
  readonly bytes: ReadonlyMap<string, Uint8Array>;
}
export const sha256Hex = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

export async function verifyCompiledSite(compiled: CompiledSite): Promise<VerifiedRelease> {
  const bytes = new Map<string, Uint8Array>(), files: SiteFile[] = [];
  for (const f of compiled.files) {
    const copy = new Uint8Array(f.bytes), digest = sha256Hex(copy);
    if (f.sha256 !== undefined && f.sha256 !== digest) throw new Error(`Compiler reported a wrong SHA-256 for ${f.path}`);
    bytes.set(f.path, copy);
    files.push({ path: f.path, mediaType: f.mediaType, sha256: digest, bytes: copy.byteLength });
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const parsed = siteFilesSchema.safeParse(files);
  if (!parsed.success) throw validationError("The compiled site breaks the release limits", parsed.error.issues);
  const entry = sitePathSchema.safeParse(compiled.entry);
  if (!entry.success || !bytes.has(entry.data)) throw new ValidationFailed("The compiled site has no entry page");
  const digest = await siteReleaseDigest(parsed.data);
  if (compiled.digest !== undefined && compiled.digest !== digest) throw new Error("Compiler reported a wrong release digest");
  return { entry: entry.data, digest, files: parsed.data, bytes };
}
const ESC: Readonly<Record<string, string>> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ESC[c]!);
const encoder = new TextEncoder();
const STYLE = "body{font-family:system-ui,sans-serif;max-width:40rem;margin:0 auto;padding:2rem 1rem;" +
  "line-height:1.5;color:#1f2933}h1{margin-bottom:.25rem}header p{margin-top:0;color:#52606d}section{margin-top:2rem}";
const page = (title: string, body: string) =>
  `<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
  `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">` +
  `<title>${esc(title)}</title><style>${STYLE}</style></head><body>${body}</body></html>\n`;

export const plainSiteCompiler: SiteCompiler = {
  async compile(spec) {
    const parsed = plainSiteSpecSchema.safeParse(spec);
    if (!parsed.success) throw validationError("Invalid site spec", parsed.error.issues);
    const { title, tagline, sections } = parsed.data;
    const header = `<header><h1>${esc(title)}</h1>${tagline ? `<p>${esc(tagline)}</p>` : ""}</header>`;
    const main = sections.map((s) =>
      `<section><h2>${esc(s.heading)}</h2>${s.body.split(/\n{2,}/).map((p) => `<p>${esc(p)}</p>`).join("")}</section>`).join("");
    const html = "text/html; charset=utf-8";
    const missing = `${header}<main><p>This page does not exist.</p><p><a href="/">Home</a></p></main>`;
    return {
      entry: "index.html",
      files: [
        { path: "404.html", mediaType: html, bytes: encoder.encode(page(`Not found · ${title}`, missing)) },
        { path: "index.html", mediaType: html, bytes: encoder.encode(page(title, `${header}<main>${main}</main>`)) },
      ],
    };
  },
};
// hub-access.md H-17: dispatches site compilation by top-level `kind` (untagged -> publisher).
export const SITE_KINDS = Object.freeze(["plain", "linkpage"] as const);
export interface SiteKindCompilers { readonly plain?: SiteCompiler; readonly publisher?: SiteCompiler; readonly linkpage?: SiteCompiler }
const refuseKind = (msg: string, detail: string) => validationError(msg, [{ path: ["spec", "kind"], message: detail }]);
export const createKindSiteCompiler = (compilers: SiteKindCompilers): SiteCompiler => {
  const known = SITE_KINDS.join(", ");
  return {
    async compile(spec: SiteSpec, ctx) {
      const kind = Object.hasOwn(spec, "kind") ? spec.kind : undefined;
      if (kind === undefined) {
        if (!compilers.publisher) throw refuseKind("Invalid site spec", `Required: one of ${known}`);
        return compilers.publisher.compile(spec, ctx);
      }
      if (kind !== "plain" && kind !== "linkpage") throw refuseKind("Unknown site kind", `Must be one of ${known}`);
      const compiler = compilers[kind];
      if (!compiler) throw refuseKind("Invalid site spec", `The ${kind} site kind is not available`);
      return compiler.compile(spec, ctx);
    },
  };
};
