"use client";

import { ArrowCounterClockwise, ArrowSquareOut, Eye, PencilSimple, Plus, Trash, WarningCircle } from "@phosphor-icons/react";
import { useMutation } from "@tanstack/react-query";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Dialog, DialogClose, DialogContent } from "@/components/ui/dialog";
import { DisabledReason } from "@/components/ui/disabled-reason";
import { Input, Label, Textarea } from "@/components/ui/input";
import { EmptyState, ErrorNote, LoadingRows, PageHeader } from "@/components/ui/states";
import {
  isStaleRelease, type SitePreview, type SiteRecord, type SiteReleaseRecord, type SiteReleaseResponse, type SiteSpec,
} from "@/lib/api";
import { useDialogGeneration } from "@/lib/dialog-generation";
import { createIntentKeys, fingerprint, isDefinitive, type IntentKeys } from "@/lib/intent-key";
import { useSiteEdge, useSiteRelease, useSiteReleases, useSites } from "@/lib/queries";
import { useSession } from "@/lib/session";
import { draftFrom, draftProblem, LIMITS, MAX_SECTIONS, newSectionKey, specFrom, type Draft } from "./draft";
import { ImagesSection } from "./images-section";
import { AccessOrError, ActionButton, useSiteEnv, WarnNote } from "./shared";
import { releaseMeta, singleFlight, siteStatus, withSite } from "./site-status";

const SITE = { topic: "site" };
interface Editing { baseline: string | null; liveSpec: SiteSpec | undefined }
interface PublishRequest { spec: SiteSpec; expectedCurrentReleaseId: string | null }
interface OpenPublish { request: PublishRequest; inFlight: boolean }
interface SiteWrites { publish: IntentKeys; rollback: IntentKeys; open: OpenPublish | null; listeners: Set<() => void> }
interface RollingBack { release: SiteReleaseRecord; expectedCurrentReleaseId: string | null }

// Outside React so closing dialogs, navigation or refreshes never overlap publishes.
const siteWrites = new Map<string, SiteWrites>();
function writesFor(siteId: string): SiteWrites {
  let w = siteWrites.get(siteId);
  if (!w) siteWrites.set(siteId, (w = { publish: createIntentKeys(), rollback: createIntentKeys(), open: null, listeners: new Set() }));
  return w;
}
const setOpen = (w: SiteWrites, open: OpenPublish | null) => { w.open = open; for (const fn of w.listeners) fn(); };
const holdFor = (open: OpenPublish | null, req: PublishRequest): "in_flight" | "changed" | null =>
  !open ? null : open.inFlight ? "in_flight" : fingerprint(open.request) === fingerprint(req) ? null : "changed";
const useOpenPublish = (w: SiteWrites) =>
  useSyncExternalStore((fn) => { w.listeners.add(fn); return () => { w.listeners.delete(fn); }; }, () => w.open, () => w.open);

function DraftField({ id, label, value, limit, multiline, onChange }: {
  id: string; label: string; value: string; limit: number; multiline?: boolean; onChange: (value: string) => void;
}) {
  const invalid = value.trim().length > limit ? { "aria-invalid": true as const, "aria-describedby": "draft-why" } : {};
  return (
    <div>
      <Label htmlFor={id}>{label}</Label>
      {multiline ? <Textarea id={id} value={value} {...invalid} onChange={(e) => onChange(e.target.value)} />
        : <Input id={id} value={value} {...invalid} onChange={(e) => onChange(e.target.value)} />}
    </div>
  );
}

/** No maxLength: pasted text past a limit stays whole and `draftProblem` says why (U3-10). */
export function DraftFields({ draft, onEdit, onEditSection, onRemove }: {
  draft: Draft; onEdit: (change: Partial<Draft>) => void;
  onEditSection: (key: number, change: { heading?: string; body?: string }) => void; onRemove: (key: number) => void;
}) {
  return (
    <>
      <DraftField id="site-title" label="Site title" value={draft.title} limit={LIMITS.title} onChange={(title) => onEdit({ title })} />
      <DraftField id="site-tagline" label="Tagline" value={draft.tagline} limit={LIMITS.tagline}
        onChange={(tagline) => onEdit({ tagline })} />
      {draft.sections.map((s, i) => (
        <fieldset key={s.key} className="space-y-3 rounded-sm p-3 shadow-[inset_0_0_0_1px_var(--border-strong)]">
          <legend className="px-1 text-sm font-medium text-fg">Section {i + 1}</legend>
          <DraftField id={`section-${s.key}-heading`} label="Heading" value={s.heading} limit={LIMITS.heading}
            onChange={(heading) => onEditSection(s.key, { heading })} />
          <DraftField id={`section-${s.key}-body`} label="Text" value={s.body} limit={LIMITS.body} multiline
            onChange={(body) => onEditSection(s.key, { body })} />
          <Button variant="ghost" onClick={() => onRemove(s.key)}><Trash aria-hidden />Remove section {i + 1}</Button>
        </fieldset>
      ))}
    </>
  );
}

function PreviewFrame({ preview }: { preview: SitePreview }) {
  if (preview.entryHtml === null) {
    return <p className="text-sm text-muted">This page cannot be shown here. Publish to see it on your site.</p>;
  }
  // sandbox="": no scripts, forms or same-origin access.
  return (
    <iframe title="Preview of your site" sandbox="" srcDoc={preview.entryHtml} data-testid="site-preview"
      className="h-[60dvh] w-full rounded-sm bg-white shadow-[inset_0_0_0_1px_var(--border-strong)]" />
  );
}

function SiteEditor({ site, editing, writes, generation, onClose, onPublished }: {
  site: SiteRecord; editing: Editing; writes: SiteWrites; generation: () => number;
  onClose: () => void; onPublished: (res: SiteReleaseResponse, gen: number) => void;
}) {
  const { api, qc, keys, clearToasts } = useSiteEnv();
  const [draft, setDraft] = useState(() => draftFrom(editing.liveSpec, site.name));
  const [preview, setPreview] = useState<{ print: string; preview: SitePreview } | null>(null);
  const [stale, setStale] = useState(false);
  const spec = specFrom(draft);
  const request: PublishRequest = { spec, expectedCurrentReleaseId: editing.baseline };
  const open = useOpenPublish(writes);
  const held = holdFor(open, request);
  const shown = preview && preview.print === fingerprint(spec) ? preview.preview : null;
  const problem = draftProblem(draft, editing.baseline);
  const edit = (change: Partial<Draft>) => { setDraft({ ...draft, ...change }); setPreview(null); };
  const editSection = (key: number, change: { heading?: string; body?: string }) =>
    edit({ sections: draft.sections.map((s) => (s.key === key ? { ...s, ...change } : s)) });
  const backRef = useRef<HTMLButtonElement>(null);
  const titleRef = useRef<HTMLDivElement>(null);
  const wasShown = useRef(false);
  useEffect(() => {
    if (shown && !wasShown.current) backRef.current?.focus();
    if (!shown && wasShown.current) titleRef.current?.querySelector("input")?.focus();
    wasShown.current = shown !== null;
  }, [shown]);

  const showPreview = useMutation({
    mutationFn: (requested: SiteSpec) => api.previewSite(site.id, requested),
    onSuccess: (result, requested) => setPreview({ print: fingerprint(requested), preview: result }),
  });
  const publish = useMutation({
    mutationFn: ({ input }: { input: { siteId: string } & PublishRequest; generation: number }) =>
      api.publishSite(input, { idempotencyKey: writes.publish.keyFor(input) }),
    onSettled: (_r, err, { input }) => {
      writes.publish.settle(input, err);
      const sent: PublishRequest = { spec: input.spec, expectedCurrentReleaseId: input.expectedCurrentReleaseId };
      if (writes.open && fingerprint(writes.open.request) === fingerprint(sent)) {
        setOpen(writes, isDefinitive(err) ? null : { request: sent, inFlight: false });
      }
    },
    onSuccess: (res, attempt) => onPublished(res, attempt.generation),
    onError: (err) => { if (isStaleRelease(err)) { setStale(true); void qc.invalidateQueries({ queryKey: keys.sitesAll }); } },
  });
  const busy = showPreview.isPending || publish.isPending;
  const error = publish.isError && !isStaleRelease(publish.error) ? publish.error : showPreview.error;
  const runPreview = () => { if (!busy && !problem) { publish.reset(); showPreview.mutate(spec); } };
  const runPublish = () => {
    if (busy || problem || stale || holdFor(writes.open, request) !== null) return;
    showPreview.reset(); clearToasts(SITE.topic); setOpen(writes, { request, inFlight: true });
    publish.mutate({ input: { siteId: site.id, ...request }, generation: generation() });
  };
  const heldWhy = held && !publish.isPending ? held : null;
  const publishWhy = [problem && "draft-why", stale && "stale-why", heldWhy && "held-why"].filter(Boolean).join(" ") || undefined;
  const atMax = draft.sections.length >= MAX_SECTIONS;

  const footer = (
    <div className="space-y-2">
      {problem ? <DisabledReason id="draft-why">{problem}</DisabledReason> : null}
      {heldWhy ? (
        <DisabledReason id="held-why">
          {heldWhy === "in_flight" ? "Wait for your last publish to answer before publishing again."
            : "This changes the publish that got no answer. Publish it as it was first, then make more changes."}
        </DisabledReason>
      ) : null}
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button variant="ghost" onClick={onClose}>{stale ? "Close" : "Cancel"}</Button>
        {shown ? null : (
          <ActionButton variant="secondary" busy={showPreview.isPending} disabled={busy || problem !== null}
            label="Preview" busyLabel="Building preview" icon={<Eye aria-hidden />}
            aria-describedby={problem ? "draft-why" : undefined} onClick={runPreview} />
        )}
        <ActionButton busy={publish.isPending} disabled={busy || problem !== null || stale || held !== null}
          label="Publish" busyLabel="Publishing" aria-describedby={publishWhy} onClick={runPublish} />
      </div>
    </div>
  );

  return (
    <DialogContent title="Edit site" footer={footer}
      description="Change the words, preview the page, then publish. Earlier versions stay in History.">
      {stale ? (
        <WarnNote role="alert" className="mb-4 flex items-start gap-2">
          <WarningCircle size={20} aria-hidden className="mt-px shrink-0 text-warn" />
          <p id="stale-why">
            Another version went live while you were editing, so this one was not published.
            Close the editor and open it again to start from the live version.
          </p>
        </WarnNote>
      ) : null}
      {open && !publish.isPending ? (
        <WarnNote className="mb-4" data-testid="site-resume">
          {open.inFlight
            ? "Your last publish is still on its way. You can publish again once it has an answer."
            : "Your last publish got no answer, so it may already be live. Publish it again as it was to finish it." +
              " It will not be added twice."}
        </WarnNote>
      ) : null}
      {shown ? (
        <div className="space-y-3">
          <p role="status" className="text-sm text-muted">This is a preview. Nothing changes on your site until you publish.</p>
          <PreviewFrame preview={shown} />
          <Button ref={backRef} variant="secondary" onClick={() => setPreview(null)}><PencilSimple aria-hidden />Back to editing</Button>
        </div>
      ) : (
        <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); runPreview(); }}>
          <div ref={titleRef} className="space-y-4">
            <DraftFields draft={draft} onEdit={edit} onEditSection={editSection}
              onRemove={(key) => edit({ sections: draft.sections.filter((s) => s.key !== key) })} />
          </div>
          <Button variant="secondary" disabled={atMax} aria-describedby={atMax ? "sections-full" : undefined}
            onClick={() => edit({ sections: [...draft.sections, { key: newSectionKey(), heading: "", body: "" }] })}>
            <Plus aria-hidden />Add section
          </Button>
          {atMax ? <DisabledReason id="sections-full">A page holds {MAX_SECTIONS} sections at most.</DisabledReason> : null}
          {/* Enter in a field previews; it never publishes. */}
          <button type="submit" hidden aria-hidden tabIndex={-1} />
        </form>
      )}
      {error ? <div className="mt-4"><ErrorNote error={error} /></div> : null}
    </DialogContent>
  );
}

function RollbackDialog({ site, target, intents, generation, onDone }: {
  site: SiteRecord; target: RollingBack; intents: IntentKeys; generation: () => number;
  onDone: (outcome: { response: SiteReleaseResponse } | { stale: true }, gen: number) => void;
}) {
  const { api, qc, keys, clearToasts } = useSiteEnv();
  const [flight] = useState(singleFlight);
  const { release } = target;
  const input = { siteId: site.id, releaseId: release.id, expectedCurrentReleaseId: target.expectedCurrentReleaseId };
  const activate = useMutation({
    mutationFn: (_a: { generation: number }) => api.activateSiteRelease(input, { idempotencyKey: intents.keyFor(input) }),
    onSettled: (_r, err) => { intents.settle(input, err); if (isDefinitive(err)) void qc.invalidateQueries({ queryKey: keys.sitesAll }); },
    onSuccess: (response, attempt) => onDone({ response }, attempt.generation),
    onError: (err, attempt) => { if (isStaleRelease(err)) onDone({ stale: true }, attempt.generation); },
  });
  return (
    <DialogContent title={`Make version ${release.number} live?`}
      description={`${releaseMeta(release, Date.now())}. Visitors see it as soon as it is live.`}>
      {activate.isError && !isStaleRelease(activate.error) ? <div className="mb-4"><ErrorNote error={activate.error} /></div> : null}
      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <DialogClose asChild><Button variant="ghost">Cancel</Button></DialogClose>
        <ActionButton busy={activate.isPending} label={`Make version ${release.number} live`} busyLabel="Making it live"
          icon={<ArrowCounterClockwise aria-hidden />}
          onClick={() => flight.run((done) => {
            clearToasts(SITE.topic); activate.mutate({ generation: generation() }, { onSettled: done });
          })} />
      </div>
    </DialogContent>
  );
}

function CreateSite() {
  const { api, qc, keys, intents } = useSiteEnv();
  const [name, setName] = useState("");
  const create = useMutation({
    mutationFn: (value: string) => api.createSite(value, { idempotencyKey: intents.keyFor({ name: value }) }),
    onSettled: (_r, err, value) => { intents.settle({ name: value }, err); void qc.invalidateQueries({ queryKey: keys.sitesAll }); },
  });
  const trimmed = name.trim();
  const onSubmit = (e: React.FormEvent) => { e.preventDefault(); if (trimmed && !create.isPending) create.mutate(trimmed); };
  return (
    <EmptyState title="No website yet" action={
      <form className="mx-auto max-w-sm space-y-3 text-left" onSubmit={onSubmit}>
        <div>
          <Label htmlFor="site-name">Website name</Label>
          <Input id="site-name" value={name} maxLength={200} onChange={(e) => setName(e.target.value)} />
        </div>
        {create.isError ? <ErrorNote error={create.error} /> : null}
        {trimmed ? null : <DisabledReason id="site-name-why">Name your website first.</DisabledReason>}
        <ActionButton type="submit" busy={create.isPending} disabled={!trimmed || create.isPending}
          label="Create website" busyLabel="Creating" aria-describedby={trimmed ? undefined : "site-name-why"} />
      </form>
    } />
  );
}

function SitePanel({ site }: { site: SiteRecord }) {
  const { api, qc, keys, toast, clearToasts } = useSiteEnv();
  const releases = useSiteReleases(site.id);
  const live = useSiteRelease(site.id, site.currentReleaseId);
  const edge = useSiteEdge(site.id, site.pointerVersion, site.currentReleaseId !== null);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [rollingBack, setRollingBack] = useState<RollingBack | null>(null);
  const writes = writesFor(site.id);
  const editorGen = useDialogGeneration(editing !== null);
  const rollbackGen = useDialogGeneration(rollingBack !== null, rollingBack?.release.id);
  const [syncFlight] = useState(singleFlight);
  const sync = useMutation({
    mutationFn: () => api.syncSite(site.id),
    onSuccess: (res) => {
      qc.setQueryData(keys.siteEdge(site.id, res.site.pointerVersion), res.edge);
      if (res.site.pointerVersion !== site.pointerVersion) void qc.invalidateQueries({ queryKey: keys.sitesAll });
      if (res.edge === "synced") toast("Your site shows the live version now.", "success", SITE);
    },
  });
  const runSync = () => syncFlight.run((done) => { clearToasts(SITE.topic); sync.mutate(undefined, { onSettled: done }); });
  const notifyLive = (
    res: SiteReleaseResponse | null, gen: typeof editorGen, tag: number, close: () => void, pendingMsg: string, syncedMsg: string,
  ) => {
    if (res) {
      sync.reset();
      qc.setQueryData(keys.siteEdge(site.id, res.result.site.pointerVersion), res.edge);
      qc.setQueryData<SiteRecord[]>(keys.sites, (list) => withSite(list, res.result.site));
      void qc.invalidateQueries({ queryKey: keys.sitesAll });
    }
    const current = gen.isCurrent(tag);
    if (current) close();
    if (!current && !gen.isClosed()) return;
    if (!res) toast("Another version went live since you opened this page. History is up to date now.", "info", SITE);
    else toast(res.edge === "pending" ? pendingMsg : syncedMsg, res.edge === "pending" ? "info" : "success", SITE);
  };
  const host = site.hosts[0] ?? null;
  const status = siteStatus({
    published: site.currentReleaseId !== null, live: live.data ?? (live.isError ? "error" : "loading"),
    edge: edge.data ?? (edge.isError ? "error" : "loading"), open: useOpenPublish(writes), now: Date.now(),
  });
  const startEdit = () => setEditing(writes.open
    ? { baseline: writes.open.request.expectedCurrentReleaseId, liveSpec: writes.open.request.spec }
    : { baseline: site.currentReleaseId, liveSpec: live.data?.spec });

  return (
    <>
      <PageHeader title="Site" description={host ?? "No web address yet"} actions={host && site.currentReleaseId ? (
        <Button variant="secondary" asChild>
          <a href={`https://${host}`} target="_blank" rel="noreferrer"><ArrowSquareOut aria-hidden />View site</a>
        </Button>
      ) : null} />
      <Card className="mb-5 space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-base font-bold">{site.name}</h2>
          <Badge tone={status.badge.tone} data-testid="site-badge">{status.badge.label}</Badge>
        </div>
        <p id="site-live-summary" className="text-sm text-muted" data-testid="site-live-summary">{status.summary}</p>
        {live.isError ? <ErrorNote error={live.error} retry={() => live.refetch()} /> : null}
        {status.note ? (
          <WarnNote data-testid="site-edge">
            <p>{status.note}</p>
            {sync.data?.edge === "pending" && edge.data === "pending" ? (
              <p className="mt-1" data-testid="site-edge-checked">Checked again just now. Try again in a moment.</p>
            ) : null}
            <ActionButton className="mt-2" variant="secondary" busy={sync.isPending}
              label="Update the site now" busyLabel="Updating" onClick={runSync} />
            {sync.isError ? <div className="mt-2"><ErrorNote error={sync.error} retry={runSync} /></div> : null}
          </WarnNote>
        ) : null}
        <Button disabled={site.currentReleaseId !== null && !live.data} aria-busy={site.currentReleaseId !== null && live.isPending}
          aria-describedby={live.isError ? "site-live-summary" : undefined} onClick={startEdit}>
          <PencilSimple aria-hidden />Edit site
        </Button>
      </Card>
      <section aria-labelledby="site-history-title" className="tray">
        <h2 id="site-history-title" className="px-3 pt-2 pb-2.5 text-base font-bold lg:px-4">History</h2>
        {releases.isPending ? <LoadingRows rows={3} label="Loading versions" /> : releases.isError ? (
          <ErrorNote error={releases.error} retry={() => releases.refetch()} />
        ) : releases.data.length === 0 ? (
          <p className="card p-4 text-sm text-muted">Each time you publish, the version you replaced stays here, ready to bring back.</p>
        ) : (
          <ul className="grid gap-1.5 lg:gap-2">
            {releases.data.map((release) => {
              const isLive = release.id === site.currentReleaseId;
              return (
                <li key={release.id} data-testid="site-release">
                  <Card className="flex flex-wrap items-center gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <p className="font-medium">Version {release.number}</p>
                        {isLive ? <Badge tone={status.current.tone}>{status.current.label}</Badge> : null}
                      </div>
                      <p className="text-xs text-meta">{releaseMeta(release, Date.now())}</p>
                    </div>
                    {isLive ? null : (
                      <Button variant="secondary"
                        onClick={() => setRollingBack({ release, expectedCurrentReleaseId: site.currentReleaseId })}>
                        <ArrowCounterClockwise aria-hidden />Make live<span className="sr-only"> version {release.number}</span>
                      </Button>
                    )}
                  </Card>
                </li>
              );
            })}
          </ul>
        )}
      </section>
      <Dialog open={editing !== null} onOpenChange={(o) => !o && setEditing(null)}>
        {editing ? (
          <SiteEditor site={site} editing={editing} writes={writes} generation={editorGen.current} onClose={() => setEditing(null)}
            onPublished={(res, tag) => notifyLive(res, editorGen, tag, () => setEditing(null),
              "Published. Your site will show it in a moment.", "Published. Your site is live.")} />
        ) : null}
      </Dialog>
      <Dialog open={rollingBack !== null} onOpenChange={(o) => !o && setRollingBack(null)}>
        {rollingBack ? (
          <RollbackDialog site={site} target={rollingBack} intents={writes.rollback} generation={rollbackGen.current}
            onDone={(outcome, tag) => {
              const res = "stale" in outcome ? null : outcome.response;
              const n = res?.result.release.number;
              notifyLive(res, rollbackGen, tag, () => setRollingBack(null),
                `Version ${n} is live. Your site will show it in a moment.`, `Version ${n} is live again.`);
            }} />
        ) : null}
      </Dialog>
    </>
  );
}

export function SiteView() {
  const { session } = useSession();
  const sites = useSites();
  const forbidden: [string, string] = ["Owners publish the website", "Ask an owner of the business to change the site."];
  if (session.status === "signed_in" && session.role !== "owner") {
    return <><PageHeader title="Site" /><EmptyState title={forbidden[0]}>{forbidden[1]}</EmptyState></>;
  }
  if (sites.isPending) return <><PageHeader title="Site" /><LoadingRows rows={4} label="Loading your website" /></>;
  if (sites.isError) {
    return (
      <>
        <PageHeader title="Site" />
        <AccessOrError error={sites.error} retry={() => sites.refetch()} forbidden={forbidden}
          missing={["Website publishing is not switched on yet", "It needs to be set up for this business first."]} />
      </>
    );
  }
  const site = sites.data[0];
  return site
    ? <><SitePanel key={site.id} site={site} /><ImagesSection /></>
    : <><PageHeader title="Site" /><CreateSite /><ImagesSection /></>;
}
