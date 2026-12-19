"use client";

import { Plus } from "@phosphor-icons/react";
import { useMutation } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { DisabledReason } from "@/components/ui/disabled-reason";
import { Input, Label } from "@/components/ui/input";
import { ErrorNote } from "@/components/ui/states";
import type { DealDetailsChange, DealValue, NewDeal, ZsApi } from "@/lib/api";
import { useDialogGeneration } from "@/lib/dialog-generation";
import { useIntentKey } from "@/lib/intent-key";
import { useBusinessProfile, usePipelines, useSetup } from "@/lib/queries";
import { dealTarget } from "@/lib/setup";
import { amountHint, businessCurrency, FALLBACK_CURRENCY, parseAmount } from "./deal-details-dialog";
import { CurrencyFields, DialogActions, useEnv, useResetOnOpen } from "./shared";

export const NO_PIPELINE_REASON = "There is no pipeline for deals yet. An owner adds one in Setup.";
export const NO_OPEN_STAGE_REASON = "The pipeline has no open stage for a new deal. Add a stage that is not Won or Lost in the pipeline.";
export const PIPELINES_NOT_LOADED = "Your pipelines didn't load, so a deal can't be added. Reload the page to try again.";
export const SETUP_NOT_LOADED = "Your setup didn't load, so a deal can't be added yet. Reload the page to try again.";
export const VALUE_NOT_SAVED =
  "The deal was added, but its value was not saved. Save the value again, or add it later in the deal's details.";
export const CHOOSE_CURRENCY = "Choose a currency for the value.";
export interface CreatedDeal { id: string; revision: number; title: string }

/** IT-10: empty amount is no value; typed amount without a known currency returns the `currency` problem. */
export function dealValueFor(
  amount: string, currencyKnown: boolean, currency: string,
): { value: DealValue | null } | { problem: "currency" | "amount" } {
  if (amount.trim() === "") return { value: null };
  if (!currencyKnown) return { problem: "currency" };
  const amountMinor = parseAmount(amount, currency);
  return amountMinor === null ? { problem: "amount" } : { value: { amountMinor, currency } };
}

/** IT-10: create takes no value, so value saves next. Passing `created` retries only the value step. */
export async function createDealWithValue(
  api: Pick<ZsApi, "createDeal" | "setDealDetails">, input: NewDeal, value: DealValue | null,
  keyFor: (p: unknown) => string, created: CreatedDeal | null = null, settle: (p: unknown, e?: unknown) => void = () => undefined,
): Promise<{ deal: CreatedDeal; valueError: unknown }> {
  const deal: CreatedDeal = created ?? await api.createDeal(input, { idempotencyKey: keyFor(input) })
    .then((m) => ({ id: m.id, revision: m.revision, title: m.title }));
  if (!value) return { deal, valueError: null };
  const change: DealDetailsChange = { dealId: deal.id, expectedRevision: deal.revision, value, leadSource: null };
  try {
    await api.setDealDetails(change, { idempotencyKey: keyFor(change) });
    settle(change);
    return { deal, valueError: null };
  } catch (error) {
    settle(change, error);
    return { deal, valueError: error };
  }
}

export function NewDealButton({ contactId }: { contactId: string }) {
  const pipelines = usePipelines();
  const setup = useSetup();
  const [open, setOpen] = useState(false);
  const ready = pipelines.isSuccess && setup.isSuccess;
  const result = ready ? dealTarget(pipelines.data, setup.data.applied?.pipelineId ?? null) : null;
  const target = result && !("problem" in result) ? result : null;
  const reason = pipelines.isError ? PIPELINES_NOT_LOADED
    : setup.isError ? SETUP_NOT_LOADED
    : result && "problem" in result ? (result.problem === "no_open_stage" ? NO_OPEN_STAGE_REASON : NO_PIPELINE_REASON)
    : null;
  return (
    <div className="flex flex-col items-end gap-1">
      <Button variant="secondary" disabled={target === null}
        aria-busy={(!ready && !pipelines.isError && !setup.isError) || undefined}
        aria-describedby={reason ? "new-deal-reason" : undefined} onClick={() => setOpen(true)}>
        <Plus aria-hidden />New deal
      </Button>
      {reason ? <DisabledReason id="new-deal-reason">{reason}</DisabledReason> : null}
      {target ? <NewDealDialog contactId={contactId} target={target} open={open} onOpenChange={setOpen} /> : null}
    </div>
  );
}

function NewDealDialog({ contactId, target, open, onOpenChange }: {
  contactId: string; target: { pipelineId: string; stageId: string }; open: boolean; onOpenChange: (open: boolean) => void;
}) {
  const { api, keys, toast, inv } = useEnv();
  const intents = useIntentKey();
  const generation = useDialogGeneration(open);
  const profile = useBusinessProfile();
  const [title, setTitle] = useState("");
  const [amount, setAmount] = useState("");
  const [currency, setCurrency] = useState<string | null>(null);
  const [problem, setProblem] = useState<"title" | "amount" | "currency" | null>(null);
  const [created, setCreated] = useState<CreatedDeal | null>(null);
  const currencyKnown = currency !== null || businessCurrency(profile.data) !== null;
  const shownCurrency = currency ?? businessCurrency(profile.data) ?? FALLBACK_CURRENCY;

  const create = useMutation({
    mutationFn: (a: { input: NewDeal; value: DealValue | null; created: CreatedDeal | null; generation: number }) =>
      createDealWithValue(api, a.input, a.value, (p) => intents.keyFor(p), a.created, (p, e) => intents.settle(p, e)),
    onSettled: (_r, error, a) => { if (!a.created) intents.settle(a.input, error); },
    onSuccess: async (result, a) => {
      void inv(keys.resultsAll);
      await inv(keys.dealsAll);
      if (result.valueError) { if (generation.isCurrent(a.generation)) setCreated(result.deal); return; }
      if (generation.isCurrent(a.generation)) onOpenChange(false);
      toast(`Added the deal ${result.deal.title}.`);
    },
  });

  useResetOnOpen(open, () => { create.reset(); setTitle(""); setAmount(""); setCurrency(null); setProblem(null); setCreated(null); });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const name = title.trim();
    if (!name) return setProblem("title");
    const decided = dealValueFor(amount, currencyKnown, shownCurrency);
    if ("problem" in decided) return setProblem(decided.problem);
    setProblem(null);
    create.mutate({
      input: { contactId, pipelineId: target.pipelineId, stageId: target.stageId, title: name },
      value: decided.value, created, generation: generation.current(),
    });
  };
  const problemText = problem === "title" ? "Give the deal a title."
    : problem === "currency" ? CHOOSE_CURRENCY : problem === "amount" ? amountHint(shownCurrency) : null;

  return (
    <Dialog open={open} onOpenChange={(next) => { onOpenChange(next); if (!next) create.reset(); }}>
      <DialogContent title="New deal" description="It starts in the first stage of your pipeline.">
        <form onSubmit={submit} noValidate className="space-y-4">
          <div>
            <Label htmlFor="new-deal-title">Title</Label>
            <Input id="new-deal-title" maxLength={200} value={title} readOnly={created !== null}
              aria-invalid={problem === "title" || undefined}
              aria-describedby={problem === "title" ? "new-deal-problem" : undefined}
              onChange={(e) => setTitle(e.target.value)} />
          </div>
          <CurrencyFields
            prefix="new-deal" amountLabel="Value (optional)" amount={amount} currency={shownCurrency}
            currencyPending={!currencyKnown} readOnly={created !== null} disabled={created !== null}
            amountInvalid={problem === "amount"}
            amountDescribedBy={problem === "amount" ? "new-deal-problem new-deal-help" : "new-deal-help"}
            onAmount={setAmount} onCurrency={setCurrency} problem={problemText}
          />
          {create.isError ? <ErrorNote error={create.error} /> : null}
          {created && create.data?.valueError ? <ErrorNote error={create.data.valueError} message={VALUE_NOT_SAVED} /> : null}
          <DialogActions>
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>{created ? "Close" : "Cancel"}</Button>
            <Button type="submit" disabled={create.isPending} aria-busy={create.isPending}>
              {created ? "Save the value" : "Add deal"}
            </Button>
          </DialogActions>
        </form>
      </DialogContent>
    </Dialog>
  );
}
