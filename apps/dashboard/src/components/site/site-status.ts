import type { SiteRecord } from "@/lib/api";
import { relativeTime } from "@/lib/utils";

type Tone = "success" | "info" | "warn" | "neutral";
type Edge = "synced" | "pending" | "error" | "loading";
export interface SiteStatusInput {
  published: boolean;
  live: { number: number; createdAt: string } | "loading" | "error";
  edge: Edge;
  open: { inFlight: boolean } | null;
  now: number;
}
export interface SiteStatus {
  badge: { tone: Tone; label: string };
  summary: string;
  note: string | null;
  current: { tone: Tone; label: string };
}

const EDGE_INFO: Record<Edge, { badge: SiteStatus["badge"]; note: string | null; state: (n: number) => string }> = {
  synced: { badge: { tone: "success", label: "Live" }, note: null, state: (n) => `Version ${n} is live.` },
  pending: {
    badge: { tone: "info", label: "Updating" },
    note: "Saved, but your site still shows the previous version.",
    state: (n) => `Your site still shows the previous version. Version ${n} is on its way.`,
  },
  error: {
    badge: { tone: "neutral", label: "Not checked" },
    note: "Could not check whether your site shows the current version.",
    state: (n) => `Version ${n} is published. Your site could not be checked.`,
  },
  loading: { badge: { tone: "neutral", label: "Checking" }, note: null, state: (n) => `Version ${n} is published. Checking your site.` },
};

export const releaseMeta = (release: { createdAt: string }, now: number) =>
  `First published ${relativeTime(release.createdAt, now).toLowerCase()}`;

export function siteStatus({ published, live, edge, open, now }: SiteStatusInput): SiteStatus {
  const shown: Edge = live === "loading" ? "loading" : live === "error" ? "error" : edge;
  const badge: SiteStatus["badge"] = open?.inFlight ? { tone: "info", label: "Publishing" }
    : open ? { tone: "warn", label: "Not confirmed" }
      : !published ? { tone: "warn", label: "Not published" } : EDGE_INFO[shown].badge;
  const current: SiteStatus["current"] = published && shown === "synced"
    ? { tone: "success", label: "Live" } : { tone: "neutral", label: "Current" };
  const note = published ? EDGE_INFO[edge].note : null;
  if (!published) {
    const summary = open?.inFlight ? "Your first page is on its way."
      : open ? "Your first publish got no answer. Open Edit site to finish it." : "Write your first page and publish it.";
    return { badge, summary, note, current };
  }
  if (typeof live === "string") {
    return { badge, summary: live === "loading" ? "Loading the current version." : "Could not load the current version.", note, current };
  }
  const then = open?.inFlight ? " Your changes are on their way."
    : open ? " Your last publish got no answer. Open Edit site to finish it."
      : edge === "synced" ? ` ${releaseMeta(live, now)}.` : "";
  return { badge, summary: `${EDGE_INFO[edge].state(live.number)}${then}`, note, current };
}

/** Synchronous callback guard; `lib/single-flight.ts` is Promise-based with microtask release. */
export function singleFlight() {
  let busy = false;
  return {
    run(start: (done: () => void) => void): boolean {
      if (busy) return false;
      busy = true;
      start(() => { busy = false; });
      return true;
    },
  };
}

/** Keeps the cached list on the newer pointer version after a publish or rollback. */
export const withSite = (list: SiteRecord[] | undefined, site: SiteRecord): SiteRecord[] | undefined =>
  list?.map((item) => (item.id === site.id && item.pointerVersion < site.pointerVersion ? site : item));
