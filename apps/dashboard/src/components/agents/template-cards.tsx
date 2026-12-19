"use client";

import { Bell, PencilSimple, SealCheck, Sparkle, Star } from "@phosphor-icons/react";
import { useState, type FormEvent } from "react";
import {
  deliveryChannelSchema, TEMPLATE_SUBJECT_MAX, TEMPLATE_TIMING_HOURS, TEMPLATE_VARIABLES,
  type AgentKindStatus, type ApproveTemplateRequest, type CreateTemplateRevisionRequest, type DeliveryChannel,
  type SuggestTemplateRequest, type TemplatedKind, type TemplateRevision, type TemplateState, type UpdateAgentKindSettingsRequest,
} from "@zs/contracts";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, TrayHeader, TrayTitle } from "@/components/ui/card";
import { DisabledReason } from "@/components/ui/disabled-reason";
import { Input, Label, Textarea } from "@/components/ui/input";
import { ErrorNote } from "@/components/ui/states";
import {
  CHANNEL_LABELS, currentRevisionOf, ENABLE_NEEDS_REVIEW_LINK, KIND_COPY, kindBlockedSentence, kindRunToast,
  kindState, NEEDS_APPROVAL_NOTE, readReviewLink, readTemplateForm, revisionState, TEMPLATE_CHANGED_MESSAGE,
  TEMPLATE_STALE_MESSAGE, timingSentence, toTemplateForm, UNAPPROVES_WARNING, VARIABLE_HELP,
  type TemplateField, type TemplateForm,
} from "@/lib/agents";
import { isApiError, isSettingsChanged } from "@/lib/api";
import { useAgentKindStatus, useDisplayZone, useTemplate } from "@/lib/queries";
import { MANAGE_AGENTS, useCan } from "@/lib/session";
import { formatDay } from "@/lib/time";
import {
  AgentHeader, DetailRow, FieldHint, FLEX_WRAP, META_CLS, MUTED_CLS, Notice, QueryBody,
  RunNowSection, SelectField, ToggleRow, useEnv, useIntentMutation, useUserId, when,
} from "../customers/shared";

const PREFIX: Record<TemplatedKind, string> = { appointment_reminder: "reminder", review_request: "review" };
const ICONS = { appointment_reminder: Bell, review_request: Star } as const;
const KINDS: readonly TemplatedKind[] = ["appointment_reminder", "review_request"];
const FIELDS: readonly TemplateField[] = ["subject", "body", "timingHours"];
export const STALE_KIND_SETTINGS = "Someone else changed these settings first. The latest are shown. Try again.";

export function TemplatedKinds() {
  return (
    <section aria-labelledby="templated-title" className="tray mt-3 grid min-w-0 gap-1.5 lg:mt-4 lg:gap-2">
      <TrayHeader><div className="min-w-0">
        <TrayTitle id="templated-title">Reminders and review requests</TrayTitle>
        <p className={MUTED_CLS}>
          They send only wording an owner approved. Every send still checks the customer&apos;s consent and unsubscribes.
        </p>
      </div></TrayHeader>
      <div className="grid min-w-0 grid-cols-1 items-start gap-1.5 lg:grid-cols-2 lg:gap-2">
        {KINDS.map((kind) => <KindCard key={kind} kind={kind} />)}
      </div>
    </section>
  );
}

function KindCard({ kind }: { kind: TemplatedKind }) {
  const p = PREFIX[kind], copy = KIND_COPY[kind], canManage = useCan(MANAGE_AGENTS);
  const status = useAgentKindStatus(kind);
  const template = useTemplate(kind, canManage); // G-19: wording is owners only.
  const current = canManage && template.data ? currentRevisionOf(template.data) : undefined;
  return (
    <Card aria-labelledby={`${p}-title`} data-testid={`kind-${kind}`}>
      <AgentHeader icon={ICONS[kind]} title={copy.title} titleId={`${p}-title`}
        badge={status.data ? kindState(status.data, current) : null} stateTestId={`${p}-state`} description={copy.description} />
      <div className="space-y-4">
        <QueryBody query={status} rows={1} label={`Loading ${copy.noun}`}>
          {(data) => <KindControls kind={kind} status={data} current={current} />}
        </QueryBody>
        <div className="border-t border-border-soft pt-4">
          {!canManage
            ? <p className={MUTED_CLS} data-testid={`${p}-owner-only`}>Only an owner can see and change this wording.</p>
            : <QueryBody query={template} label="Loading the wording">
                {(data) => <TemplateSection kind={kind} state={data} />}
              </QueryBody>}
        </div>
      </div>
    </Card>
  );
}

function KindControls({ kind, status, current }: {
  kind: TemplatedKind; status: AgentKindStatus; current: TemplateRevision | null | undefined;
}) {
  const p = PREFIX[kind], copy = KIND_COPY[kind], { api, qc, keys, toast, inv } = useEnv(), canManage = useCan(MANAGE_AGENTS);
  const [problem, setProblem] = useState<string | null>(null);
  const [link, setLink] = useState<string | null>(null), [linkError, setLinkError] = useState<string | null>(null);
  const savedLink = typeof status.settings.config.reviewUrl === "string" ? status.settings.config.reviewUrl : "";
  const { enabled } = status.settings;
  const waitsForApproval = current === null || (current !== undefined && !current.approved);

  const save = useIntentMutation({
    fn: (input: UpdateAgentKindSettingsRequest, req) => api.updateAgentKindSettings(kind, input, req),
    intentOf: (input) => ({ kind, ...input }),
    onSuccess: (next, input) => {
      qc.setQueryData(keys.agentKind(kind), next); setProblem(null);
      if (input.enabled !== enabled) {
        toast(input.enabled
          ? `${copy.title} turned on.${waitsForApproval ? " Nothing is sent until an owner approves the wording." : ""}`
          : `${copy.title} turned off. Nothing more is sent.`);
      } else { setLink(null); toast("Review link saved."); }
    },
    onError: async (err, input) => {
      if (isSettingsChanged(err)) { setProblem(STALE_KIND_SETTINGS); await inv(keys.agentKind(kind)); }
      else if (isApiError(err, "validation") && kind === "review_request" && input.enabled) setProblem(ENABLE_NEEDS_REVIEW_LINK);
      else setProblem(null);
    },
  });
  const run = useIntentMutation({
    fn: (_: void, req) => api.startKindRun(kind, req), intentOf: () => ({ kind, run: true }),
    onSettled: () => inv(keys.agentKind(kind)),
    onSuccess: (d) => toast(kindRunToast(d), d.status === "stopped" ? "info" : "success"),
  });
  const s = status.settings;
  const settingsWith = (patch: Partial<UpdateAgentKindSettingsRequest>): UpdateAgentKindSettingsRequest => ({
    enabled, quietStartMinute: s.quietStartMinute, quietEndMinute: s.quietEndMinute, timeZone: s.timeZone,
    maxCostMicrosPerDay: s.maxCostMicrosPerDay, config: s.config, expectedRevision: status.revision, ...patch,
  });
  const submitLink = (e: FormEvent) => {
    e.preventDefault();
    const read = readReviewLink(link ?? savedLink);
    if (!read.ok) { setLinkError(read.message); document.getElementById("review-link")?.focus(); return; }
    setLinkError(null); setProblem(null);
    const { reviewUrl: _old, ...rest } = s.config;
    save.run(settingsWith({ config: read.reviewUrl ? { ...rest, reviewUrl: read.reviewUrl } : rest }));
  };
  const blocked = enabled ? kindBlockedSentence(status) : null;
  const help = enabled
    ? (waitsForApproval ? "Nothing is sent until an owner approves the wording." : "It sends the approved wording on its own.")
    : "When off, nothing is sent.";

  return (
    <div className="space-y-4 text-sm text-fg-2">
      <ToggleRow id={`${p}-enabled`} label={copy.sendLabel} help={help} helpId={`${p}-enabled-help`}
        checked={enabled} disabled={!canManage || save.isPending} busy={save.isPending}
        extraDescribedBy={canManage ? undefined : `${p}-switch-reason`}
        onCheckedChange={(next) => { setProblem(null); save.run(settingsWith({ enabled: next })); }} />
      {canManage ? null : <DisabledReason id={`${p}-switch-reason`}>Only an owner can turn this on or off.</DisabledReason>}
      {blocked ? (
        <p data-testid={`${p}-blocked`}><span className="font-medium text-fg">Why it can&apos;t send right now:</span> {blocked}</p>
      ) : null}
      {problem ? <Notice tone="warn" role="alert" testId={`${p}-settings-problem`}>{problem}</Notice>
        : save.isError ? <ErrorNote error={save.error} /> : null}
      {kind === "review_request" && canManage ? (
        <form className="space-y-2" onSubmit={submitLink} noValidate>
          <div>
            <Label htmlFor="review-link">Review link</Label>
            <Input id="review-link" type="url" inputMode="url" autoComplete="url" maxLength={500} placeholder="https://"
              value={link ?? savedLink} onChange={(e) => setLink(e.target.value)} disabled={save.isPending}
              aria-invalid={linkError ? true : undefined} aria-describedby="review-link-hint" />
            <FieldHint id="review-link-hint" invalid={Boolean(linkError)}>
              {linkError ?? "Where customers leave a review, starting https://. It fills in {review_link}."}
            </FieldHint>
          </div>
          <Button type="submit" variant="secondary" disabled={save.isPending} aria-busy={save.isPending}>Save review link</Button>
        </form>
      ) : null}
      {canManage ? (
        <RunNowSection canRun={status.canRun} pending={run.isPending} onRun={() => run.run()} srSuffix={copy.noun}
          helpId={`${p}-run-help`} help="Looks once, now, for appointments that are due a message."
          reasonId={`${p}-run-reason`} reason="Run now works when it is on and can send."
          error={run.isError ? run.error : undefined} />
      ) : null}
    </div>
  );
}

function TemplateSection({ kind, state }: { kind: TemplatedKind; state: TemplateState }) {
  const p = PREFIX[kind], current = currentRevisionOf(state);
  const [writing, setWriting] = useState(false), [suggestions, setSuggestions] = useState(true);
  const open = writing || current === null;
  return (
    <div className="space-y-4">
      {current ? <CurrentWording kind={kind} revision={current} formOpen={open} /> : null}
      {open ? (
        <WordingForm kind={kind} state={state} current={current} suggestions={suggestions}
          onNoSuggestions={() => setSuggestions(false)} onCancel={current ? () => setWriting(false) : undefined}
          onSaved={() => { setWriting(false); requestAnimationFrame(() => document.getElementById(`${p}-current-title`)?.focus()); }} />
      ) : (
        <div className="space-y-2">
          <Button variant="secondary" aria-expanded={false} aria-describedby={`${p}-write-note`} onClick={() => setWriting(true)}>
            <PencilSimple aria-hidden />Write new wording
          </Button>
          <p id={`${p}-write-note`} className={META_CLS} data-testid={`${p}-write-note`}>
            {current.approved ? UNAPPROVES_WARNING : NEEDS_APPROVAL_NOTE}
          </p>
        </div>
      )}
    </div>
  );
}

function CurrentWording({ kind, revision, formOpen }: { kind: TemplatedKind; revision: TemplateRevision; formOpen: boolean }) {
  const p = PREFIX[kind], { api, keys, toast, inv } = useEnv(), zone = useDisplayZone(), userId = useUserId();
  const [changed, setChanged] = useState(false), state = revisionState(revision);
  const approve = useIntentMutation({
    fn: (input: ApproveTemplateRequest, req) => api.approveTemplate(kind, input, req),
    intentOf: (input) => ({ kind, ...input }), onSettled: () => inv(keys.template(kind)),
    onSuccess: () => toast("Wording approved. It may be sent for the next 30 days."),
    onError: (e) => setChanged(isApiError(e, "conflict") || isApiError(e, "not_found")),
  });
  const sends = revision.standing?.sends ?? 0;

  return (
    <div className="space-y-3" data-testid={`${p}-current`} data-revision={revision.revision}>
      <div className={FLEX_WRAP}>
        <h3 id={`${p}-current-title`} tabIndex={-1} className="text-base font-bold text-fg outline-none">Current wording</h3>
        <span aria-live="polite"><Badge tone={state.tone} data-testid={`${p}-approval`}>{state.label}</Badge></span>
      </div>
      <p className={META_CLS}>
        Revision {revision.revision}, saved {when(revision.createdAt, zone)}{revision.createdBy === userId ? " by you" : ""}.
      </p>
      <dl className="grid grid-cols-1 gap-3 text-sm">
        <DetailRow term="Sent as">{CHANNEL_LABELS[revision.channel]}, {timingSentence(kind, revision.timingHours)}</DetailRow>
        {KIND_COPY[kind].condition !== null
          ? <DetailRow term="Only when"><span data-testid={`${p}-condition`}>{KIND_COPY[kind].condition}</span></DetailRow> : null}
        {revision.subject !== null ? <DetailRow term="Subject"><span className="break-words">{revision.subject}</span></DetailRow> : null}
        <DetailRow term="Message">
          <span className="mt-1 block rounded-md bg-inset p-3 break-words whitespace-pre-wrap"
            data-testid={`${p}-body`}>{revision.body}</span>
        </DetailRow>
      </dl>
      {revision.approved && revision.standing ? (
        <Notice tone="success" testId={`${p}-approved-note`}>
          Approved until {formatDay(revision.standing.expiresAt, zone)}. Used for {sends} {sends === 1 ? "message" : "messages"} so far.
          Every send still checks the customer&apos;s consent and unsubscribes.
        </Notice>
      ) : (
        <div className="space-y-2">
          <Button variant={formOpen ? "secondary" : "primary"} disabled={approve.isPending} aria-busy={approve.isPending}
            aria-describedby={`${p}-approve-help`}
            onClick={() => { setChanged(false); approve.run({ revision: revision.revision, contentDigest: revision.contentDigest }); }}>
            <SealCheck aria-hidden />Approve this wording
          </Button>
          <p id={`${p}-approve-help`} className={META_CLS}>
            Lets it send exactly this wording for 30 days. Any change to the wording needs approval again.
          </p>
        </div>
      )}
      {changed ? <Notice tone="warn" role="alert" testId={`${p}-changed`}>{TEMPLATE_CHANGED_MESSAGE}</Notice>
        : approve.isError ? <ErrorNote error={approve.error} /> : null}
    </div>
  );
}

function WordingForm({ kind, state, current, suggestions, onNoSuggestions, onCancel, onSaved }: {
  kind: TemplatedKind; state: TemplateState; current: TemplateRevision | null; suggestions: boolean;
  onNoSuggestions: () => void; onCancel: (() => void) | undefined; onSaved: () => void;
}) {
  const p = PREFIX[kind], range = TEMPLATE_TIMING_HOURS[kind], { api, qc, keys, toast, inv } = useEnv();
  const [form, setForm] = useState<TemplateForm>(() => toTemplateForm(kind, current));
  const [errors, setErrors] = useState<Partial<Record<TemplateField, string>>>({});
  const [stale, setStale] = useState(false);
  // Moves only on stale reload so background refetches never overwrite unread wording.
  const [baseline, setBaseline] = useState(state.currentRevision);
  const edit = (patch: Partial<TemplateForm>) => setForm((b) => ({ ...b, ...patch }));
  const fieldId = (f: TemplateField) => `${p}-${f === "timingHours" ? "timing" : f}`;

  const save = useIntentMutation({
    fn: (input: CreateTemplateRevisionRequest, req) => api.createTemplateRevision(kind, input, req),
    intentOf: (input) => ({ kind, ...input }),
    onSuccess: (next) => {
      qc.setQueryData(keys.template(kind), next); setStale(false); onSaved();
      toast(`New wording saved as revision ${next.currentRevision}. Nothing is sent until an owner approves it.`);
    },
    onError: async (error) => {
      if (!isSettingsChanged(error)) return;
      setStale(true); await inv(keys.template(kind));
      const latest = qc.getQueryData<TemplateState>(keys.template(kind));
      if (latest) setBaseline(latest.currentRevision);
    },
  });
  const suggest = useIntentMutation({
    fn: (input: SuggestTemplateRequest, req) => api.suggestTemplate(kind, input, req),
    intentOf: (input) => ({ kind, ...input }),
    onSuccess: (s) => {
      edit({ channel: s.channel, subject: s.subject ?? "", body: s.body }); setErrors({});
      toast("Suggested wording filled in. Read it, change what you like, then save it.");
    },
    onError: (e) => { if (isApiError(e, "not_found")) onNoSuggestions(); },
  });

  const busy = save.isPending || suggest.isPending;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const read = readTemplateForm(kind, form, baseline);
    if (!read.ok) {
      setErrors(read.errors);
      const first = FIELDS.find((f) => read.errors[f]);
      if (first) document.getElementById(fieldId(first))?.focus();
      return;
    }
    setErrors({}); setStale(false); save.run(read.request);
  };
  const fp = (f: TemplateField) => ({
    id: fieldId(f), "aria-invalid": errors[f] ? true : undefined, "aria-describedby": `${fieldId(f)}-hint`,
  });
  const hint = (f: TemplateField, text: string) => (
    <FieldHint id={`${fieldId(f)}-hint`} invalid={Boolean(errors[f])}>{errors[f] ?? text}</FieldHint>
  );

  return (
    <form id={`${p}-form`} className="space-y-4" onSubmit={submit} noValidate aria-labelledby={`${p}-form-title`}>
      <div>
        <h3 id={`${p}-form-title`} className="text-base font-bold text-fg">{current ? "Write new wording" : "Write the wording"}</h3>
        {current ? null : (
          <p data-testid={`${p}-none`} className="mt-1 text-sm text-fg-2">No wording yet. Write the message it sends below.</p>
        )}
      </div>
      {stale ? <Notice tone="warn" role="alert" testId={`${p}-stale`}>{TEMPLATE_STALE_MESSAGE}</Notice> : null}
      {current?.approved ? <Notice tone="warn" testId={`${p}-unapproves`}>{UNAPPROVES_WARNING}</Notice> : null}
      <SelectField id={`${p}-channel`} label="Send as" className="w-full" value={form.channel}
        options={deliveryChannelSchema.options.map((ch) => [ch, CHANNEL_LABELS[ch]] as [string, string])}
        onChange={(v) => edit({ channel: v as DeliveryChannel })} />
      {form.channel === "email" ? (
        <div>
          <Label htmlFor={fieldId("subject")}>Subject</Label>
          <Input {...fp("subject")} maxLength={TEMPLATE_SUBJECT_MAX} value={form.subject}
            onChange={(e) => edit({ subject: e.target.value })} />
          {hint("subject", "One line. Variables work here too.")}
        </div>
      ) : null}
      <div>
        <Label htmlFor={fieldId("body")}>Message</Label>
        <Textarea {...fp("body")} className="resize-y" rows={6} value={form.body} onChange={(e) => edit({ body: e.target.value })} />
        {hint("body", form.channel === "sms"
          ? "Up to 1,530 characters once the variables are filled in. Use only the variables below."
          : "Plain text. Use only the variables below; each is filled in for every customer.")}
      </div>
      <div>
        <p className="text-sm font-semibold text-fg-2" id={`${p}-variables-title`}>Variables you can use</p>
        <ul className="mt-1 space-y-1 text-sm text-fg-2" aria-labelledby={`${p}-variables-title`} data-testid={`${p}-variables`}>
          {TEMPLATE_VARIABLES[kind].map((name) => (
            <li key={name}>
              <code className="rounded-sm bg-inset px-1.5 py-0.5 font-mono text-xs text-fg">{`{${name}}`}</code> {VARIABLE_HELP[name]}
            </li>
          ))}
        </ul>
      </div>
      <div>
        <Label htmlFor={fieldId("timingHours")}>{KIND_COPY[kind].timingLabel}</Label>
        <Input {...fp("timingHours")} className="max-w-40" type="number" inputMode="numeric" min={range.min} max={range.max} step={1}
          value={form.timingHours} onChange={(e) => edit({ timingHours: e.target.value })} />
        {hint("timingHours", `A whole number of hours from ${range.min} to ${range.max}.`)}
      </div>
      {current?.approved ? null : <p className={META_CLS}>{NEEDS_APPROVAL_NOTE}</p>}
      {Object.keys(errors).length > 0 ? <p role="alert" className="text-sm text-danger">Some of the wording needs another look.</p> : null}
      {save.isError && !stale ? <ErrorNote error={save.error} /> : null}
      {suggest.isError && !isApiError(suggest.error, "not_found") ? <ErrorNote error={suggest.error} /> : null}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={busy} aria-busy={save.isPending}>Save new wording</Button>
        {suggestions ? (
          <Button variant="secondary" disabled={busy} aria-busy={suggest.isPending} onClick={() => suggest.run({ channel: form.channel })}>
            <Sparkle aria-hidden />Suggest wording
          </Button>
        ) : null}
        {onCancel ? <Button variant="ghost" onClick={onCancel} disabled={busy}>Cancel</Button> : null}
      </div>
    </form>
  );
}
