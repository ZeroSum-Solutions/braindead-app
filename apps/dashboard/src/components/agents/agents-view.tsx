"use client";

import { CheckCircle, MinusCircle, Robot, ShieldCheck } from "@phosphor-icons/react";
import Link from "next/link";
import { useMemo, useRef, useState, type FormEvent } from "react";
import type { FollowUpRunDetail, FollowUpStatus, UpdateFollowUpSettingsRequest } from "@zs/contracts";
import { BrowserTasksCard } from "@/components/agents/browser-tasks";
import { IntakeCard } from "@/components/agents/intake-review";
import { Button } from "@/components/ui/button";
import { EmptyState, ErrorNote, PageHeader } from "@/components/ui/states";
import {
  agentState, blockedSentence, companyCostLine, costLine, FIELD_HINTS, quietHoursLabel, readSettingsForm, RUN_STATUS,
  SKIP_REASONS, STOP_REASONS, timeZoneChoices, toSettingsForm, zoneName, type SettingsField, type SettingsForm,
} from "@/lib/agents";
import { isApiError, isSettingsChanged, type FollowUpRun } from "@/lib/api";
import { plural } from "@/lib/plural";
import { useContactNames, useDisplayZone, useFollowUpRun, useFollowUpRuns, useFollowUpStatus } from "@/lib/queries";
import { MANAGE_AGENTS, useCan } from "@/lib/session";
import { cn } from "@/lib/utils";
import {
  AgentCard, DetailRow, ErrAlert, FieldHint, firstError, focusId, KillControls, LIST_CLS, META_CLS, nameOf, Notice,
  QueryBody, RunNowSection, SelectField, StatusRow, TextField, TitledCard, ToggleRow,
  useEnv, useIntentMutation, useKillSwitch, useUserId, when,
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
export const runToast = (r: Pick<FollowUpRunDetail, "status" | "stopReason" | "drafted" | "skipped" | "considered">) => r.status === "running"
  ? "This run is not finished yet. It goes on by itself, and its drafts will wait in the Inbox." : r.status === "stopped" && r.stopReason
  ? (r.considered === 0 ? `The agent did not draft: ${STOP_REASONS[r.stopReason]}.`
    : `Stopped because ${STOP_REASONS[r.stopReason]}. ${runCounts(r)}`)
  : (r.considered === 0 ? "Run finished. No unanswered requests to follow up." : `Run finished. ${runCounts(r)}`);

export const AgentsView = () => (
  <><PageHeader title="Agents"
      description="Helpers that work for you. Nothing they write reaches a customer until an owner approves it." />
    <div className="grid grid-cols-1 items-start gap-3 lg:grid-cols-[minmax(0,1fr)_420px] lg:gap-4">
      <div className="tray grid min-w-0 gap-1.5 lg:gap-2"><FollowUpCard /><RunsCard /><BrowserTasksCard /><IntakeCard /></div>
      <div className="tray min-w-0"><SettingsCard /></div></div>
    <TemplatedKinds /></>
);

function FollowUpCard() {
  const status = useFollowUpStatus(), [runnable, setRunnable] = useState(true); // G-11: missing model returns 404 on POST /runs.
  const desc = status.data
    ? `Looks for website booking requests nobody has answered after ${plural(status.data.settings.waitHours, "hour", "hours")} `
      + "and drafts a follow-up email."
    : "Looks for website booking requests nobody has answered and drafts a follow-up email.";
  return <AgentCard icon={Robot} title="Inquiry follow-up" titleId="followup-title" testId="followup-card"
    badge={status.data ? agentState(status.data, { runnable }) : null} stateTestId="followup-state" description={desc}>
    <QueryBody query={status} label="Loading the agent">
      {(data) => <FollowUpControls status={data} runnable={runnable} onUnrunnable={() => setRunnable(false)} />}</QueryBody></AgentCard>;
}

function FollowUpControls({ status, runnable, onUnrunnable }: { status: FollowUpStatus; runnable: boolean; onUnrunnable: () => void }) {
  const { api, qc, keys, toast, inv } = useEnv(), zone = useDisplayZone(), userId = useUserId(), canManage = useCan(MANAGE_AGENTS);
  const [wholeNote, setWholeNote] = useState(false), stateLine = useRef<HTMLParagraphElement>(null);
  const focusState = () => stateLine.current?.focus(), show = (next: FollowUpStatus) => qc.setQueryData(keys.followUp, next);
  const sw = useKillSwitch({
    kill: (input, req) => api.killFollowUp(input, req), resume: (req) => api.resumeFollowUp(req), onSettled: () => inv(keys.followUp),
    onStopped: (next) => { show(next); toast(STOPPED_MESSAGE, "info"); focusState(); },
    onResumed: (next) => {
      show(next); focusState();
      toast(next.canDraft ? "Agent resumed." : "Agent resumed. It still cannot draft right now; see why above.");
    },
  });
  const run = useIntentMutation({
    fn: (_: void, req) => api.startFollowUpRun(req), intentOf: () => "run",
    onSettled: () => inv(keys.followUp, keys.followUpRuns, keys.inboxAll, keys.browser),
    onSuccess: (d) => toast(runToast(d), d.status === "completed" ? "success" : "info"),
    onError: (e) => { if (isApiError(e, "not_found")) { onUnrunnable(); focusState(); } },
  });
  const blocked = blockedSentence(status, { runnable }), cost = costLine(status), company = companyCostLine(status);
  const failure = firstError(sw.stop, sw.resume) ?? (run.isError && runnable ? run.error : null);
  const killedNote = status.killed?.note ?? null, longNote = killedNote !== null && killedNote.length > LONG_NOTE;
  return <div className="space-y-4 text-sm text-fg-2">
    {status.killed ? <div><p data-testid="followup-killed">
      Stopped by {status.killed.by === userId ? "you" : "a team member"} on {when(status.killed.at, zone)}.
      {killedNote ? <> Note: <q id="stop-note-text" className={cn("break-words", longNote && !wholeNote && "line-clamp-3")}>
        {killedNote}</q></> : null}</p>
      {longNote ? <Button variant="ghost" className="-ml-3 px-3" aria-expanded={wholeNote} aria-controls="stop-note-text"
        onClick={() => setWholeNote(!wholeNote)}>{wholeNote ? "Show less of the note" : "Show the whole note"}</Button> : null}</div>
      : null}
    <p ref={stateLine} tabIndex={-1} className="outline-none" data-testid="followup-blocked">
      {blocked ? <><span className="font-medium text-fg">Why it can&apos;t draft right now:</span> {blocked}</> : "It can draft now."}</p>
    {status.blockedBy === "disabled" && canManage ? <Button variant="secondary" data-testid="followup-turn-on"
      onClick={() => focusId("agent-enabled")}>Go to the Draft follow-ups switch</Button> : null}
    <p data-testid="followup-cost"
      className={cn("text-xs", cost.warning ? "rounded-md bg-warn-tint p-3 text-sm text-fg-2" : "text-meta")}>{cost.text}</p>
    {company ? <p data-testid="company-cost"
      className={cn("text-xs", company.warning ? "rounded-md bg-warn-tint p-3 text-sm text-fg-2" : "text-meta")}>{company.text}</p> : null}
    <Notice icon={ShieldCheck} testId="approval-note" className="text-fg-2">
      <p>Agent drafts wait in the Inbox for an owner&apos;s approval. Nothing is sent to a customer without it.</p>
      <Link href="/inbox" className={linkClass}>Open the Inbox</Link></Notice>
    <KillControls killed={status.killed !== null} canManage={canManage} sw={sw} noteId="stop-note"
      stopLabel="Stop the agent" resumeLabel="Resume" resumeReasonId="resume-reason"
      resumeReason="Only an owner can resume the agent." stopHelpId="stop-help"
      stopHelp="Stops new drafts at once. Drafts already in the Inbox stay there until someone approves or discards them." />
    {canManage ? <RunNowSection canRun={runnable && status.canDraft} pending={run.isPending} onRun={() => run.run()}
      helpId="run-help" help="Looks for unanswered requests once, now. Its drafts wait in the Inbox for approval."
      reasonId="run-reason" reason="Run now works when the agent can draft. See why above." /> : null}
    <ErrAlert error={failure} cls="" /></div>;
}

function SettingsCard() {
  const status = useFollowUpStatus(), canManage = useCan(MANAGE_AGENTS), zone = useDisplayZone();
  return (
    <TitledCard id="settings-title" title="Follow-up settings" descTestId="settings-saved" description={status.data
      ? (status.data.updatedAt ? `Last saved ${when(status.data.updatedAt, zone)}.` : "Not saved yet. These are the defaults.") : null}>
      <QueryBody query={status} rows={4} label="Loading settings">{(data) => {
        if (canManage) return <SettingsFormBody status={data} reload={async () => { await status.refetch(); }} />;
        const s = data.settings, rows: [string, string][] = [
          ["Drafting", s.enabled ? "On" : "Off"], ["Drafts per day, at most", String(s.maxDraftsPerDay)],
          ["Per customer", `${plural(s.maxDraftsPerContact, "draft", "drafts")} in ${plural(s.contactWindowHours, "hour", "hours")}`],
          ["Wait before following up", plural(s.waitHours, "hour", "hours")],
          ["Look back", plural(s.lookbackDays, "day", "days")], ["Quiet hours", quietHoursLabel(s)],
        ];
        return <div className="space-y-3"><dl className="grid grid-cols-1 gap-3 text-sm sm:grid-cols-2 lg:grid-cols-1">
            {rows.map(([term, val]) => <DetailRow key={term} term={term}>{val}</DetailRow>)}</dl>
          <p className="text-xs text-muted" data-testid="settings-owner-only">Only an owner can change these settings.</p></div>;
      }}</QueryBody>
    </TitledCard>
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
  const [invalid, setInvalid] = useState<SettingsField[]>([]), [stale, setStale] = useState(false);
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
    if (!read.ok) { setInvalid(read.fields); if (read.fields[0]) focusId(FIELD_IDS[read.fields[0]]); return; }
    setInvalid([]); setStale(false); save.run({ ...read.settings, expectedRevision: revision });
  };
  const hintId = (f: SettingsField) => (f === "quietStart" || f === "quietEnd" ? "agent-quiet-hint" : `${FIELD_IDS[f]}-hint`);
  const quietInvalid = invalid.includes("quietStart") || invalid.includes("quietEnd");
  const numField = ({ field, label, min, max }: NumberField, inGroup = false) => (
    <TextField key={field} id={FIELD_IDS[field]} label={label} labelCls={inGroup ? "font-normal" : undefined}
      type="number" inputMode="numeric" min={min} max={max} step={1} invalid={invalid.includes(field)}
      aria-describedby={hintId(field)} value={form[field]} onChange={(e) => edit({ [field]: e.target.value })}
      hint={<FieldHint id={hintId(field)} invalid={invalid.includes(field)}>{FIELD_HINTS[field]}</FieldHint>} />
  );
  return <form className="space-y-4" onSubmit={submit} noValidate aria-labelledby="settings-title">
    {stale ? <Notice tone="warn" role="alert" testId="settings-stale">{STALE_SETTINGS_MESSAGE}</Notice> : null}
    <ToggleRow id="agent-enabled" label="Draft follow-ups" help="When off, the agent drafts nothing."
      helpId="agent-enabled-help" checked={form.enabled} onCheckedChange={(enabled) => edit({ enabled })} />
    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-1">{NUMBER_FIELDS.map((i) => numField(i))}</div>
    <fieldset className="space-y-2"><legend className="text-sm font-medium text-fg-2">Per customer</legend>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">{PER_CUSTOMER_FIELDS.map((i) => numField(i, true))}</div></fieldset>
    <fieldset className="space-y-2"><legend className="text-sm font-medium text-fg-2">Quiet hours</legend>
      <div className="grid grid-cols-2 gap-3">
        {([["quietStart", "From"], ["quietEnd", "Until"]] as const).map(([field, label]) => (
          <TextField key={field} id={FIELD_IDS[field]} label={label} labelCls="font-normal" type="time" className={TIME_INPUT}
            invalid={invalid.includes(field)} aria-describedby={hintId(field)} value={form[field]}
            onChange={(e) => edit({ [field]: e.target.value })} />))}</div>
      <p id="agent-quiet-hint" className={cn("text-xs", quietInvalid ? "text-danger" : "text-meta")}>
        {quietInvalid ? "Enter both times. " : null}No drafts in this window, in the time zone below.
        {" "}The same start and end means no quiet hours.</p></fieldset>
    <SelectField id={FIELD_IDS.timeZone} label="Time zone" className="w-full" value={form.timeZone}
      invalid={invalid.includes("timeZone")} describedBy={hintId("timeZone")}
      options={zones.map((z) => [z, zoneName(z)] as [string, string])} onChange={(timeZone) => edit({ timeZone })}
      hint={<FieldHint id={hintId("timeZone")} invalid={invalid.includes("timeZone")}>Quiet hours follow this zone.</FieldHint>} />
    {invalid.length > 0 ? <p role="alert" className="text-sm text-danger">Some settings need another look.</p> : null}
    {save.isError && !isSettingsChanged(save.error) ? <ErrorNote error={save.error} /> : null}
    <Button type="submit" disabled={save.isPending} aria-busy={save.isPending}>Save settings</Button></form>;
}
function RunsCard() {
  const runs = useFollowUpRuns(), zone = useDisplayZone(), userId = useUserId(), [open, setOpen] = useState<string | null>(null);
  return <TitledCard id="runs-title" title="Recent runs" description="Each time the agent looked for requests to follow up.">
    <QueryBody query={runs} rows={3} label="Loading runs">{(data) => {
      const items = data.pages.flatMap((p) => p.items);
      if (items.length === 0) return (
        <EmptyState title="No runs yet">When the agent runs, what it drafted and skipped shows here.</EmptyState>);
      return <><ul className={LIST_CLS} aria-label="Runs">{items.map((run) => {
        const started = when(run.startedAt, zone), isOpen = open === run.id;
        return <StatusRow key={run.id} data={{ "data-run-id": run.id, "data-status": run.status }} badge={RUN_STATUS[run.status]}
          title={<span className="text-sm font-medium text-fg">Started {started}</span>}
          body={<><p className="mt-1 text-sm text-fg-2" data-testid="run-counts">{runCounts(run)}</p>
            {run.stopReason ? <p className="text-sm text-muted" data-testid="run-stop">
              Stopped because {STOP_REASONS[run.stopReason]}.</p> : null}</>}
          meta={<p className={META_CLS}>
            {run.requestedBy === null ? "Scheduled run" : run.requestedBy === userId ? "You started it" : "An owner started it"}</p>}
          open={isOpen} controls={isOpen ? `run-${run.id}` : undefined} onToggle={() => setOpen(isOpen ? null : run.id)}
          toggleLabel={<>{isOpen ? "Hide details" : "Show details"}<span className="sr-only"> of the run started {started}</span></>}
          detail={<RunDetail id={run.id} />} />;
      })}</ul>
        {runs.hasNextPage ? <Button variant="secondary" className="mt-4" onClick={() => runs.fetchNextPage()}
          disabled={runs.isFetchingNextPage} aria-busy={runs.isFetchingNextPage}>Show more runs</Button> : null}</>;
    }}</QueryBody></TitledCard>;
}
function RunDetail({ id }: { id: string }) {
  const run = useFollowUpRun(id), contactIds = useMemo(() => run.data?.decisions.map((d) => d.contactId) ?? [], [run.data]);
  const names = useContactNames(contactIds), label = (cid: string) => nameOf(names.data?.find((i) => i.id === cid), "a customer");
  return <div id={`run-${id}`} className="mt-1 rounded-md bg-inset p-3 text-sm text-fg-2" data-testid="run-detail">
    <QueryBody query={run} label="Loading the run">{(data) => data.decisions.length === 0
      ? <p>It looked at no requests in this run.</p>
      : <ul className="space-y-2" aria-label="What it decided">{data.decisions.map((d) => (
        <li key={d.id} className="flex items-start gap-2" data-outcome={d.outcome}>
          {d.outcome === "drafted" ? <><CheckCircle size={20} aria-hidden className="mt-3 shrink-0 text-success" />
            <p>Drafted a follow-up for <Link href={`/inbox/c_${d.contactId}`} className={linkClass}>{label(d.contactId)}</Link>.
              {" "}It waits in the Inbox for an owner&apos;s approval.</p></>
            : <><MinusCircle size={20} aria-hidden className="mt-px shrink-0 text-muted" />
              <p>Skipped {label(d.contactId)}: {d.reason ? SKIP_REASONS[d.reason] : "no reason recorded"}.</p></>}</li>))}</ul>}
    </QueryBody></div>;
}
