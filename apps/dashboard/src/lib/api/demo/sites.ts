/** In-memory sites for the demo: immutable numbered releases, stale-release conflicts, idempotent writes. */
import * as C from "@zs/contracts";
import { newId as defaultNewId } from "../../id";
import type { WriteOptions } from "../types";
import * as S from "./shared";

export interface DemoSiteControls {
  rollBackElsewhere(): void; setSiteEdgeDown(down: boolean): void; delayNextSiteWrite(ms: number): void; loseNextSiteAnswer(): void;
}
export const DEMO_SITE_ID = "5b0c7d2e-41a6-4f3b-9c55-8e2f6a1d3b70", DEMO_SITE_HOST = "haldenrowe.example";
const OWNER_ID = "0f7d5a3c-2b1e-4c9d-8a6f-3e5b7c9d1a20", encoder = new TextEncoder();
const esc = (t: string) => t.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
function plainPage(spec: ReturnType<typeof C.plainSiteSpecSchema.parse>): string {
  const header = `<header><h1>${esc(spec.title)}</h1>${spec.tagline ? `<p>${esc(spec.tagline)}</p>` : ""}</header>`;
  const main = spec.sections.map((s) =>
    `<section><h2>${esc(s.heading)}</h2>${s.body.split(/\n{2,}/).map((p) => `<p>${esc(p)}</p>`).join("")}</section>`).join("");
  return `<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">`
    + `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">`
    + `<title>${esc(spec.title)}</title><style>body{font-family:system-ui,sans-serif;max-width:40rem;margin:0 auto;`
    + `padding:2rem 1rem;line-height:1.5;color:#1f2933}h1{margin-bottom:.25rem}header p{margin-top:0;color:#52606d}`
    + `section{margin-top:2rem}</style></head><body>${header}<main>${main}</main></body></html>\n`;
}
async function compile(spec: C.SiteSpec): Promise<C.SitePreview> {
  const parsed = S.parseWith(C.plainSiteSpecSchema, spec), html = plainPage(parsed);
  const nf = plainPage({ ...parsed, title: `Not found · ${parsed.title}`, sections: [] });
  const file = async (path: string, body: string): Promise<C.SiteFile> => ({
    path, mediaType: "text/html; charset=utf-8", sha256: await S.sha256Hex(encoder.encode(body)), bytes: encoder.encode(body).byteLength,
  });
  const files = [await file("404.html", nf), await file("index.html", html)];
  const digest = await S.sha256Hex(encoder.encode(files.map((f) => `${f.path}\u0000${f.sha256}\n`).join("")));
  return { entry: "index.html", digest, files, entryHtml: html };
}
const SEED_SPECS: C.SiteSpec[] = [
  { kind: "plain", title: "Halden & Rowe", tagline: "Fine jewelry from our Hudson Street workshop",
    sections: [{ heading: "Engagement", body: "Rings drawn for one person." }] },
  { kind: "plain", title: "Halden & Rowe", tagline: "Fine jewelry, made in our Hudson Street workshop", sections: [
    { heading: "Engagement", body: "Start with a stone or a sketch. We guide you through design, casting and setting." },
    { heading: "Bespoke", body: "Signets, pendants and pieces that carry a family story." },
    { heading: "Repairs", body: "Book a ten-minute drop-off. Most repairs are ready within a week." },
  ] },
];

export function createDemoSites(options: { clock?: S.DemoClock; newId?: () => string; latencyMs?: number } = {}) {
  const clock = S.clockOf(options.clock), newId = options.newId ?? defaultNewId;
  const ago = (days: number) => S.isoAt(clock.now(), -days * S.DAY_MS);
  type DemoSite = { record: C.SiteRecord; releases: C.SiteReleaseDetail[] };
  const sites = new Map<string, DemoSite>();
  let edgeDown = false, delayNext = 0, loseNext = false;
  const once = S.createAsyncOnce({
    before: async () => { if (delayNext > 0) { const ms = delayNext; delayNext = 0; await new Promise((r) => setTimeout(r, ms)); } },
    after: () => { if (loseNext) { loseNext = false; throw S.networkError(); } },
  });
  const release = async (siteId: string, number: number, spec: C.SiteSpec, createdAt: string): Promise<C.SiteReleaseDetail> => {
    const preview = await compile(spec);
    return {
      id: newId(), siteId, number, entry: preview.entry, digest: preview.digest, fileCount: preview.files.length,
      totalBytes: preview.files.reduce((sum, f) => sum + f.bytes, 0), createdBy: OWNER_ID, createdAt, spec, files: preview.files,
    };
  };
  const run = S.createLazyRunner(S.createWait(options.latencyMs ?? 0), async () => {
    const releases = [await release(DEMO_SITE_ID, 2, SEED_SPECS[1]!, ago(4)), await release(DEMO_SITE_ID, 1, SEED_SPECS[0]!, ago(30))];
    sites.set(DEMO_SITE_ID, {
      record: { id: DEMO_SITE_ID, name: "Halden & Rowe", currentReleaseId: releases[0]!.id, pointerVersion: 2,
        hosts: [DEMO_SITE_HOST], createdAt: ago(31), updatedAt: ago(4) }, releases,
    });
  });
  const summary = ({ spec: _s, files: _f, ...record }: C.SiteReleaseDetail) => record;
  const edge = () => (edgeDown ? "pending" : "synced") as "pending" | "synced";
  const goLive = (site: DemoSite, currentReleaseId: string) => {
    site.record = {
      ...site.record, currentReleaseId, pointerVersion: site.record.pointerVersion + 1, updatedAt: clock.now().toISOString(),
    };
  };
  const checkLive = (site: DemoSite, expected: string | null) => {
    if (site.record.currentReleaseId !== expected) throw S.conflict("stale_release");
  };
  const answer = (site: DemoSite, rel: C.SiteReleaseDetail): C.SiteReleaseResponse => ({
    actionId: newId(), result: { site: S.clone(site.record), release: summary(rel) }, edge: edge(),
  });
  return {
    api: {
      listSites: () => run(() => [...sites.values()].map((s) => S.clone(s.record))),
      createSite: (name: string, opts: WriteOptions) => run(() => {
        const data = S.parseWith(C.createSiteRequestSchema, { name });
        return once(opts.idempotencyKey, ["create", data], async () => {
          const at = clock.now().toISOString();
          const record: C.SiteRecord = {
            id: newId(), name: data.name, currentReleaseId: null, pointerVersion: 0, hosts: [], createdAt: at, updatedAt: at,
          };
          sites.set(record.id, { record, releases: [] }); return S.clone(record);
        });
      }),
      listSiteReleases: (siteId: string) => run(() => S.findOwned(sites, siteId).releases.map(summary)),
      getSiteRelease: (siteId: string, releaseId: string) => run(() => {
        const found = S.findOwned(sites, siteId).releases.find((i) => i.id === releaseId);
        if (!found) throw S.notFound(); return S.clone(found);
      }),
      previewSite: (siteId: string, spec: C.SiteSpec) => run(() => {
        S.findOwned(sites, siteId); return compile(S.parseWith(C.publishSiteRequestSchema, { spec }).spec);
      }),
      publishSite: (input: { siteId: string; spec: C.SiteSpec; expectedCurrentReleaseId: string | null }, opts: WriteOptions) => run(() => {
        const site = S.findOwned(sites, input.siteId);
        const data = S.parseWith(
          C.publishSiteRequestSchema, { spec: input.spec, expectedCurrentReleaseId: input.expectedCurrentReleaseId },
        );
        return once(opts.idempotencyKey, ["publish", input.siteId, data], async () => {
          const built = await release(input.siteId, 1, data.spec, clock.now().toISOString());
          checkLive(site, input.expectedCurrentReleaseId);
          const made = { ...built, number: (site.releases[0]?.number ?? 0) + 1 };
          site.releases.unshift(made); goLive(site, made.id); return answer(site, made);
        });
      }),
      activateSiteRelease: (
        input: { siteId: string; releaseId: string; expectedCurrentReleaseId: string | null }, opts: WriteOptions,
      ) => run(() => {
        const site = S.findOwned(sites, input.siteId);
        return once(opts.idempotencyKey, ["activate", input], async () => {
          checkLive(site, input.expectedCurrentReleaseId);
          const target = site.releases.find((i) => i.id === input.releaseId);
          if (!target) throw S.notFound();
          if (site.record.currentReleaseId !== target.id) goLive(site, target.id);
          return answer(site, target);
        });
      }),
      syncSite: (siteId: string) => run(() => ({ site: S.clone(S.findOwned(sites, siteId).record), edge: edge() })),
    },
    controls: {
      rollBackElsewhere() {
        const site = sites.get(DEMO_SITE_ID), older = site?.releases.find((i) => i.id !== site.record.currentReleaseId);
        if (site && older) goLive(site, older.id);
      },
      setSiteEdgeDown(v: boolean) { edgeDown = v; }, delayNextSiteWrite(ms: number) { delayNext = ms; },
      loseNextSiteAnswer() { loseNext = true; },
    } satisfies DemoSiteControls,
  };
}
