"use client";

import { DownloadSimple } from "@phosphor-icons/react";
import { useMutation } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { EXPORT_DAILY_LIMIT, EXPORT_FILES } from "@zs/contracts";
import { Button } from "@/components/ui/button";
import { Card, CardHeader, CardTitle } from "@/components/ui/card";
import { EmptyState, ErrorNote, PageHeader } from "@/components/ui/states";
import { isApiError } from "@/lib/api";
import { useApi } from "@/lib/api/react";
import { EXPORT_LISTS, exportArchive, newExportJob, NOT_EXPORTED, readExport, rowsRead, type ExportJob } from "@/lib/export-file";
import { useIntentKey } from "@/lib/intent-key";
import { listed, plural } from "@/lib/plural";
import { useDisplayZone } from "@/lib/queries";
import { EXPORT_DATA, useCan, useIdentity } from "@/lib/session";
import { ActionButton, NoticeStrip } from "./shared";

export const EXPORT_OWNER_ONLY = "Only an owner can export the data of this business.";
interface Progress { step: string; read: number; total: number }
interface Ready { url: string; name: string; rows: number }

export function ExportView() {
  const owner = useCan(EXPORT_DATA), [refused, setRefused] = useState(false), allowed = owner && !refused;
  const message = useRef<HTMLDivElement>(null), wasAllowed = useRef(allowed);
  useEffect(() => {
    // The panel took the focus with it. Focus that is somewhere else, such as in an open menu, stays there.
    if (wasAllowed.current && !allowed && document.activeElement === document.body) message.current?.focus();
    wasAllowed.current = allowed;
  }, [allowed]);
  return (
    <>
      <PageHeader title="Export your data"
        description="Take a copy of your business records: one ZIP file with a list (CSV) for each kind." />
      {/* A refused request, or a role read again, unmounts the panel, which drops everything it has read. */}
      {allowed ? <ExportPanel onRefused={() => setRefused(true)} /> : (
        <div ref={message} tabIndex={-1} data-testid="export-owners-only" className="rounded-lg outline-none">
          <EmptyState title="Owners only">{EXPORT_OWNER_ONLY}</EmptyState>
        </div>
      )}
    </>
  );
}

function ExportPanel({ onRefused }: { onRefused: () => void }) {
  const [api, identity, zone, intents] = [useApi(), useIdentity(), useDisplayZone(), useIntentKey()];
  const [progress, setProgress] = useState<Progress | null>(null), [ready, setReady] = useState<Ready | null>(null);
  const [unfinished, setUnfinished] = useState(false);
  const job = useRef<ExportJob | null>(null), reading = useRef<AbortController | null>(null), fileUrl = useRef<string | null>(null);
  const saveLink = useRef<HTMLAnchorElement>(null);
  const dropFile = () => { if (fileUrl.current) URL.revokeObjectURL(fileUrl.current); fileUrl.current = null; };
  useEffect(() => () => { reading.current?.abort(); reading.current = null; job.current = null; dropFile(); }, []);
  useEffect(() => { if (ready) saveLink.current?.focus(); }, [ready]);

  const run = useMutation({
    // Offline, a start must fail now: a paused one would run on reconnect, after the person has left.
    networkMode: "always",
    // It returns nothing, because a mutation's data would sit in the client cache.
    mutationFn: async (abort: AbortController): Promise<void> => {
      abort.signal.throwIfAborted();
      if (!job.current) {
        // A lost answer keeps the key, so the next try gets the export that did start. An answer spends it.
        const start = await api.startExport({ idempotencyKey: intents.keyFor("export") })
          .catch((e: unknown) => { intents.settle("export", e); throw e; });
        intents.settle("export");
        abort.signal.throwIfAborted();
        job.current = newExportJob(start.actionId, start.result);
      }
      const current = job.current, show = (step: string) => setProgress({ step, read: rowsRead(current), total: current.total });
      await readExport(api, current, (file) => show(`Reading ${EXPORT_LISTS[file].label.toLowerCase()}`), abort.signal);
      // Building a large file holds the page for a moment, so let it show the step first.
      show("Building your file");
      await new Promise((done) => setTimeout(done, 50));
      abort.signal.throwIfAborted();
      const made = exportArchive(current, { business: identity?.businessName, zone });
      job.current = null;
      fileUrl.current = URL.createObjectURL(made.blob);
      setReady({ url: fileUrl.current, name: made.name, rows: made.rows });
    },
    onSettled: (_data, error, abort) => {
      if (abort.signal.aborted) return;
      reading.current = null; setProgress(null);
      // Expired, or not this person's: the next try starts a new export. Any other failure goes on from the page it reached.
      if (isApiError(error, "conflict") || isApiError(error, "not_found")) job.current = null;
      setUnfinished(job.current !== null);
      if (isApiError(error, "forbidden")) onRefused();
    },
  });
  const start = () => {
    if (reading.current) return;
    const abort = new AbortController();
    reading.current = abort; dropFile(); setReady(null);
    setProgress({ step: "Starting your export", read: 0, total: 0 });
    run.mutate(abort);
  };
  const busy = progress !== null, share = progress?.total ? Math.min(100, Math.round((progress.read / progress.total) * 100)) : 0;
  return (
    <div className="tray grid max-w-3xl gap-1.5 lg:gap-2">
      <Card aria-labelledby="export-run-title">
        <CardHeader><div>
          <CardTitle id="export-run-title">Make your file</CardTitle>
          <p className="text-sm text-muted">
            It holds personal details of your customers, so keep it somewhere safe. Your business can start {EXPORT_DAILY_LIMIT} exports in
            24 hours.
          </p>
        </div></CardHeader>
        {run.isError && !busy ? <div className="mb-4"><ErrorNote error={run.error} /></div> : null}
        <div role="status" className="empty:hidden">
          {progress ? (
            <p className="mb-2 text-sm text-fg-2">
              {progress.step}. Keep this page open.
            </p>
          ) : null}
          {ready ? (
            <NoticeStrip tone="success" testId="export-ready" className="mb-4">
              Your file is ready, with {plural(ready.rows, "row", "rows")}. It is gone when you leave this page, so save it now.
            </NoticeStrip>
          ) : null}
        </div>
        {progress ? (
          <div role="progressbar" aria-label="Export progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={share}
            className="mb-4 h-2 overflow-hidden rounded-pill bg-inset">
            <div className="h-full rounded-pill bg-primary" style={{ width: `${share}%` }} />
          </div>
        ) : null}
        <div className="flex flex-wrap gap-2">
          {ready ? (
            <Button asChild>
              <a ref={saveLink} href={ready.url} download={ready.name}><DownloadSimple aria-hidden />Save ZIP file</a>
            </Button>
          ) : null}
          <ActionButton variant={ready ? "secondary" : "primary"} busy={busy} busyLabel="Exporting" onClick={start}
            label={ready ? "Export again" : unfinished ? "Continue export" : "Start export"} />
        </div>
      </Card>
      <Card aria-labelledby="export-holds-title">
        <CardHeader><div>
          <CardTitle id="export-holds-title">What you get</CardTitle>
          <p className="text-sm text-muted">One list per file, and a short note that explains them.</p>
        </div></CardHeader>
        <dl className="divide-y divide-border-soft">
          {EXPORT_FILES.map((file) => (
            <div key={file} className="grid grid-cols-1 gap-x-4 py-2 first:pt-0 last:pb-0 sm:grid-cols-[9rem_minmax(0,1fr)]">
              <dt className="text-sm font-bold text-fg">{EXPORT_LISTS[file].label}</dt>
              <dd className="text-sm text-muted first-letter:uppercase">{EXPORT_LISTS[file].holds}</dd>
            </div>
          ))}
        </dl>
        <p className="mt-4 text-sm text-muted">
          Not in the export yet: {listed(NOT_EXPORTED)}. The passwords, keys and access tokens of your accounts are never in it,
          unless somebody typed one into a note or a reply.
        </p>
      </Card>
    </div>
  );
}
