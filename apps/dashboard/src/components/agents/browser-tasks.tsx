"use client";

import { FileText, Globe } from "@phosphor-icons/react";
import { useMemo, useState } from "react";
import type { BrowserRun, BrowserStatus } from "@zs/contracts";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { DisabledReason } from "@/components/ui/disabled-reason";
import { EmptyState, ErrorNote, LoadingRows } from "@/components/ui/states";
import { dollars } from "@/lib/agents";
import { isApiError } from "@/lib/api";
import {
  BROWSER_ACTION_WORDS, BROWSER_BLOCKED_WORDS, BROWSER_REFUSED_WORDS, BROWSER_RUN_STATUS,
  fileSize, monthLabel, recentMonths, stopSentence,
} from "@/lib/browser-tasks";
import { plural } from "@/lib/plural";
import { useBrowserRun, useBrowserRuns, useBrowserStatus, useDisplayZone } from "@/lib/queries";
import { MANAGE_AGENTS, useCan } from "@/lib/session";
import {
  AgentHeader, ExpandButton, FLEX_WRAP, KillControls, LIST_CLS, META_CLS, MUTED_CLS,
  QueryBody, ROW_CLS, SEC_DIV, SelectField, useEnv, useIntentMutation, when,
} from "../customers/shared";

const statusBadge = (s: BrowserStatus) => !s.blockedBy
  ? { tone: "success" as const, label: "Ready" }
  : { tone: "warn" as const, label: s.blockedBy === "global_killed" || s.blockedBy === "tenant_killed"
      ? "Stopped" : s.blockedBy === "disabled" ? "Off" : "Limit reached" };

/** Read-only supplier invoice downloader (browser-tasks.md). Owners start a run; the team can stop it. */
export function BrowserTasksCard() {
  const status = useBrowserStatus(), forbidden = status.isError && isApiError(status.error, "forbidden");
  return (
    <Card aria-labelledby="browser-title" data-testid="browser-card">
      <AgentHeader icon={Globe} title="Website tasks" titleId="browser-title"
        badge={status.data ? statusBadge(status.data) : null} stateTestId="browser-state"
        description={"Signs in to a supplier website you allowed and saves last month's invoices as files. "
          + "It only reads: it never orders, pays or changes anything."} />
      {status.isPending ? <LoadingRows rows={2} label="Loading website tasks" />
        : forbidden ? <p className={MUTED_CLS} data-testid="browser-forbidden">Only an owner can see website tasks.</p>
        : status.isError ? <ErrorNote error={status.error} retry={() => status.refetch()} />
        : <><BrowserControls status={status.data} /><BrowserRuns /></>}
    </Card>
  );
}

function BrowserControls({ status }: { status: BrowserStatus }) {
  const { api, qc, keys, toast, inv } = useEnv(), canManage = useCan(MANAGE_AGENTS), zone = useDisplayZone();
  const [note, setNote] = useState(""), months = useMemo(() => recentMonths(new Date()), []);
  const runnable = status.targets.filter((t) => t.enabled);
  const [targetId, setTargetId] = useState(runnable[0]?.id ?? ""), [month, setMonth] = useState(months[1] ?? months[0]!);
  const chosen = runnable.find((t) => t.id === targetId) ?? runnable[0];
  const refresh = () => inv(keys.browser, keys.browserRuns), show = (next: BrowserStatus) => qc.setQueryData(keys.browser, next);

  const stop = useIntentMutation({
    fn: (input: { note?: string }, req) => api.killBrowser(input, req), onSettled: refresh,
    onSuccess: (next) => { show(next); setNote(""); toast("Website tasks stopped. Nothing runs until an owner resumes them.", "info"); },
  });
  const resume = useIntentMutation({
    fn: (_: void, req) => api.resumeBrowser(req), intentOf: () => "resume", onSettled: refresh,
    onSuccess: (next) => { show(next); toast("Website tasks resumed."); },
  });
  const request = useIntentMutation({
    fn: (input: { targetId: string; month: string }, req) => api.requestBrowserRun(input, req), onSettled: refresh,
    onSuccess: () => toast("Run started. Watch its steps below."),
  });
  const failure = [stop, resume, request].find((s) => s.isError)?.error ?? null;
  const refused = request.isError && isApiError(request.error, "conflict") && request.error.reason
    ? BROWSER_REFUSED_WORDS[request.error.reason] ?? null : null;
  const runBlocked = status.blockedBy !== null || !chosen;

  return (
    <div className="space-y-4 text-sm text-fg-2">
      {status.killed ? (
        <p data-testid="browser-killed">
          Stopped on {when(status.killed.at, zone)}.
          {status.killed.note ? <> Note: <q className="break-words">{status.killed.note}</q></> : null}
        </p>
      ) : null}
      <p data-testid="browser-blocked">{status.blockedBy ? BROWSER_BLOCKED_WORDS[status.blockedBy] : "It can run now."}</p>
      <p className={META_CLS} data-testid="browser-usage">
        Today: {plural(status.runsToday, "run", "runs")} of {status.settings.maxRunsPerDay},
        {" "}{dollars(status.costTodayMicros)} of {dollars(status.settings.maxCostMicrosPerDay)}.
      </p>
      <KillControls
        killed={status.killed !== null} canManage={canManage} busy={stop.isPending || resume.isPending}
        stopPending={stop.isPending} resumePending={resume.isPending} noteId="browser-stop-note" note={note} onNote={setNote}
        stopLabel="Stop website tasks" resumeLabel="Resume website tasks"
        resumeReasonId="browser-resume-reason" resumeReason="Only an owner can resume website tasks."
        onStop={() => { const t = note.trim(); stop.run(t ? { note: t } : {}); }} onResume={() => resume.run()} />
      {canManage ? (
        <form className={SEC_DIV} noValidate
          onSubmit={(e) => { e.preventDefault(); if (chosen) request.run({ targetId: chosen.id, month }); }}>
          {runnable.length === 0 ? (
            <p className={META_CLS} data-testid="browser-no-target">
              No website is set up yet. Add one with the API before the first run.
            </p>
          ) : (
            <div className="grid gap-2 sm:grid-cols-2">
              <SelectField id="browser-target" label="Website" value={chosen?.id ?? ""} wrapCls="flex flex-col gap-1"
                options={runnable.map((t) => [t.id, t.name] as [string, string])} onChange={setTargetId} />
              <SelectField id="browser-month" label="Invoices from" value={month} wrapCls="flex flex-col gap-1"
                options={months.map((v) => [v, monthLabel(v)] as [string, string])} onChange={setMonth} />
            </div>
          )}
          <Button type="submit" variant="secondary" disabled={runBlocked || request.isPending} aria-busy={request.isPending}
            aria-describedby={runBlocked ? "browser-run-reason" : undefined}>Save invoices now</Button>
          {runBlocked ? (
            <DisabledReason id="browser-run-reason">
              {status.blockedBy ? BROWSER_BLOCKED_WORDS[status.blockedBy] : "Add a website first."}
            </DisabledReason>
          ) : null}
          {refused ? <p className="text-sm text-fg-2" role="alert" data-testid="browser-refused">{refused}</p> : null}
        </form>
      ) : null}
      {failure && !refused ? <ErrorNote error={failure} /> : null}
    </div>
  );
}

function BrowserRuns() {
  const runs = useBrowserRuns(), status = useBrowserStatus(), zone = useDisplayZone(), [open, setOpen] = useState<string | null>(null);
  const names = new Map((status.data?.targets ?? []).map((t) => [t.id, t.name]));
  return (
    <div className={`mt-4 ${SEC_DIV}`}>
      <h3 className="text-sm font-bold text-fg">Recent website runs</h3>
      <QueryBody query={runs} label="Loading runs">{(items) => items.length === 0 ? (
        <EmptyState title="No runs yet">When a website task runs, its steps and files show here.</EmptyState>
      ) : (
        <ul className={LIST_CLS} aria-label="Website downloads">{items.map((run) => {
          const state = BROWSER_RUN_STATUS[run.status], isOpen = open === run.id, stopped = stopSentence(run);
          return (
            <li key={run.id} className={ROW_CLS} data-run-id={run.id} data-status={run.status}>
              <div className={FLEX_WRAP}>
                <Badge tone={state.tone}>{state.label}</Badge>
                <span className="text-sm font-medium text-fg">{names.get(run.targetId) ?? "Website"}, {monthLabel(run.month)}</span>
              </div>
              <p className="mt-1 text-sm text-fg-2" data-testid="browser-run-counts">
                {plural(run.steps, "step", "steps")}, {plural(run.artifactCount, "file", "files")}, {dollars(run.costMicros)}.
                {" "}Requested {when(run.requestedAt, zone)}.
              </p>
              {stopped ? <p className={MUTED_CLS} data-testid="browser-run-stop">{stopped}</p> : null}
              <ExpandButton open={isOpen} controls={`browser-run-${run.id}`} onToggle={() => setOpen(isOpen ? null : run.id)}>
                {isOpen ? "Hide the steps" : "Show the steps and files"}
              </ExpandButton>
              {isOpen ? <BrowserRunDetail run={run} /> : null}
            </li>
          );
        })}</ul>
      )}</QueryBody>
    </div>
  );
}

function BrowserRunDetail({ run }: { run: BrowserRun }) {
  const detail = useBrowserRun(run.id);
  return (
    <div id={`browser-run-${run.id}`} className="mt-2 space-y-3 rounded-md bg-well p-3 text-sm" data-testid="browser-run-detail">
      <QueryBody query={detail} label="Loading steps">{(data) => (
        <>
          <ol className="space-y-1" aria-label="Steps">{data.events.map((e) => (
            <li key={e.seq} data-testid="browser-step">
              <span className="font-medium text-fg">{e.seq}. {BROWSER_ACTION_WORDS[e.action]}</span>
              {e.path ? <span className="text-muted"> {e.origin ?? ""}{e.path}</span> : null}
            </li>
          ))}</ol>
          {data.artifacts.length > 0 ? (
            <ul className="space-y-1" aria-label="Files">{data.artifacts.map((f) => (
              <li key={f.id} className="flex items-center gap-2" data-testid="browser-file">
                <FileText size={16} aria-hidden className="text-muted" />
                <span className="break-all">{f.name}</span><span className={META_CLS}>{fileSize(f.bytes)}</span>
              </li>
            ))}</ul>
          ) : null}
        </>
      )}</QueryBody>
    </div>
  );
}
