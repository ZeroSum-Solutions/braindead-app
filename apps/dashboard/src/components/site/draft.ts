import type { SiteSpec } from "@/lib/api";

export interface Draft { title: string; tagline: string; sections: { key: number; heading: string; body: string }[] }
export const MAX_SECTIONS = 20;
export const LIMITS = { title: 120, tagline: 200, heading: 120, body: 2000 } as const;
/** Matches `MAX_BODY_BYTES` in api-proxy.ts and the API (64 KiB). */
export const MAX_REQUEST_BYTES = 64 * 1024;
const encoder = new TextEncoder();
let nextKey = 1;
export const newSectionKey = () => nextKey++;

/** At most `max` UTF-16 units without splitting a surrogate pair. */
export function cut(text: string, max: number): string {
  const short = text.trim().slice(0, max);
  return (/[\ud800-\udbff]$/.test(short) ? short.slice(0, -1) : short).trim();
}

export function draftFrom(spec: SiteSpec | undefined, fallbackTitle: string): Draft {
  const plain = spec?.kind === "plain" ? spec : undefined;
  const raw = Array.isArray(plain?.sections) ? plain.sections : [];
  return {
    title: typeof plain?.title === "string" ? plain.title : cut(fallbackTitle, LIMITS.title),
    tagline: typeof plain?.tagline === "string" ? plain.tagline : "",
    sections: raw.flatMap((s) => {
      if (!s || typeof s !== "object" || Array.isArray(s)) return [];
      const { heading, body } = s as Record<string, unknown>;
      return typeof heading === "string" && typeof body === "string" ? [{ key: nextKey++, heading, body }] : [];
    }),
  };
}

export function specFrom(draft: Draft): SiteSpec {
  const tagline = draft.tagline.trim();
  return {
    kind: "plain", title: draft.title.trim(), ...(tagline ? { tagline } : {}),
    sections: draft.sections.map((s) => ({ heading: s.heading.trim(), body: s.body.trim() })),
  };
}

export function draftProblem(draft: Draft, baseline: string | null): string | null {
  const title = draft.title.trim();
  const checks: [boolean, string][] = [
    [!title, "Add a site title first."],
    [title.length > LIMITS.title, `Shorten the site title to ${LIMITS.title} characters.`],
    [draft.tagline.trim().length > LIMITS.tagline, `Shorten the tagline to ${LIMITS.tagline} characters.`],
    [draft.sections.some((s) => !s.heading.trim() || !s.body.trim()), "Each section needs a heading and some text."],
    [draft.sections.some((s) => s.heading.trim().length > LIMITS.heading), `Shorten each section heading to ${LIMITS.heading} characters.`],
    [draft.sections.some((s) => s.body.trim().length > LIMITS.body),
      `Shorten each section's text to ${LIMITS.body.toLocaleString("en-US")} characters.`],
  ];
  const hit = checks.find(([bad]) => bad);
  if (hit) return hit[1];
  // Multi-byte UTF-8 text can exceed the 64 KiB body cap even when every UTF-16 limit passes.
  const bytes = encoder.encode(JSON.stringify({ spec: specFrom(draft), expectedCurrentReleaseId: baseline })).byteLength;
  return bytes > MAX_REQUEST_BYTES
    ? "This page holds more text than one publish can carry. Shorten or remove a section. " +
      "Accented letters and other scripts take more room than plain letters." : null;
}
