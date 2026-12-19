// Hosted booking page and widget assets (public-intake.md P-14, BS-10).
import { existsSync, readFileSync } from "node:fs";

const STATIC_DIRS = [new URL("./static/", import.meta.url), new URL("../../static/", import.meta.url)];
const read = (name: string) =>
  readFileSync(new URL(name, STATIC_DIRS.find((d) => existsSync(new URL(name, d))) ?? STATIC_DIRS[1]!), "utf8");

export const BOOKING_PAGE_CSP = [
  "default-src 'none'", "script-src 'self'", "style-src 'self'", "connect-src 'self'",
  "img-src 'self' data:", "form-action 'none'", "base-uri 'none'", "frame-ancestors *",
].join("; ");
export const MANAGE_PAGE_CSP = BOOKING_PAGE_CSP.replace("frame-ancestors *", "frame-ancestors 'none'");

export function bookerAssets() {
  const common = { "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" };
  return {
    pageHtml: read("book.html"), missingHtml: read("missing.html"),
    bookerJs: read("booker.js"), bookerCss: read("booker.css"),
    embedJs: read("embed.js"), manageHtml: read("manage.html"), manageJs: read("manage.js"),
    manageHeaders: { ...common, "Content-Security-Policy": MANAGE_PAGE_CSP, "Cache-Control": "no-store", "X-Robots-Tag": "noindex" },
    pageHeaders: { ...common, "Content-Security-Policy": BOOKING_PAGE_CSP, "Cache-Control": "no-store" },
    scriptHeaders: { ...common, "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "public, max-age=300" },
    styleHeaders: { ...common, "Content-Type": "text/css; charset=utf-8", "Cache-Control": "public, max-age=300" },
  };
}
