"use client";

import { ArrowDown, ArrowUp, ArrowsClockwise, PencilSimple } from "@phosphor-icons/react";
import Link from "next/link";
import { useEffect, useId, useMemo, useState, type CSSProperties, type FormEvent } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Input, Label, Select } from "@/components/ui/input";
import { EmptyState, ErrorNote, IncompleteNote, LoadingRows } from "@/components/ui/states";
import { isApiError, isDealChanged, type DealSummary, type ListResult, type PipelineSummary } from "@/lib/api";
import { LEAD_SOURCE_LABELS } from "@/lib/lead-sources";
import { browserZone, useContactNames, useDeals, usePipelines } from "@/lib/queries";
import { formatDay } from "@/lib/time";
import { cn, formatMinor, relativeTime } from "@/lib/utils";
import { DealDetailsDialog } from "./deal-details-dialog";
import { isConflict, META_CLS, nameOf, QueryBody, SelectField, useEnv, useIntentMutation, useResetOnOpen } from "./shared";

type DealMove = { dealId: string; pipelineId: string; stageId: string; expectedRevision: number };
type Outcome = "open" | "won" | "lost";
type StageOp =
  | { kind: "create"; pipelineId: string; name: string; outcome: Outcome }
  | { kind: "rename"; stageId: string; name: string }
  | { kind: "reorder"; pipelineId: string; stageIds: string[]; focus: string }
  | { kind: "archive"; stageId: string; name: string; moveDealsTo: string | null }
  | { kind: "restore"; stageId: string; name: string };

const NAME_MAX = 100; // Server counts UTF-16 code units (zod `.max(100)`).
const STALE_REASONS = new Set(["stage_set_changed", "stage_archived", "stage_limit", "last_stage", "name_in_use"]);
const OUTCOME_OPTS: [Outcome, string][] = [["open", "Open"], ["won", "Won (a deal here counts as won)"], ["lost", "Lost"]];

export const staleDealMessage = (title: string) => `Someone changed ${title}. Reloaded.`;
export const RELOAD_FAILED_MESSAGE =
  "Someone changed this deal, but the board could not reload. You can move it again once it has.";

const outcomeNote = (from: Outcome, to: Outcome | undefined) => to === undefined || from === to ? null
  : to === "won" ? "Deals moved into a won stage count as won today. Automations do not run for this move."
  : from === "won" ? "Deals moved out of a won stage lose their won date, and Home revenue drops." : null;

const focusTo = (id: string, tries = 20): number => requestAnimationFrame(() => {
  const el = document.getElementById(id);
  if (el instanceof HTMLButtonElement && el.disabled && tries > 0) focusTo(id, tries - 1);
  else el?.focus();
});

function DealCard({ deal, pipeline, contactName, onMove, onEdit, moving, blockedBy, zone }: {
  deal: DealSummary; pipeline: PipelineSummary; contactName: string; moving: boolean; blockedBy: string | null; zone: string;
  onMove: (deal: DealSummary, stageId: string) => void; onEdit: (deal: DealSummary) => void;
}) {
  const selectId = `stage-${deal.id}`;
  return (
    <li className="card p-3" data-deal-id={deal.id} aria-busy={moving}>
      <p className="text-sm font-medium break-words text-fg">{deal.title}</p>
      <p className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-fg-2">
        <span className="tabular font-medium" data-testid="deal-value">
          {deal.value ? formatMinor(deal.value.amountMinor, deal.value.currency) : "No value yet"}
        </span>
        <span data-testid="deal-source">{deal.leadSource ? `From ${LEAD_SOURCE_LABELS[deal.leadSource]}` : "Source not set"}</span>
        {deal.wonAt ? <span className="font-medium text-fg" data-testid="deal-won">Won {formatDay(deal.wonAt, zone)}</span> : null}
      </p>
      <Link href={`/customers/${deal.contactId}`}
        className="mt-0.5 inline-flex min-h-11 max-w-full items-center text-sm break-words text-accent
          underline-offset-4 hover:underline">{contactName}</Link>
      <div className="mt-2 flex items-center justify-between gap-2 lg:flex-col lg:items-stretch lg:gap-1">
        <label htmlFor={selectId} className="text-xs font-medium text-fg-2">Stage<span className="sr-only"> of {deal.title}</span></label>
        <Select id={selectId} value={deal.stageId} disabled={moving || blockedBy !== null} aria-describedby={blockedBy ?? undefined}
          onChange={(e) => onMove(deal, e.target.value)}
          className="min-w-0 flex-1 pr-8 lg:w-full lg:flex-none lg:pr-1 lg:pl-2.5">
          {pipeline.stages.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
        </Select>
      </div>
      <div className="mt-1 flex flex-wrap items-center justify-between gap-x-2">
        <p className={META_CLS}>Updated {relativeTime(deal.updatedAt).toLowerCase()}</p>
        <Button variant="ghost" className="-mr-2 ml-auto" disabled={moving} aria-label={`Edit details of ${deal.title}`}
          onClick={() => onEdit(deal)}>Details</Button>
      </div>
    </li>
  );
}

export function PipelineBoard() {
  const pipelines = usePipelines();
  const [chosen, setChosen] = useState<string | null>(null);
  return (
    <QueryBody query={pipelines} rows={5} label="Loading pipeline">{(list) => {
      const pipeline = list.find((i) => i.id === chosen) ?? list[0];
      return (
        <section aria-labelledby="pipeline-title">
          <h2 id="pipeline-title" className="sr-only">Pipeline</h2>
          {list.length > 1 && pipeline ? (
            <SelectField id="pipeline-choice" label="Pipeline" value={pipeline.id} onChange={setChosen}
              wrapCls="mb-4 max-w-xs" options={list.map((i) => [i.id, i.name] as [string, string])} />
          ) : null}
          {!pipeline ? <EmptyState title="No pipeline yet">Once a pipeline is set up, each deal shows here under its stage.</EmptyState>
            : pipeline.stages.length === 0 ? <NoStages pipeline={pipeline} />
            : <StageBoard key={pipeline.id} pipeline={pipeline} />}
        </section>
      );
    }}</QueryBody>
  );
}

function NoStages({ pipeline }: { pipeline: PipelineSummary }) {
  const [editing, setEditing] = useState(false);
  return (
    <>
      <EmptyState title={`${pipeline.name} has no stages yet`}>
        Its deals show here once the pipeline has stages to move them through.
      </EmptyState>
      <div className="mt-3 flex justify-center">
        <Button variant="secondary" onClick={() => setEditing(true)}><PencilSimple aria-hidden /> Edit stages</Button>
      </div>
      <StageEditorDialog pipeline={pipeline} dealCounts={new Map()} open={editing} onOpenChange={setEditing} />
    </>
  );
}

function StageBoard({ pipeline }: { pipeline: PipelineSummary }) {
  const { api, qc, keys, toast, inv } = useEnv();
  const dealQuery = useMemo(() => ({ pipelineId: pipeline.id }), [pipeline.id]);
  const deals = useDeals(dealQuery);
  const contactIds = useMemo(() => deals.data?.items.map((d) => d.contactId) ?? [], [deals.data]);
  const contacts = useContactNames(contactIds);
  const [stageFilter, setStageFilter] = useState<string | null>(null);
  const [stale, setStale] = useState<string | null>(null);
  const [reloadNeeded, setReloadNeeded] = useState<{ dealId: string; title: string; since: number } | null>(null);
  const [refocus, setRefocus] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ dealId: string; open: boolean } | null>(null);
  const [editingStages, setEditingStages] = useState(false);
  const zone = browserZone();
  const names = useMemo(() => new Map(contacts.data?.map((c) => [c.id, nameOf(c, "Customer")]) ?? []), [contacts.data]);

  const move = useIntentMutation({
    fn: (request: DealMove, req) => api.moveDealStage(request, req),
    onSettled: (_u, _e, r) => setRefocus(r.dealId),
    onSuccess: async (updated) => {
      setStale(null);
      qc.setQueryData<ListResult<DealSummary>>(keys.deals(dealQuery), (cur) => cur && {
        ...cur, items: cur.items.map((i) => (i.id === updated.id ? { ...i, ...updated } : i)),
      });
      await inv(keys.dealsAll);
      void inv(keys.resultsAll);
      setStageFilter(updated.stageId);
      toast(`Moved to ${pipeline.stages.find((i) => i.id === updated.stageId)?.name ?? "the new stage"}.`);
    },
    onError: async (error, request) => {
      if (isConflict(error, "stage_archived")) void inv(keys.pipelines);
      const since = Date.now();
      const ok = await qc.invalidateQueries({ queryKey: keys.dealsAll }, { throwOnError: true }).then(() => true, () => false);
      if (!isDealChanged(error)) return;
      const title = deals.data?.items.find((i) => i.id === request.dealId)?.title ?? "this deal";
      const state = qc.getQueryState(keys.deals(dealQuery));
      if (ok && state?.status === "success" && state.dataUpdatedAt >= since) {
        setStale(title); toast(staleDealMessage(title), "info");
      } else { setStale(null); setReloadNeeded({ dealId: request.dealId, title, since }); }
    },
  });

  useEffect(() => {
    if (!reloadNeeded || deals.isFetching || deals.status !== "success" || deals.dataUpdatedAt < reloadNeeded.since) return;
    setReloadNeeded(null); setStale(reloadNeeded.title); toast(staleDealMessage(reloadNeeded.title), "info");
  }, [reloadNeeded, deals.isFetching, deals.status, deals.dataUpdatedAt, toast]);
  useEffect(() => {
    if (!refocus || move.isPending) return;
    if (!document.activeElement || document.activeElement === document.body) document.getElementById(`stage-${refocus}`)?.focus();
    setRefocus(null);
  }, [refocus, move.isPending]);

  if (deals.isPending) return <LoadingRows rows={5} label="Loading pipeline" />;
  if (deals.isError && !deals.data) return <ErrorNote error={deals.error} retry={() => deals.refetch()} />;

  const stages = pipeline.stages;
  const editingDeal = editing ? deals.data.items.find((i) => i.id === editing.dealId) : undefined;
  const activeStage = stages.find((s) => s.id === stageFilter)?.id ?? stages[0]!.id;
  const dealCounts = new Map<string, number>();
  for (const d of deals.data.items) dealCounts.set(d.stageId, (dealCounts.get(d.stageId) ?? 0) + 1);
  const moveError = move.isError && !isDealChanged(move.error) ? move.error : null;
  const refreshError = deals.isError && !moveError && !reloadNeeded ? deals.error : null;

  return (
    <div data-fetching={deals.isFetching || undefined}>
      {stale !== null ? (
        <div role="alert" className="mb-4 flex items-center gap-3 rounded-md bg-accent-tint p-3 text-sm text-fg">
          <ArrowsClockwise size={20} aria-hidden className="shrink-0 text-accent" /><p>{staleDealMessage(stale)}</p>
        </div>
      ) : null}
      {reloadNeeded ? (
        <div id="deal-reload-needed" className="mb-4 space-y-2">
          <p className="text-sm text-fg-2">{RELOAD_FAILED_MESSAGE}</p>
          <ErrorNote error={deals.error} retry={() => deals.refetch()} />
        </div>
      ) : null}
      {moveError ? <div className="mb-4"><ErrorNote error={moveError} /></div> : null}
      {refreshError ? <div className="mb-4"><ErrorNote error={refreshError} retry={() => deals.refetch()} /></div> : null}
      <IncompleteNote list={deals.data} />
      <div className="mb-3 flex justify-end">
        <Button variant="secondary" onClick={() => setEditingStages(true)}><PencilSimple aria-hidden /> Edit stages</Button>
      </div>
      <div role="group" aria-label="Stage" className="mb-3 flex flex-wrap gap-2 py-1 lg:hidden">
        {stages.map((s) => {
          const active = s.id === activeStage;
          return (
            <button key={s.id} type="button" aria-pressed={active} onClick={() => setStageFilter(s.id)} className={cn(
              "flex min-h-11 shrink-0 items-center gap-2 rounded-pill px-4 text-sm font-medium transition-quick",
              active ? "bg-accent-tint text-accent-ink ring-2 ring-inset ring-accent" : "bg-surface text-fg-2 shadow-ring hover:bg-inset",
            )}>
              {s.name}<span className={cn("tabular text-xs", active ? "text-accent" : "text-meta")}>{dealCounts.get(s.id) ?? 0}</span>
            </button>
          );
        })}
      </div>
      <div className="grid grid-cols-1 gap-4 lg:-m-1 lg:grid-cols-[repeat(var(--stages),minmax(9rem,1fr))] lg:gap-3
        lg:overflow-x-auto lg:p-1" style={{ "--stages": stages.length } as CSSProperties}>
        {stages.map((s) => {
          const items = deals.data.items.filter((d) => d.stageId === s.id);
          return (
            <div key={s.id} className={cn(s.id === activeStage ? "block" : "hidden", "lg:block")} data-stage={s.name}>
              <h3 className="mb-2 hidden items-baseline justify-between text-sm font-medium text-fg-2 lg:flex">
                {s.name}<span className="tabular text-xs text-meta">{items.length}</span>
              </h3>
              {items.length === 0
                ? <p className="rounded-md border border-dashed border-border p-4 text-sm text-meta">No deals here.</p>
                : <ul className="space-y-2">{items.map((d) => (
                    <DealCard key={d.id} deal={d} pipeline={pipeline} contactName={names.get(d.contactId) ?? "Customer"}
                      moving={move.isPending && move.variables?.dealId === d.id}
                      blockedBy={reloadNeeded?.dealId === d.id ? "deal-reload-needed" : null} zone={zone}
                      onMove={(t, stageId) => move.mutate({
                        dealId: t.id, pipelineId: t.pipelineId, stageId, expectedRevision: t.revision,
                      })}
                      onEdit={(t) => setEditing({ dealId: t.id, open: true })} />
                  ))}</ul>}
            </div>
          );
        })}
      </div>
      <StageEditorDialog pipeline={pipeline} dealCounts={dealCounts} open={editingStages} onOpenChange={setEditingStages} />
      {editingDeal ? (
        <DealDetailsDialog deal={editingDeal} open={editing?.open ?? false}
          onOpenChange={(open) => setEditing((cur) => cur && { ...cur, open })}
          onSaved={(u) => qc.setQueryData<ListResult<DealSummary>>(keys.deals(dealQuery), (cur) => cur && {
            ...cur, items: cur.items.map((i) => (i.id === u.id && i.revision < u.revision ? u : i)),
          })} />
      ) : null}
    </div>
  );
}

function StageEditorDialog({ pipeline, dealCounts, open, onOpenChange }: {
  pipeline: PipelineSummary; dealCounts: ReadonlyMap<string, number>; open: boolean; onOpenChange: (open: boolean) => void;
}) {
  const { api, qc, keys, toast, inv } = useEnv();
  const nameId = useId(), outcomeId = useId();
  const [newName, setNewName] = useState(""), [newOutcome, setNewOutcome] = useState<Outcome>("open");
  const [renaming, setRenaming] = useState<{ id: string; value: string } | null>(null);
  const [archiving, setArchiving] = useState<{ id: string; to: string; ask: boolean } | null>(null);
  const stages = pipeline.stages;

  const edit = useIntentMutation({
    fn: (op: StageOp, req) => {
      if (op.kind === "create") return api.createStage({ pipelineId: op.pipelineId, name: op.name, outcome: op.outcome }, req);
      if (op.kind === "rename") return api.renameStage({ stageId: op.stageId, name: op.name }, req);
      if (op.kind === "reorder") return api.reorderStages({ pipelineId: op.pipelineId, stageIds: op.stageIds }, req);
      if (op.kind === "archive") return api.archiveStage({ stageId: op.stageId, moveDealsTo: op.moveDealsTo }, req);
      return api.restoreStage({ stageId: op.stageId }, req);
    },
    onSuccess: async (result, op) => {
      await qc.cancelQueries({ queryKey: keys.pipelines });
      qc.setQueryData<PipelineSummary[]>(keys.pipelines, (list) => list?.map((i) => (i.id === result.id ? result : i)));
      void inv(keys.pipelines);
      if (op.kind === "archive") {
        if (op.moveDealsTo !== null) {
          qc.setQueriesData<ListResult<DealSummary>>({ queryKey: keys.dealsAll }, (l) => l && {
            ...l, items: l.items.map((d) => (d.stageId === op.stageId ? { ...d, stageId: op.moveDealsTo!, revision: d.revision + 1 } : d)),
          });
        }
        void inv(keys.dealsAll, keys.resultsAll);
      }
      const after = {
        create: () => { setNewName(""); toast(`Added ${op.kind === "create" ? op.name : ""}.`); focusTo(nameId); },
        rename: () => { setRenaming(null); toast(`Renamed to ${op.kind === "rename" ? op.name : ""}.`);
          if (op.kind === "rename") focusTo(`stage-rename-${op.stageId}`); },
        reorder: () => { if (op.kind === "reorder") focusTo(op.focus); },
        archive: () => { setArchiving(null); toast(`Archived ${op.kind === "archive" ? op.name : ""}.`); focusTo(nameId); },
        restore: () => { if (op.kind === "restore") { toast(`Restored ${op.name}.`); focusTo(`stage-rename-${op.stageId}`); } },
      };
      after[op.kind]();
    },
    onError: (err, op) => {
      if (!isApiError(err, "conflict")) return;
      if (err.reason && STALE_REASONS.has(err.reason)) void inv(keys.pipelines);
      if (err.reason === "stage_has_deals" && op.kind === "archive") {
        const other = stages.find((s) => s.id !== op.stageId);
        if (other) setArchiving({ id: op.stageId, to: other.id, ask: true });
      }
    },
  });
  const busy = edit.isPending;
  const close = (next: boolean) => { if (next || !busy) onOpenChange(next); };
  useResetOnOpen(open, () => { setNewName(""); setNewOutcome("open"); setRenaming(null); setArchiving(null); edit.reset(); });

  const moveStage = (index: number, by: -1 | 1) => {
    const ids = stages.map((s) => s.id);
    const [moved] = ids.splice(index, 1);
    const target = index + by;
    ids.splice(target, 0, moved!);
    const dir = target === 0 ? "down" : target === stages.length - 1 ? "up" : by === -1 ? "up" : "down";
    edit.mutate({ kind: "reorder", pipelineId: pipeline.id, stageIds: ids, focus: `stage-${dir}-${moved}` });
  };
  const submitNew = (e: FormEvent) => {
    e.preventDefault();
    if (newName.trim()) edit.mutate({ kind: "create", pipelineId: pipeline.id, name: newName.trim(), outcome: newOutcome });
  };
  const newTrimmed = newName.trim(), newTooLong = newTrimmed.length > NAME_MAX;

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent title="Edit stages" description={`${pipeline.name}. Each change saves as you make it.`}
        footer={<div className="flex justify-end"><Button disabled={busy} onClick={() => close(false)}>Done</Button></div>}>
        <div className="space-y-5" aria-busy={busy}>
          <ul className="space-y-2" aria-label="Stages">
            {stages.map((s, idx) => {
              const count = dealCounts.get(s.id) ?? 0;
              const others = stages.filter((i) => i.id !== s.id);
              const note = archiving?.id === s.id ? outcomeNote(s.outcome, others.find((i) => i.id === archiving.to)?.outcome) : null;
              return (
                <li key={s.id} data-stage-row={s.name} className="rounded-md bg-inset px-3 py-2">
                  {renaming?.id === s.id ? (
                    <form className="flex flex-wrap items-center gap-2" onSubmit={(e) => {
                      e.preventDefault();
                      const n = renaming.value.trim();
                      if (n && n !== s.name) edit.mutate({ kind: "rename", stageId: s.id, name: n }); else setRenaming(null);
                    }}>
                      <Input aria-label={`New name for ${s.name}`} value={renaming.value} maxLength={NAME_MAX * 2} autoFocus
                        disabled={busy} className="min-w-0 flex-1" onChange={(e) => setRenaming({ id: s.id, value: e.target.value })} />
                      <Button type="submit" disabled={busy || !renaming.value.trim() || renaming.value.trim().length > NAME_MAX}>
                        Save
                      </Button>
                      <Button variant="ghost" disabled={busy} onClick={() => setRenaming(null)}>Cancel</Button>
                    </form>
                  ) : (
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <div className="flex min-w-0 basis-full flex-wrap items-center gap-x-2 gap-y-0.5 sm:flex-1 sm:basis-0">
                        <span className="min-w-0 break-words text-sm font-medium text-fg [overflow-wrap:anywhere]">{s.name}</span>
                        {s.outcome !== "open" ? (
                          <Badge tone={s.outcome === "won" ? "success" : "neutral"}>{s.outcome === "won" ? "Won" : "Lost"}</Badge>
                        ) : null}
                        <span className={`tabular ${META_CLS}`}>{count === 1 ? "1 deal" : `${count} deals`}</span>
                      </div>
                      <div className="flex items-center gap-1">
                        <Button variant="ghost" size="icon" id={`stage-up-${s.id}`} disabled={busy || idx === 0}
                          aria-label={`Move ${s.name} earlier`} onClick={() => moveStage(idx, -1)}><ArrowUp aria-hidden /></Button>
                        <Button variant="ghost" size="icon" id={`stage-down-${s.id}`} disabled={busy || idx === stages.length - 1}
                          aria-label={`Move ${s.name} later`} onClick={() => moveStage(idx, 1)}><ArrowDown aria-hidden /></Button>
                        <Button variant="ghost" id={`stage-rename-${s.id}`} disabled={busy} aria-label={`Rename ${s.name}`}
                          onClick={() => setRenaming({ id: s.id, value: s.name })}>Rename</Button>
                        <Button variant="ghost" disabled={busy || others.length === 0} aria-label={`Archive ${s.name}`}
                          onClick={() => others[0] && setArchiving({ id: s.id, to: others[0].id, ask: count > 0 })}>Archive</Button>
                      </div>
                    </div>
                  )}
                  {archiving?.id === s.id ? (
                    <div className="mt-2 space-y-2 border-t border-border pt-2" role="group" aria-label={`Archive ${s.name}`}>
                      <p className="text-sm text-fg-2">
                        {archiving.ask
                          ? (count > 0 ? `${count === 1 ? "1 deal is" : `${count} deals are`} in ${s.name}. Choose where they go.`
                              : `Deals are still in ${s.name}. Choose where they go.`)
                          : `${s.name} leaves the board. You can restore it later.`}
                      </p>
                      {archiving.ask ? (
                        <div className="space-y-2">
                          <SelectField id={`archive-to-${s.id}`} label="Move its deals to" value={archiving.to} disabled={busy}
                            className="w-full" options={others.map((i) => [i.id, i.name] as [string, string])}
                            onChange={(to) => setArchiving({ id: s.id, to, ask: true })} />
                          {note ? <p className="text-sm text-fg-2">{note}</p> : null}
                        </div>
                      ) : null}
                      <div className="flex flex-wrap justify-end gap-2">
                        <Button variant="ghost" disabled={busy} onClick={() => setArchiving(null)}>Keep stage</Button>
                        <Button variant="danger" disabled={busy} onClick={() => edit.mutate({
                          kind: "archive", stageId: s.id, name: s.name, moveDealsTo: archiving.ask ? archiving.to : null,
                        })}>Archive stage</Button>
                      </div>
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
          <form onSubmit={submitNew} className="space-y-2" aria-label="Add a stage">
            <div className="flex flex-wrap items-end gap-2">
              <div className="min-w-0 flex-1 basis-40">
                <Label htmlFor={nameId}>New stage</Label>
                <Input id={nameId} value={newName} maxLength={NAME_MAX * 2} placeholder="For example, Quote sent"
                  aria-invalid={newTooLong || undefined} disabled={busy} onChange={(e) => setNewName(e.target.value)} />
              </div>
              <SelectField id={outcomeId} label="Counts as" value={newOutcome} disabled={busy} options={OUTCOME_OPTS}
                onChange={(v) => setNewOutcome(v as Outcome)} />
              <Button type="submit" disabled={busy || !newTrimmed || newTooLong}>Add stage</Button>
            </div>
            {newTooLong ? <p role="alert" className="text-sm text-danger">Keep it to {NAME_MAX} characters.</p> : null}
          </form>
          {pipeline.archivedStages.length > 0 ? (
            <section aria-labelledby={`${nameId}-archived`}>
              <h3 id={`${nameId}-archived`} className="mb-2 text-sm font-semibold text-fg-2">Archived stages</h3>
              <ul className="space-y-2">{pipeline.archivedStages.map((s) => (
                <li key={s.id} data-archived-stage={s.name}
                  className="flex items-center justify-between gap-2 rounded-md bg-inset px-3 py-1">
                  <span className="min-w-0 break-words text-sm text-fg-2">{s.name}</span>
                  <Button variant="ghost" disabled={busy} aria-label={`Restore ${s.name}`}
                    onClick={() => edit.mutate({ kind: "restore", stageId: s.id, name: s.name })}>Restore</Button>
                </li>
              ))}</ul>
            </section>
          ) : null}
          {edit.isError ? <ErrorNote error={edit.error} /> : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}
