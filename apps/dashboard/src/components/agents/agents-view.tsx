"use client";

import { CheckCircle, MinusCircle, Robot, ShieldCheck } from "@phosphor-icons/react";
import Link from "next/link";
import { useMemo, useRef, useState, type FormEvent } from "react";
import type { FollowUpRunDetail, FollowUpStatus, KillFollowUpRequest, UpdateFollowUpSettingsRequest } from "@zs/contracts";
import { BrowserTasksCard } from "@/components/agents/browser-tasks";
import { IntakeCard } from "@/components/agents/intake-review";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input, Label } from "@/components/ui/input";
import { EmptyState, ErrorNote, PageHeader } from "@/components/ui/states";
import {
  agentState, blockedSentence, costLine, FIELD_HINTS, quietHoursLabel, readSettingsForm, RUN_STATUS,
  SKIP_REASONS, STOP_REASONS, timeZoneChoices, toSettingsForm, zoneName, type SettingsField, type SettingsForm,
} from "@/lib/agents";
import { isApiError, isSettingsChanged, type FollowUpRun } from "@/lib/api";
import { plural } from "@/lib/plural";
import { useContactNames, useDisplayZone, useFollowUpRun, useFollowUpRuns, useFollowUpStatus } from "@/lib/queries";
import { MANAGE_AGENTS, useCan } from "@/lib/session";
import { cn } from "@/lib/utils";
import {
  AgentHeader, DetailRow, ExpandButton, FieldHint, FLEX_WRAP, KillControls, LIST_CLS, META_CLS, nameOf, Notice,
  QueryBody, ROW_CLS, RunNowSection, SelectField, ToggleRow, useEnv, useIntentMutation, useUserId, when,
} from "../customers/shared";
import { TemplatedKinds } from "./template-cards";

const linkClass = "inline-flex min-h-11 items-center font-medium text-accent underline-offset-4 hover:underline";
const LONG_NOTE = 140;
// Chromium gives time inputs an unstyled clock tab stop; users type the time (phones open native picker).
const TIME_INPUT = "[&::-webkit-calendar-picker-indicator]:hidden";
export const STOPPED_MESSAGE = "Agent stopped. It drafts nothing until an owner resumes it.";
export const STALE_SETTINGS_MESSAGE =
  "Someone else saved these settings while you were editing. The latest settings are loaded below. Check them and save again.";

export const runCounts = (r: Pick<FollowUpRun, "drafted" | "skipped" | "considered">): string =>
  r.considered === 0 ? "Nothing to follow up." : `Drafted ${plural(r.drafted, "follow-up", "follow-ups")}, skipped ${r.skipped}.`;
const runToast = (r: FollowUpRunDetail) => r.status === "stopped" && r.stopReason
  ? (r.considered === 0 ? `The agent did not draft: ${STOP_REASONS[r.stopReason]}.`
      : `Stopped because ${STOP_REASONS[r.stopReason]}. ${runCounts(r)}`)
  : (r.considered === 0 ? "Run finished. No unanswered requests to follow up." : `Run finished. ${runCounts(r)}`);

export function AgentsView() {
  return (
    <>
      <PageHeader title="Agents"
        description="Helpers that work for you. Nothing they write reaches a customer until an owner approves it." />
      <div className="grid grid-cols-1 items-start gap-3 lg:grid-cols-[minmax(0,1fr)_420px] lg:gap-4">
        <div className="tray grid min-w-0 gap-1.5 lg:gap-2">
          <FollowUpCard /><RunsCard /><BrowserTasksCard /><IntakeCard />
        </div>
        <div className="tray min-w-0"><SettingsCard /></div>
      </div>
      <TemplatedKinds />
    </>
  );
}

function FollowUpCard() {
  const status = useFollowUpStatus();
  const [runnable, setRunnable] = useState(true); // G-11: missing model returns 404 on POST /runs.
  const desc = status.data
    ? `Looks for website booking requests nobody has answered after ${plural(status.data.settings.waitHours, "hour", "hours")} `
      + "and drafts a follow-up email."
    : "Looks for website booking requests nobody has answered and drafts a follow-up email.";
  return (
    <Card aria-labelledby="followup-title" data-testid="followup-card">
      <AgentHeader icon={Robot} title="Inquiry follow-up" titleId="followup-title"
        badge={status.data ? agentState(status.data, { runnable }) : null} stateTestId="followup-state" description={desc} />
      <QueryBody query={status} label="Loading the agent">
        {(data) => <FollowUpControls status={data} runnable={runnable} onUnrunnable={() => setRunnable(false)} />}
      </QueryBody>
    </Card>
  );
}

function FollowUpControls({ status, runnable, onUnrunnable }: { status: FollowUpStatus; runnable: boolean; onUnrunnable: () => void }) {
  const { api, qc, keys, toast, inv } = useEnv();
  const zone = useDisplayZone(), userId = useUserId(), canManage = useCan(MANAGE_AGENTS);
  const [note, setNote] = useState(""), [wholeNote, setWholeNote] = useState(false);
  const stateLine = useRef<HTMLParagraphElement>(null);
  const focusState = () => stateLine.current?.focus();
  const show = (next: FollowUpStatus) => qc.setQueryData(keys.followUp, next);

  const stop = useIntentMutation({
    fn: (input: KillFollowUpRequest, req) => api.killFollowUp(input, req), onSettled: () => inv(keys.followUp),
    onSuccess: (next) => { show(next); setNote(""); toast(STOPPED_MESSAGE, "info"); focusState(); },
  });
  const resume = useIntentMutation({
    fn: (_: void, req) => api.resumeFollowUp(req), intentOf: () => "resume", onSettled: () => inv(keys.followUp),
    onSuccess: (next) => {
      show(next); focusState();
      toast(next.canDraft ? "Agent resumed." : "Agent resumed. It still cannot draft right now; see why above.");
    },
  });
  const run = useIntentMutation({
    fn: (_: void, req) => api.startFollowUpRun(req), intentOf: () => "run",
    onSettled: () => inv(keys.followUp, keys.followUpRuns, keys.inboxAll),
    onSuccess: (d) => toast(runToast(d), d.status === "stopped" ? "info" : "success"),
    onError: (e) => { if (isApiError(e, "not_found")) { onUnrunnable(); focusState(); } },
  });

  const blocked = blockedSentence(status, { runnable }), cost = costLine(status);
  const failure = [stop, resume].find((s) => s.isError)?.error ?? (run.isError && runnable ? run.error : null);
  const killedNote = status.killed?.note ?? null, longNote = killedNote !== null && killedNote.length > LONG_NOTE;

  return (
    <div className="space-y-4 text-sm text-fg-2">
      {status.killed ? (
        <div>
          <p data-testid="followup-killed">
            Stopped by {status.killed.by === userId ? "you" : "a team member"} on {when(status.killed.at, zone)}.
            {killedNote ? (
              <> Note: <q id="stop-note-text" className={cn("break-words", longNote && !wholeNote && "line-clamp-3")}>{killedNote}</q></>
            ) : null}
          </p>
          {longNote ? (
            <Button variant="ghost" className="-ml-3 px-3" aria-expanded={wholeNote} aria-controls="stop-note-text"
              onClick={() => setWholeNote(!wholeNote)}>{wholeNote ? "Show less of the note" : "Show the whole note"}</Button>
          ) : null}
        </div>
      ) : null}
      <p ref={stateLine} tabIndex={-1} className="outline-none" data-testid="followup-blocked">
        {blocked ? <><span className="font-medium text-fg">Why it can&apos;t draft right now:</span> {blocked}</> : "It can draft now."}
      </p>
      {status.blockedBy === "disabled" && canManage ? (
        <Button variant="secondary" data-testid="followup-turn-on" onClick={() => document.getElementById("agent-enabled")?.focus()}>
          Go to the Draft follow-ups switch
        </Button>
      ) : null}
      <p data-testid="followup-cost"
        className={cn("text-xs", cost.warning ? "rounded-md bg-warn-tint p-3 text-sm text-fg-2" : "text-meta")}>{cost.text}</p>
      <div className="flex items-start gap-3 rounded-md bg-accent-tint p-3" data-testid="approval-note">
        <ShieldCheck size={20} aria-hidden className="mt-px shrink-0 text-accent" />
        <div>
          <p>Agent drafts wait in the Inbox for an owner&apos;s approval. Nothing is sent to a customer without it.</p>
          <Link href="/inbox" className={linkClass}>Open the Inbox</Link>
        </div>
      </div>
      <KillControls
        killed={status.killed !== null} canManage={canManage} busy={stop.isPending || resume.isPending}
        stopPending={stop.isPending} resumePending={resume.isPending} noteId="stop-note" note={note} onNote={setNote}
        stopLabel="Stop the agent" resumeLabel="Resume" resumeReasonId="resume-reason"
        resumeReason="Only an owner can resume the agent." stopHelpId="stop-help"
        stopHelp="Stops new drafts at once. Drafts already in the Inbox stay there until someone approves or discards them."
        onStop={() => { const t = note.trim(); stop.run(t ? { note: t } : {}); }} onResume={() => resume.run()} />
      {canManage ? (
        <RunNowSection canRun={runnable && status.canDraft} pending={run.isPending} onRun={() => run.run()}
          helpId="run-help" help="Looks for unanswered requests once, now. Its drafts wait in the Inbox for approval."
          reasonId="run-reason" reason="Run now works when the agent can draft. See why above." />
      ) : null}
      {failure ? <ErrorNote error={failure} /> : null}
    </div>
  );
}

function SettingsCard() {
  const status = useFollowUpStatus(), canManage = useCan(MANAGE_AGENTS), zone = useDisplayZone();
  return (
    <Card aria-labelledby="settings-title">
      <CardHeader><div>
        <CardTitle id="settings-title">Follow-up settings</CardTitle>
        {status.data ? (
          <CardDescription data-testid="settings-saved">
            {status.data.updatedAt ? `Last saved ${when(status.data.updatedAt, zone)}.` : "Not saved yet. These are the defaults."}
          </CardDescription>
        ) : null}
      </div></CardHeader>
      <QueryBody query={status} rows={4} label="Loading settings">{(data) => {
        if (canManage) return <SettingsFormBody status={data} reload={async () => { await status.refetch(); }} />;
        const s = data.settings;
        const rows: [string, string][] = [
          ["Drafting", s.enabled ? "On" : "Off"], ["Drafts per day, at most", String(s.maxDraftsPerDay)],
          ["Per customer", `${plural(s.maxDraftsPerContact, "draft", "drafts")} in ${plural(s.contactWindowHours, "hour", "hours")}`],
          ["Wait before following up", plural(s.waitHours, "hour", "hours")],
          ["Look back", plural(s.lookbackDays, "day", "days")], ["Quiet hours", quietHoursLabel(s)],
        ];
        return (
          <div className="space-y-3">
            <dl className="grid grid-cols-1 gap-3 text-sm sm:grid-cols-2 lg:grid-cols-1">
              {rows.map(([term, val]) => <DetailRow key={term} term={term}>{val}</DetailRow>)}
            </dl>
            <p className="text-xs text-muted" data-testid="settings-owner-only">Only an owner can change these settings.</p>
          </div>
        );
      }}</QueryBody>
    </Card>
  );
}

type NumberField = { field: SettingsField; id: string; label: string; min: number; max: number };
const NUMBER_FIELDS: NumberField[] = [
  { field: "maxDraftsPerDay", id: "agent-per-day", label: "Drafts per day, at most", min: 1, max: 200 },
  { field: "waitHours", id: "agent-wait", label: "Wait before following up (hours)", min: 1, max: 720 },
  { field: "lookbackDays", id: "agent-lookback", label: "Look back (days)", min: 1, max: 90 },
];
const PER_CUSTOMER_FIELDS: NumberField[] = [
  { field: "maxDraftsPerContact", id: "agent-per-customer", label: "Drafts at most", min: 1, max: 10 },
  { field: "contactWindowHours", id: "agent-window", label: "Within this many hours", min: 1, max: 2160 },
];
const FIELD_IDS: Record<SettingsField, string> = {
  ...Object.fromEntries([...NUMBER_FIELDS, ...PER_CUSTOMER_FIELDS].map((i) => [i.field, i.id])) as Record<SettingsField, string>,
  quietStart: "agent-quiet-start", quietEnd: "agent-quiet-end", timeZone: "agent-zone",
};

function SettingsFormBody({ status, reload }: { status: FollowUpStatus; reload: () => Promise<void> }) {
  const { api, qc, keys, toast } = useEnv();
  const [draft, setDraft] = useState<{ revision: number; form: SettingsForm } | null>(null);
  const [invalid, setInvalid] = useState<SettingsField[]>([]);
  const [stale, setStale] = useState(false);
  const form = draft?.form ?? toSettingsForm(status.settings), revision = draft?.revision ?? status.revision;
  const zones = useMemo(() => timeZoneChoices(form.timeZone), [form.timeZone]);
  const edit = (patch: Partial<SettingsForm>) => setDraft({ revision, form: { ...form, ...patch } });

  const save = useIntentMutation({
    fn: (input: UpdateFollowUpSettingsRequest, req) => api.updateFollowUpSettings(input, req),
    onSuccess: (next) => { qc.setQueryData(keys.followUp, next); setDraft(null); toast("Settings saved."); },
    onError: async (e) => { if (isSettingsChanged(e)) { setStale(true); await reload(); setDraft(null); } },
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const read = readSettingsForm(form);
    if (!read.ok) {
      setInvalid(read.fields);
      if (read.fields[0]) document.getElementById(FIELD_IDS[read.fields[0]])?.focus();
      return;
    }
    setInvalid([]); setStale(false); save.run({ ...read.settings, expectedRevision: revision });
  };
  const hintId = (f: SettingsField) => (f === "quietStart" || f === "quietEnd" ? "agent-quiet-hint" : `${FIELD_IDS[f]}-hint`);
  const fp = (f: SettingsField) => ({
    id: FIELD_IDS[f], "aria-invalid": invalid.includes(f) || undefined, "aria-describedby": hintId(f),
  });
  const quietInvalid = invalid.includes("quietStart") || invalid.includes("quietEnd");
  const numField = ({ field, label, min, max }: NumberField, inGroup = false) => (
    <div key={field}>
      <Label htmlFor={FIELD_IDS[field]} className={inGroup ? "font-normal" : undefined}>{label}</Label>
      <Input {...fp(field)} type="number" inputMode="numeric" min={min} max={max} step={1}
        value={form[field]} onChange={(e) => edit({ [field]: e.target.value })} />
      <FieldHint id={hintId(field)} invalid={invalid.includes(field)}>{FIELD_HINTS[field]}</FieldHint>
    </div>
  );

  return (
    <form className="space-y-4" onSubmit={submit} noValidate aria-labelledby="settings-title">
      {stale ? <Notice tone="warn" role="alert" testId="settings-stale">{STALE_SETTINGS_MESSAGE}</Notice> : null}
      <ToggleRow id="agent-enabled" label="Draft follow-ups" help="When off, the agent drafts nothing."
        helpId="agent-enabled-help" checked={form.enabled} onCheckedChange={(enabled) => edit({ enabled })} />
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-1">{NUMBER_FIELDS.map((i) => numField(i))}</div>
      <fieldset className="space-y-2">
        <legend className="text-sm font-medium text-fg-2">Per customer</legend>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">{PER_CUSTOMER_FIELDS.map((i) => numField(i, true))}</div>
      </fieldset>
      <fieldset className="space-y-2">
        <legend className="text-sm font-medium text-fg-2">Quiet hours</legend>
        <div className="grid grid-cols-2 gap-3">
          {([["quietStart", "From"], ["quietEnd", "Until"]] as const).map(([field, label]) => (
            <div key={field}>
              <Label htmlFor={FIELD_IDS[field]} className="font-normal">{label}</Label>
              <Input {...fp(field)} type="time" className={TIME_INPUT} value={form[field]}
                onChange={(e) => edit({ [field]: e.target.value })} />
            </div>
          ))}
        </div>
        <p id="agent-quiet-hint" className={cn("text-xs", quietInvalid ? "text-danger" : "text-meta")}>
          {quietInvalid ? "Enter both times. " : null}No drafts in this window, in the time zone below.
          {" "}The same start and end means no quiet hours.
        </p>
      </fieldset>
      <SelectField id={FIELD_IDS.timeZone} label="Time zone" className="w-full" value={form.timeZone}
        invalid={invalid.includes("timeZone")} describedBy={hintId("timeZone")}
        options={zones.map((z) => [z, zoneName(z)] as [string, string])} onChange={(timeZone) => edit({ timeZone })}
        hint={<FieldHint id={hintId("timeZone")} invalid={invalid.includes("timeZone")}>Quiet hours follow this zone.</FieldHint>} />
      {invalid.length > 0 ? <p role="alert" className="text-sm text-danger">Some settings need another look.</p> : null}
      {save.isError && !isSettingsChanged(save.error) ? <ErrorNote error={save.error} /> : null}
      <Button type="submit" disabled={save.isPending} aria-busy={save.isPending}>Save settings</Button>
    </form>
  );
}

function RunsCard() {
  const runs = useFollowUpRuns(), zone = useDisplayZone(), userId = useUserId();
  const [open, setOpen] = useState<string | null>(null);
  return (
    <Card aria-labelledby="runs-title">
      <CardHeader><div>
        <CardTitle id="runs-title">Recent runs</CardTitle>
        <CardDescription>Each time the agent looked for requests to follow up.</CardDescription>
      </div></CardHeader>
      <QueryBody query={runs} rows={3} label="Loading runs">{(data) => {
        const items = data.pages.flatMap((p) => p.items);
        if (items.length === 0) {
          return <EmptyState title="No runs yet">When the agent runs, what it drafted and skipped shows here.</EmptyState>;
        }
        return (
          <>
            <ul className={LIST_CLS} aria-label="Runs">{items.map((run) => {
              const state = RUN_STATUS[run.status], started = when(run.startedAt, zone), isOpen = open === run.id;
              return (
                <li key={run.id} className={ROW_CLS} data-run-id={run.id} data-status={run.status}>
                  <div className={FLEX_WRAP}>
                    <Badge tone={state.tone}>{state.label}</Badge>
                    <span className="text-sm font-medium text-fg">Started {started}</span>
                  </div>
                  <p className="mt-1 text-sm text-fg-2" data-testid="run-counts">{runCounts(run)}</p>
                  {run.stopReason ? (
                    <p className="text-sm text-muted" data-testid="run-stop">Stopped because {STOP_REASONS[run.stopReason]}.</p>
                  ) : null}
                  <p className={META_CLS}>
                    {run.requestedBy === null ? "Scheduled run" : run.requestedBy === userId ? "You started it" : "An owner started it"}
                  </p>
                  <ExpandButton open={isOpen} controls={isOpen ? `run-${run.id}` : undefined}
                    onToggle={() => setOpen(isOpen ? null : run.id)}>
                    {isOpen ? "Hide details" : "Show details"}<span className="sr-only"> of the run started {started}</span>
                  </ExpandButton>
                  {isOpen ? <RunDetail id={run.id} /> : null}
                </li>
              );
            })}</ul>
            {runs.hasNextPage ? (
              <Button variant="secondary" className="mt-4" onClick={() => runs.fetchNextPage()}
                disabled={runs.isFetchingNextPage} aria-busy={runs.isFetchingNextPage}>Show more runs</Button>
            ) : null}
          </>
        );
      }}</QueryBody>
    </Card>
  );
}

function RunDetail({ id }: { id: string }) {
  const run = useFollowUpRun(id);
  const contactIds = useMemo(() => run.data?.decisions.map((d) => d.contactId) ?? [], [run.data]);
  const names = useContactNames(contactIds);
  const label = (cid: string) => nameOf(names.data?.find((i) => i.id === cid), "a customer");
  return (
    <div id={`run-${id}`} className="mt-1 rounded-md bg-inset p-3 text-sm text-fg-2" data-testid="run-detail">
      <QueryBody query={run} label="Loading the run">{(data) => data.decisions.length === 0 ? (
        <p>It looked at no requests in this run.</p>
      ) : (
        <ul className="space-y-2" aria-label="What it decided">{data.decisions.map((d) => (
          <li key={d.id} className="flex items-start gap-2" data-outcome={d.outcome}>
            {d.outcome === "drafted" ? (
              <>
                <CheckCircle size={20} aria-hidden className="mt-3 shrink-0 text-success" />
                <p>Drafted a follow-up for <Link href={`/inbox/c_${d.contactId}`} className={linkClass}>{label(d.contactId)}</Link>.
                  {" "}It waits in the Inbox for an owner&apos;s approval.</p>
              </>
            ) : (
              <>
                <MinusCircle size={20} aria-hidden className="mt-px shrink-0 text-muted" />
                <p>Skipped {label(d.contactId)}: {d.reason ? SKIP_REASONS[d.reason] : "no reason recorded"}.</p>
              </>
            )}
          </li>
        ))}</ul>
      )}</QueryBody>
    </div>
  );
}
