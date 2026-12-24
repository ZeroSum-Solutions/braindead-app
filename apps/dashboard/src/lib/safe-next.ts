/** Restricts post-sign-in redirects to same-origin absolute URLs, collapsing leading slashes. */
export function safeNextUrl(next: string | null | undefined, origin: string): string {
  let base: URL;
  try { base = new URL(origin); } catch { return "/"; }
  const home = `${base.origin}/`;
  if (!next?.startsWith("/")) return home;
  try {
    const url = new URL(next, base.origin);
    if (url.origin !== base.origin) return home;
    const final = new URL(`${url.origin}${url.pathname.replace(/^[/\\]+/, "/")}${url.search}${url.hash}`);
    return final.origin !== base.origin || /^[/\\]{2}/.test(final.pathname) ? home : final.href;
  } catch {
    return home;
  }
}
/** Back to the same page after signing in, with its query: an alert about one approval must still open that one. */
export function signInHref(pathname: string, search: string): string {
  // Sign-in refuses a longer one.
  const next = pathname.length + search.length <= 512 ? pathname + search : pathname;
  return next === "/" ? "/sign-in" : `/sign-in?next=${encodeURIComponent(next)}`;
}
