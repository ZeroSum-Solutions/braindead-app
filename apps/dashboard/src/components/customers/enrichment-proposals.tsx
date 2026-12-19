"use client";

import { ArrowRight, Check, Minus } from "@phosphor-icons/react";
import type { EnrichmentField, EnrichmentProposal } from "@zs/contracts";
import Link from "next/link";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardHeader, CardTitle } from "@/components/ui/card";
import { EmptyState, ErrorNote, PageHeader } from "@/components/ui/states";
import { isApiError, type EnrichmentApi, type EnrichmentDecision } from "@/lib/api";
import { useIntentKey, type IntentKeys } from "@/lib/intent-key";
import { browserZone, useEnrichmentProposals } from "@/lib/queries";
import { useCan } from "@/lib/session";
import { formatDay } from "@/lib/time";
import { relativeTime } from "@/lib/utils";
import { BackLink, LIST_CLS, META_CLS, QueryBody, ROW_CLS, toggleSet, useEnv } from "./shared";

// E-14: untrusted values render as React text only, never as live links.
export const FIELD_LABEL: Readonly<Record<EnrichmentField, string>> = {
  name: "Company", domain: "Website", industry: "Industry", description: "About", employees: "Employees",
  founded: "Founded", location: "Location", linkedin_url: "LinkedIn",
};
export interface DecideOutcome { done: string[]; failed: Map<string, unknown> }
export interface DecisionToast { message: string; tone: "success" | "info" | "danger" }

export async function decideProposals(
  api: Pick<EnrichmentApi, "decideEnrichmentProposal">, approvalIds: readonly string[],
  decision: EnrichmentDecision, intents: IntentKeys,
): Promise<DecideOutcome> {
  const outcome: DecideOutcome = { done: [], failed: new Map() };
  for (const approvalId of approvalIds) {
    const intent = { approvalId, decision };
    try {
      await api.decideEnrichmentProposal(approvalId, decision, { idempotencyKey: intents.keyFor(intent) });
      intents.settle(intent); outcome.done.push(approvalId);
    } catch (error) { intents.settle(intent, error); outcome.failed.set(approvalId, error); }
  }
  return outcome;
}

const WEEK_MS = 7 * 86_400_000;
const nameOf = (p: EnrichmentProposal) => p.contactName?.trim() || "this customer";
const what = (p: EnrichmentProposal) => `${FIELD_LABEL[p.field]} for ${nameOf(p)}`;
const reasonOf = (e: unknown) => (isApiError(e) ? e.message : "Something went wrong. Try again.");
const source = (p: EnrichmentProposal) =>
  `Found by ${p.provider === "treg" ? "Treg" : p.provider}, ${Date.now() - Date.parse(p.fetchedAt) < WEEK_MS
    ? relativeTime(p.fetchedAt).toLowerCase() : formatDay(p.fetchedAt, browserZone())}`;

function groupByContact(proposals: readonly EnrichmentProposal[]) {
  const groups = new Map<string, { contactId: string; contactName: string | null; items: EnrichmentProposal[] }>();
  for (const p of proposals) {
    const g = groups.get(p.contactId) ?? { contactId: p.contactId, contactName: p.contactName, items: [] };
    g.items.push(p); groups.set(p.contactId, g);
  }
  return [...groups.values()];
}

export function decisionToast(
  targets: readonly EnrichmentProposal[], outcome: DecideOutcome, decision: EnrichmentDecision,
): DecisionToast | null {
  const done = targets.filter((p) => outcome.done.includes(p.approvalId));
  const firstFailure = targets.find((p) => outcome.failed.has(p.approvalId));
  if (targets.length === 1) {
    const [only] = targets as [EnrichmentProposal];
    if (firstFailure) return { message: `${what(only)}: ${reasonOf(outcome.failed.get(only.approvalId))}`, tone: "danger" };
    if (done.length === 0) return null;
    return {
      message: decision === "approve"
        ? `Added ${FIELD_LABEL[only.field]} to ${nameOf(only)}'s company details.` : `Rejected ${what(only)}.`,
      tone: "success",
    };
  }
  const verb = decision === "approve" ? "Approved" : "Rejected";
  if (!firstFailure) return done.length > 0 ? { message: `${verb} ${done.length} details.`, tone: "success" } : null;
  const reason = reasonOf(outcome.failed.get(firstFailure.approvalId));
  if (done.length === 0) return { message: `None of the ${targets.length} details were decided: ${reason}`, tone: "danger" };
  return {
    message: `${verb} ${done.length} of ${targets.length} details. ${outcome.failed.size} were not decided: ${reason}`, tone: "info",
  };
}

const TICK_BOX = "pointer-events-none grid size-5 place-items-center rounded-[6px] bg-surface text-transparent "
  + "shadow-[inset_0_0_0_1.5px_var(--border-strong)] peer-checked:bg-accent peer-checked:text-accent-on "
  + "peer-checked:shadow-none peer-indeterminate:bg-accent peer-indeterminate:text-accent-on peer-indeterminate:shadow-none";

function Tick({ checked, mixed = false, onChange, disabled, label, children }: {
  checked: boolean; mixed?: boolean; onChange: (c: boolean) => void; disabled?: boolean; label?: string; children?: ReactNode;
}) {
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { if (input.current) input.current.indeterminate = mixed; }, [mixed]);
  return (
    <label className="inline-flex min-h-11 shrink-0 cursor-pointer items-center gap-1 text-sm font-medium text-fg-2
      has-disabled:cursor-not-allowed has-disabled:opacity-50">
      <span className="relative grid size-11 shrink-0 place-items-center">
        <input ref={input} type="checkbox" checked={checked} disabled={disabled} aria-label={label}
          onChange={(e) => onChange(e.target.checked)}
          className="peer absolute inset-0 size-full cursor-pointer appearance-none rounded-md disabled:cursor-not-allowed" />
        <span aria-hidden className={TICK_BOX}>
          {mixed ? <Minus size={14} weight="bold" /> : <Check size={14} weight="bold" />}
        </span>
      </span>
      {children}
    </label>
  );
}

export function EnrichmentProposals() {
  const { api, keys, toast, inv } = useEnv(), intents = useIntentKey(), canDecide = useCan("enrich");
  const list = useEnrichmentProposals();
  const [chosen, setChosen] = useState<ReadonlySet<string>>(() => new Set());
  const [busy, setBusy] = useState<{ ids: ReadonlySet<string>; decision: EnrichmentDecision } | null>(null);
  const [errors, setErrors] = useState<ReadonlyMap<string, unknown>>(() => new Map());
  const running = useRef(false), deciding = busy !== null;

  async function decide(targets: EnrichmentProposal[], decision: EnrichmentDecision) {
    if (running.current || targets.length === 0) return;
    running.current = true;
    const ids = targets.map((p) => p.approvalId);
    setBusy({ ids: new Set(ids), decision });
    setErrors((prev) => new Map([...prev].filter(([id]) => !ids.includes(id))));
    try {
      const outcome = await decideProposals(api, ids, decision, intents);
      setErrors((prev) => new Map([...prev, ...outcome.failed]));
      setChosen((prev) => new Set([...prev].filter((id) => !outcome.done.includes(id))));
      const said = decisionToast(targets, outcome, decision);
      if (said) toast(said.message, said.tone);
      await inv(keys.enrichmentProposals, ...[...new Set(targets.map((p) => p.contactId))].map((cid) => keys.contactEnrichment(cid)));
    } finally { running.current = false; setBusy(null); }
  }

  return (
    <>
      <BackLink />
      <PageHeader title="Company details to review" description={canDecide
        ? "Details found by a company lookup. Nothing changes on a customer until you approve it."
        : "Details found by a company lookup. An owner approves or rejects each detail before it is added to a customer."} />
      <QueryBody query={list} rows={3} label="Loading company details to review">{(proposals) => {
        if (proposals.length === 0) return <EmptyState title="Nothing to review. New company details appear here after a lookup." />;
        const choosable = proposals.filter((p) => p.status === "pending");
        const selected = choosable.filter((p) => chosen.has(p.approvalId));
        const allChosen = choosable.length > 0 && selected.length === choosable.length;
        return (
          <div className="space-y-4">
            {canDecide ? (
              <div className="tray flex flex-wrap items-center gap-x-3 gap-y-2 px-2 py-1.5 lg:px-3">
                <Tick checked={allChosen} mixed={selected.length > 0 && !allChosen}
                  disabled={deciding || choosable.length === 0}
                  onChange={(c) => setChosen(c ? new Set(choosable.map((p) => p.approvalId)) : new Set())}>Select all</Tick>
                <p id="enrichment-batch-hint" className="min-w-0 flex-1 text-sm text-muted" aria-live="polite">
                  {selected.length === 0 ? "Select details to decide them together." : `${selected.length} selected`}
                </p>
                <div className={`flex w-full flex-wrap gap-2 sm:w-auto${selected.length === 0 ? " sm:hidden" : ""}`}>
                  {(["approve", "reject"] as const).map((d) => (
                    <Button key={d} className="flex-1 sm:flex-none" variant={d === "reject" ? "secondary" : undefined}
                      disabled={deciding || selected.length === 0} aria-describedby="enrichment-batch-hint"
                      onClick={() => void decide(selected, d)}>{d === "approve" ? "Approve selected" : "Reject selected"}</Button>
                  ))}
                </div>
              </div>
            ) : null}
            {groupByContact(proposals).map((group) => {
              const titleId = `enrichment-${group.contactId}`;
              return (
                <Card key={group.contactId} aria-labelledby={titleId} data-testid="enrichment-group">
                  <CardHeader className="mb-2"><CardTitle id={titleId} className="min-w-0 break-words">
                    <Link href={`/customers/${group.contactId}`}
                      className="inline-flex min-h-11 items-center underline-offset-4 hover:underline">
                      {group.contactName?.trim() || "Unnamed customer"}
                    </Link>
                  </CardTitle></CardHeader>
                  <ul className={LIST_CLS}>{group.items.map((p) => {
                    const rowBusy = busy?.ids.has(p.approvalId) ?? false, pressed = rowBusy ? busy?.decision : undefined;
                    const unapplied = p.status === "approved", error = errors.get(p.approvalId);
                    const actions = unapplied
                      ? [{ d: "approve" as const, v: "secondary" as const, aria: `Add ${what(p)} again`,
                          text: pressed === "approve" ? "Adding…" : "Try again" }]
                      : [{ d: "approve" as const, v: "secondary" as const, aria: `Approve ${what(p)}`,
                           text: pressed === "approve" ? "Approving…" : "Approve" },
                         { d: "reject" as const, v: "ghost" as const, aria: `Reject ${what(p)}`,
                           text: pressed === "reject" ? "Rejecting…" : "Reject" }];
                    return (
                      <li key={p.approvalId} data-testid="enrichment-proposal" className={ROW_CLS}>
                        <div className="flex items-start gap-2">
                          {canDecide && unapplied ? <div aria-hidden className="w-8 shrink-0" /> : null}
                          {canDecide && !unapplied ? (
                            <div className="-ml-3 -mt-2.5">
                              <Tick label={`Select ${what(p)}`} checked={chosen.has(p.approvalId)} disabled={deciding}
                                onChange={() => setChosen((prev) => toggleSet(prev, p.approvalId))} />
                            </div>
                          ) : null}
                          <div className="min-w-0 flex-1 sm:flex sm:items-start sm:justify-between sm:gap-4">
                            <div className="min-w-0">
                              <p className="text-xs font-medium text-fg-2">{FIELD_LABEL[p.field]}</p>
                              <p className="mt-0.5 flex flex-wrap items-baseline gap-x-2 text-sm">
                                <span className={p.currentValue === null
                                  ? "text-muted italic" : "break-words text-muted line-through decoration-meta"}>
                                  {p.currentValue ?? "Empty"}
                                </span>
                                <span className="inline-flex min-w-0 items-baseline gap-2">
                                  <ArrowRight size={14} aria-hidden className="shrink-0 self-center text-meta" />
                                  <span className="sr-only">changes to</span>
                                  <span className="min-w-0 font-bold break-words text-fg">{p.proposedValue}</span>
                                </span>
                              </p>
                              <p className={`mt-0.5 ${META_CLS}`}>{source(p)}</p>
                              {unapplied ? (
                                <p className="mt-1 text-sm text-fg-2">Approved, but not added yet. Try again to add it.</p>
                              ) : null}
                            </div>
                            {canDecide ? (
                              <div className="mt-2 flex gap-2 sm:mt-0 sm:shrink-0">{actions.map((a) => (
                                <Button key={a.aria} variant={a.v} disabled={deciding} aria-busy={rowBusy}
                                  aria-label={a.aria} onClick={() => void decide([p], a.d)}>{a.text}</Button>
                              ))}</div>
                            ) : null}
                          </div>
                        </div>
                        {error !== undefined ? <div className="mt-2"><ErrorNote error={error} /></div> : null}
                      </li>
                    );
                  })}</ul>
                </Card>
              );
            })}
          </div>
        );
      }}</QueryBody>
    </>
  );
}
