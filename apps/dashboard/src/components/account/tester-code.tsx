"use client";

import { CaretDown } from "@phosphor-icons/react";
import { useId, useState, type FormEvent } from "react";
import { TESTER_GRANT, testerCodeSchema, type RedeemTesterCodeResponse } from "@zs/contracts";
import { Input, Label } from "@/components/ui/input";
import { ErrorNote } from "@/components/ui/states";
import { useToast } from "@/components/ui/toast";
import { isApiError } from "@/lib/api";
import { useApi } from "@/lib/api/react";
import { browserZone, useKeys } from "@/lib/queries";
import { formatDay } from "@/lib/time";
import { ActionButton, describeIds, useIntentMutation } from "./shared";

export const TESTER_CODE_SHAPE = "A tester code has 16 letters and numbers, and never 0, 1, I or O.";
/** What a refusal means for a code, where the general words would send the person the wrong way. */
export const codeRefusal = (error: unknown) =>
  // The API counts tries by the hour, right and wrong ones.
  isApiError(error, "rate_limited") ? "Too many tries. Wait an hour, then try again."
    // Finishing that checkout would start a paid plan, and a code is only for a business without one.
    : isApiError(error, "conflict") && error.reason === "checkout_open"
      ? "You opened a checkout in the last hour. Wait an hour, then use the code."
      : isApiError(error, "not_found") ? "Tester codes are not available here yet." : undefined;
export const redeemedText = (r: RedeemTesterCodeResponse["result"], planName: string, zone: string, owes = false) =>
  `Your business has ${planName} until ${formatDay(r.grantedUntil, zone, "long")}.${owes ? "" : " Nothing is charged."}`;

/** PL-29: for a business on the Free allowances whose owner was sent a code. */
export function TesterCode({ planName, owes, onRedeemed }: {
  planName: string; onRedeemed: () => void;
  /** An unpaid plan still wants its money, so the page does not say that nothing is charged. */
  owes: boolean;
}) {
  const [api, toast, { keys }, id] = [useApi(), useToast(), useKeys(), useId()];
  const [text, setText] = useState(""), [malformed, setMalformed] = useState(false);
  const redeem = useIntentMutation<string, RedeemTesterCodeResponse["result"]>({
    run: (code, opt) => api.redeemTesterCode({ code }, opt), invalidate: () => [keys.plan, keys.followUp],
    onSuccess: (r) => { setText(""); onRedeemed(); toast(redeemedText(r, planName, browserZone(), owes), "info"); },
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const code = testerCodeSchema.safeParse(text);
    setMalformed(!code.success);
    if (code.success && !redeem.isPending) redeem.mutate(code.data);
  };
  return (
    <details className="group rounded-md bg-tray px-4">
      <summary className="flex min-h-11 cursor-pointer items-center justify-between gap-3 text-sm font-bold text-fg-2">
        I have a tester code<CaretDown size={16} aria-hidden className="shrink-0 text-muted group-open:rotate-180" />
      </summary>
      <form onSubmit={submit} noValidate className="space-y-3 pb-4">
        <p id={`${id}-help`} className="text-sm text-muted">
          A code gives your business {planName} for {TESTER_GRANT.days} days, with no card. It works once, for the email address
          it was sent to.
        </p>
        <div>
          <Label htmlFor={`${id}-code`}>Tester code</Label>
          <Input id={`${id}-code`} value={text} onChange={(e) => { setText(e.target.value); setMalformed(false); }}
            autoComplete="off" autoCapitalize="characters" autoCorrect="off" spellCheck={false} maxLength={40}
            className="tabular uppercase sm:max-w-72" aria-invalid={malformed}
            aria-describedby={describeIds(`${id}-help`, malformed ? `${id}-shape` : undefined)} />
          {malformed ? <p id={`${id}-shape`} role="alert" className="mt-1.5 text-sm text-danger">{TESTER_CODE_SHAPE}</p> : null}
        </div>
        {redeem.isError && !malformed ? <ErrorNote error={redeem.error} message={codeRefusal(redeem.error)} /> : null}
        <ActionButton type="submit" variant="secondary" busy={redeem.isPending} label="Use the code" busyLabel="Checking…" />
      </form>
    </details>
  );
}
