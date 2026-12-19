/**
 * Same-origin check for dashboard routes that spend a session or session token.
 * X-Forwarded-Host is trusted only with DASHBOARD_TRUST_PROXY=1; otherwise Host decides
 * (request.url holds Next's bind address, not the browser's host).
 */
export function requestHost(request: Request, trustProxy: boolean): string {
  const forwarded = trustProxy ? request.headers.get("x-forwarded-host")?.split(",")[0]?.trim() : undefined;
  return forwarded || request.headers.get("host") || new URL(request.url).host;
}

export const isSameOrigin = (req: Request, trustProxy: boolean): boolean => {
  const site = req.headers.get("sec-fetch-site");
  if (site !== null && site !== "same-origin") return false;
  const origin = req.headers.get("origin");
  if (origin === null) return true;
  try { return new URL(origin).host === requestHost(req, trustProxy).toLowerCase(); } catch { return false; }
};
