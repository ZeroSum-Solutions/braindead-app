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
