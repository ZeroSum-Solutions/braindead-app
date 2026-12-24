// BT-5: pure read-only request policy checked before every browser request.
import { canonicalOrigin, type BrowserStopReason } from "@zs/contracts";

export type BrowserResourceType = "document" | "script" | "style" | "image" | "font" | "xhr" | "fetch" | "form" | "other";
const ASSET_TYPES: readonly BrowserResourceType[] = ["script", "style", "image", "font"];

export interface BrowserPolicyTarget {
  readonly allowedOrigins: readonly string[]; readonly allowedPaths: readonly string[];
  readonly assetPaths: readonly string[]; readonly signInPath: string;
}
export interface BrowserRequest { readonly method: string; readonly url: string; readonly resourceType: BrowserResourceType }
export type PolicyVerdict =
  | { readonly allow: true; readonly kind: "page" | "asset" | "sign_in" }
  | { readonly allow: false; readonly reason: Extract<BrowserStopReason, "origin_denied" | "write_refused"> };

export function underPrefix(path: string, prefix: string): boolean {
  const base = prefix.endsWith("/") ? prefix.slice(0, -1) : prefix;
  return path === base || path === `${base}/` || path.startsWith(`${base}/`);
}

/** BT-9: what an event keeps of an address. A step and its bill count more than the address, so one that cannot be stored is left out. */
export function eventLocation(raw: string): { origin: string; path: string } | null {
  try {
    const url = new URL(raw), web = url.protocol === "https:" || url.protocol === "http:";
    return web && url.origin.length <= 200 ? { origin: url.origin, path: url.pathname.slice(0, 500) } : null;
  } catch { return null; }
}

/** One policy per run attempt: allows sign-in POST once; rejects encoded separators, userinfo, and writes. */
export function createRequestPolicy(target: BrowserPolicyTarget) {
  let signInUsed = false;
  const origins = new Set(target.allowedOrigins.map(canonicalOrigin).filter((o): o is string => o !== null));
  return {
    check(req: BrowserRequest): PolicyVerdict {
      let url: URL;
      try { url = new URL(req.url); } catch { return { allow: false, reason: "origin_denied" }; }
      if ((url.protocol !== "https:" && url.protocol !== "http:") || !origins.has(url.origin))
        return { allow: false, reason: "origin_denied" };
      if (/%2f|%5c|\\/i.test(url.pathname) || url.username !== "" || url.password !== "")
        return { allow: false, reason: "write_refused" };
      const path = url.pathname;
      const method = req.method.toUpperCase();
      if (method === "POST" && !signInUsed && path === target.signInPath && (req.resourceType === "form" || req.resourceType === "document")) {
        signInUsed = true;
        return { allow: true, kind: "sign_in" };
      }
      if (method !== "GET" && method !== "HEAD") return { allow: false, reason: "write_refused" };
      if (target.allowedPaths.some((p) => underPrefix(path, p)) || path === target.signInPath) return { allow: true, kind: "page" };
      if (ASSET_TYPES.includes(req.resourceType) && target.assetPaths.some((p) => underPrefix(path, p))) return { allow: true, kind: "asset" };
      return { allow: false, reason: "write_refused" };
    },
  };
}
export type RequestPolicy = ReturnType<typeof createRequestPolicy>;
