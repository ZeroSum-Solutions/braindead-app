"use client";

import { useEffect, useState, type FormEvent } from "react";
import { isActiveCurrencyCode, isCurrencyCode } from "@zs/contracts";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Label, Select } from "@/components/ui/input";
import { ErrorNote } from "@/components/ui/states";
import { isDealChanged, type DealDetailsChange, type DealSummary, type LeadSource } from "@/lib/api";
import { useDialogGeneration } from "@/lib/dialog-generation";
import { LEAD_SOURCE_LABELS, LEAD_SOURCES } from "@/lib/lead-sources";
import { useBusinessProfile } from "@/lib/queries";
import { currencyDigits } from "@/lib/utils";
import { CurrencyFields, DialogActions, useEnv, useIntentMutation, useResetOnOpen } from "./shared";

export const STALE_DETAILS_MESSAGE =
  "Someone changed this deal since you opened it. Reloaded: your changes are kept and theirs fill the rest. "
  + "Check the details and save again.";
export const DETAILS_RELOAD_FAILED = "Someone changed this deal, but it could not be reloaded. Try again before saving.";
export const FALLBACK_CURRENCY = "USD";

export function parseAmount(text: string, currency: string): number | null {
  const cleaned = text.replace(/[\s,]/g, "").replace(/^[^\d.+-]+/, "");
  const digits = currencyDigits(currency);
  const match = /^(\d+)(?:\.(\d*))?$/.exec(cleaned);
  if (!match || (match[2] ?? "").length > digits) return null;
  const minor = Number(match[1]) * 10 ** digits + Number((match[2] ?? "").padEnd(digits, "0") || "0");
  return Number.isSafeInteger(minor) ? minor : null;
}

export function formatAmountInput(amountMinor: number, currency: string): string {
  const digits = currencyDigits(currency);
  const scale = 10 ** digits;
  return amountMinor % scale === 0 ? String(amountMinor / scale) : (amountMinor / scale).toFixed(digits);
}

export function amountHint(currency: string): string {
  const d = currencyDigits(currency);
  return d === 0 ? "Enter a whole amount like 1250." : `Enter an amount like 1250 or 1250.${"50".padEnd(d, "0")}.`;
}

export const businessCurrency = (p: { currency: string } | undefined): string | null =>
  p && isActiveCurrencyCode(p.currency) ? p.currency : null;

export interface DetailsForm { amount: string; currency: string; leadSource: string }

export const initialForm = (deal: DealSummary, profileCurrency: string = FALLBACK_CURRENCY): DetailsForm => ({
  amount: deal.value ? formatAmountInput(deal.value.amountMinor, deal.value.currency) : "",
  currency: deal.value?.currency ?? profileCurrency,
  leadSource: deal.leadSource ?? "",
});

/** After a stale save (H-1): keep owner-edited fields, take the rest from `saved`. Value and currency move together. */
export function rebaseForm(base: DetailsForm, mine: DetailsForm, saved: DetailsForm): DetailsForm {
  const valueEdited = mine.amount !== base.amount || mine.currency !== base.currency;
  return {
    amount: valueEdited ? mine.amount : saved.amount,
    currency: valueEdited ? mine.currency : saved.currency,
    leadSource: mine.leadSource !== base.leadSource ? mine.leadSource : saved.leadSource,
  };
}

/** Value, currency and lead source for one deal (H-1); stale saves rebase against the latest revision. */
export function DealDetailsDialog({ deal, open, onOpenChange, onSaved }: {
  deal: DealSummary; open: boolean; onOpenChange: (open: boolean) => void; onSaved?: (deal: DealSummary) => void;
}) {
  const { api, qc, keys, toast, inv } = useEnv();
  const generation = useDialogGeneration(open);
  const profile = useBusinessProfile();
  const profileKnown = businessCurrency(profile.data) !== null;
  const profileCurrency = businessCurrency(profile.data) ?? FALLBACK_CURRENCY;
  const [form, setForm] = useState(() => initialForm(deal, profileCurrency));
  const [base, setBase] = useState(() => ({ revision: deal.revision, form: initialForm(deal, profileCurrency) }));
  const [currencyChosen, setCurrencyChosen] = useState(false);
  const [rebasing, setRebasing] = useState(false);
  const [problem, setProblem] = useState<"amount" | "currency" | null>(null);
  const [stale, setStale] = useState<"reloaded" | "failed" | null>(null);
  const currencyPending = !deal.value && !currencyChosen && !profileKnown;
  const reloadDeals = () => qc.invalidateQueries({ queryKey: keys.dealsAll }, { throwOnError: true });

  const save = useIntentMutation({
    fn: ({ change }: { change: DealDetailsChange; generation: number }, req) => api.setDealDetails(change, req),
    intentOf: (a) => a.change,
    onSuccess: async (updated, attempt) => {
      onSaved?.(updated);
      void inv(keys.resultsAll);
      await inv(keys.dealsAll);
      if (generation.isCurrent(attempt.generation)) { setStale(null); onOpenChange(false); }
      toast(`Saved the details of ${updated.title}.`);
    },
    onError: async (error, attempt) => {
      if (!isDealChanged(error)) return;
      const reloaded = await reloadDeals().then(() => true, () => false);
      if (!generation.isCurrent(attempt.generation)) return;
      setStale(reloaded ? "reloaded" : "failed");
      if (reloaded) setRebasing(true);
    },
  });

  useResetOnOpen(open, () => {
    save.reset();
    const start = initialForm(deal, profileCurrency);
    setForm(start); setBase({ revision: deal.revision, form: start });
    setCurrencyChosen(false); setRebasing(false); setProblem(null); setStale(null);
  });

  useEffect(() => {
    if (!open || deal.value || currencyChosen) return;
    setForm((m) => (m.currency === profileCurrency ? m : { ...m, currency: profileCurrency }));
    setBase((b) => (b.form.currency === profileCurrency ? b : { ...b, form: { ...b.form, currency: profileCurrency } }));
  }, [open, deal.value, currencyChosen, profileCurrency]);

  useEffect(() => {
    if (!open || !rebasing || deal.revision === base.revision) return;
    const saved = initialForm(deal, profileCurrency);
    setForm((mine) => rebaseForm(base.form, mine, saved));
    setBase({ revision: deal.revision, form: saved });
    setRebasing(false);
  }, [open, rebasing, deal, base, profileCurrency]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const currency = form.currency.trim().toUpperCase();
    let value: DealDetailsChange["value"] = null;
    if (form.amount.trim() !== "") {
      if (!isCurrencyCode(currency) || (!deal.value && !currencyChosen && !profileKnown)) return setProblem("currency");
      const amountMinor = parseAmount(form.amount, currency);
      if (amountMinor === null) return setProblem("amount");
      value = { amountMinor, currency };
    }
    setProblem(null); setStale(null);
    save.mutate({
      change: { dealId: deal.id, expectedRevision: base.revision, value, leadSource: (form.leadSource || null) as LeadSource | null },
      generation: generation.current(),
    });
  };

  const prefix = `deal-${deal.id}`;
  const code = form.currency.trim().toUpperCase();
  const problemText = problem === "amount" ? amountHint(code)
    : problem === "currency"
      ? (isCurrencyCode(code) ? "Pick the currency for this value. Your business currency has not loaded yet."
          : "Pick a supported currency to save a value.")
      : null;

  return (
    <Dialog open={open} onOpenChange={(next) => { onOpenChange(next); if (!next) save.reset(); }}>
      <DialogContent title="Deal details" description={deal.title}>
        <form onSubmit={submit} noValidate className="space-y-4">
          <CurrencyFields
            prefix={prefix} amountLabel="Value" amount={form.amount} currency={form.currency}
            currencyPending={currencyPending} unsupported
            amountInvalid={problem === "amount"} currencyInvalid={problem === "currency"}
            amountDescribedBy={problem ? `${prefix}-problem ${prefix}-help` : `${prefix}-help`}
            currencyDescribedBy={problem === "currency" ? `${prefix}-problem` : undefined}
            onAmount={(amount) => setForm({ ...form, amount })}
            onCurrency={(currency) => { setCurrencyChosen(true); setForm({ ...form, currency }); }}
            problem={problemText}
          />
          <div>
            <Label htmlFor={`${prefix}-source`}>Lead source</Label>
            <Select id={`${prefix}-source`} className="w-full" value={form.leadSource}
              onChange={(e) => setForm({ ...form, leadSource: e.target.value })}>
              <option value="">Not set</option>
              {LEAD_SOURCES.map((s) => <option key={s} value={s}>{LEAD_SOURCE_LABELS[s]}</option>)}
            </Select>
          </div>
          {stale === "reloaded" ? (
            <p role="alert" className="rounded-md bg-accent-tint p-3 text-sm text-fg">{STALE_DETAILS_MESSAGE}</p>
          ) : null}
          {stale === "failed" ? (
            <div id={`${prefix}-reload`}>
              <ErrorNote error={save.error} message={DETAILS_RELOAD_FAILED}
                retry={() => void reloadDeals().then(() => { setStale("reloaded"); setRebasing(true); }, () => undefined)} />
            </div>
          ) : null}
          {save.isError && !isDealChanged(save.error) ? <ErrorNote error={save.error} /> : null}
          <DialogActions>
            <Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button type="submit" disabled={save.isPending || stale === "failed"} aria-busy={save.isPending}
              aria-describedby={stale === "failed" ? `${prefix}-reload` : undefined}>Save details</Button>
          </DialogActions>
        </form>
      </DialogContent>
    </Dialog>
  );
}
