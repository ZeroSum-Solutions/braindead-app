"use client";

import { CheckCircle, Clock, LinkSimple, WarningCircle } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { useApiRuntime } from "@/lib/api/react";
import { useToast } from "@/components/ui/toast";
import {
  cancelClaim, CLAIM_LINKED_MESSAGE, CLAIM_STARTED_MESSAGE, ClaimsUnavailable,
  CONFIRM_MESSAGES, confirmClaim, getClaim, groupCode, startClaim,
} from "@/lib/shopify-claims";
import { useKeys } from "@/lib/queries";

export const CLAIM_POLL_MS = 5_000;

export function ShopifyClaim({ autoStart = false, onAutoStarted }: { autoStart?: boolean; onAutoStarted?: () => void } = {}) {
  const live = useApiRuntime().mode === "live";
  const api = useClaimState(live);
  const [shown, setShown] = useState<{ claimId: string; code: string } | null>(null);
  const [message, setMessage] = useState<{ tone: "info" | "error"; text: string } | null>(null);
  const toast = useToast();
  const qc = useQueryClient();
  const { keys } = useKeys();
  const clear = () => { setShown(null); setMessage(null); };
  const useStep = <TIn, TOut>(verb: string, fn: (input: TIn) => Promise<TOut>, onSuccess: (r: TOut) => void | Promise<void>) =>
    useMutation({
      mutationFn: fn, onSuccess, onSettled: () => api.refetch(),
      onError: () => setMessage({ tone: "error", text: `We could not ${verb} the link. Try again in a minute.` }),
    });

  const start = useStep("start", startClaim, (r) => r.kind === "started"
    ? (setShown({ claimId: r.claimId, code: r.code }), setMessage(null))
    : setMessage({ tone: "info", text: CONFIRM_MESSAGES.tenant_has_store! }));
  const confirm = useStep("confirm", confirmClaim, async (r) => {
    if (r.kind !== "confirmed") return setMessage({ tone: "error", text: CONFIRM_MESSAGES[r.reason] ?? CONFIRM_MESSAGES.not_found! });
    clear(); toast(CLAIM_LINKED_MESSAGE, "info");
    await qc.invalidateQueries({ queryKey: keys.managedConnections });
  });
  const cancel = useStep("cancel", cancelClaim, clear);

  const autoStarted = useRef(false);
  useEffect(() => {
    if (!autoStart || !live || api.unavailable || api.isPending || autoStarted.current) return;
    autoStarted.current = true;
    if (api.data === null || api.data === undefined) start.mutate();
    onAutoStarted?.();
  });

  if (!live || api.unavailable || api.isPending) return null;
  const claim = api.data ?? null;
  const busy = start.isPending || confirm.isPending || cancel.isPending;

  return (
    <section aria-labelledby="shopify-claim-title" data-testid="shopify-claim" className="mb-4 rounded-md bg-inset p-4">
      <h3 id="shopify-claim-title" className="flex items-center gap-2 text-sm font-bold text-fg">
        <LinkSimple size={18} aria-hidden className="text-muted" />Installed from the Shopify App Store?
      </h3>
      {claim === null ? (
        <>
          <p className="mt-1 text-sm text-fg-2">
            Link that store to this hub. You make a code here and enter it in the app, inside your Shopify admin.
          </p>
          <div className="mt-3">
            <Button onClick={() => start.mutate()} disabled={busy} aria-busy={start.isPending}>
              <LinkSimple aria-hidden />{start.isPending ? "Making a code…" : "Link a Shopify store"}
            </Button>
          </div>
        </>
      ) : claim.status === "open" ? (
        <>
          {shown?.claimId === claim.id ? (
            <>
              <p className="mt-1 text-sm text-fg-2" data-testid="shopify-claim-help">{CLAIM_STARTED_MESSAGE}</p>
              <p className="mt-3 text-2xl font-extrabold tracking-[0.12em] text-fg" data-testid="shopify-claim-code"
                aria-label={`Code ${shown.code.split("").join(" ")}`}>{groupCode(shown.code)}</p>
            </>
          ) : (
            <p className="mt-1 text-sm text-fg-2">
              A code is waiting for the store. We showed it once. To get a new one, cancel this link and start again.
            </p>
          )}
          <p role="status" className="mt-3 flex items-center gap-2 text-sm text-fg-2" data-testid="shopify-claim-waiting">
            <Clock size={16} aria-hidden className="shrink-0 text-muted" />Waiting for the store to enter the code.
          </p>
          <div className="mt-3"><Button variant="ghost" onClick={() => cancel.mutate(claim.id)} disabled={busy}>Cancel</Button></div>
        </>
      ) : (
        <>
          <p className="mt-1 text-sm font-bold break-words text-fg" data-testid="shopify-claim-store">
            {claim.shop ? `${claim.shop.name} (${claim.shop.domain})` : "A store"} entered your code.
          </p>
          <p className="mt-1 text-sm text-fg-2">Check that this is your store. If you do not know it, choose Cancel.</p>
          <div className="mt-3 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <Button variant="ghost" onClick={() => cancel.mutate(claim.id)} disabled={busy}>Cancel</Button>
            <Button onClick={() => confirm.mutate(claim.id)} disabled={busy} aria-busy={confirm.isPending}>
              <CheckCircle aria-hidden />{confirm.isPending ? "Linking…" : "Confirm link"}
            </Button>
          </div>
        </>
      )}
      {message ? (
        <p role={message.tone === "error" ? "alert" : "status"} className="mt-3 flex items-start gap-2 text-sm text-fg-2"
          data-testid="shopify-claim-message">
          <WarningCircle size={16} aria-hidden className="mt-px shrink-0 text-warn" />{message.text}
        </p>
      ) : null}
    </section>
  );
}

/** Only an answer decides whether the native tier is on; failures never fall back to a shop-domain input. */
export type NativeShopify = "native" | "off" | "unknown" | "pending";
export function nativeShopifyState(live: boolean, claim: { data: unknown; isError: boolean; error: unknown }): NativeShopify {
  if (claim.data !== undefined) return "native";
  if (claim.isError) return claim.error instanceof ClaimsUnavailable && claim.error.status === 404 ? "off" : "unknown";
  return live ? "pending" : "off";
}

export function useNativeShopify(enabled: boolean): { state: NativeShopify; retry: () => void } {
  const live = useApiRuntime().mode === "live";
  const claim = useClaimState(live && enabled);
  return { state: nativeShopifyState(live, claim), retry: () => void claim.refetch() };
}

function useClaimState(live: boolean) {
  const { keys, enabled } = useKeys();
  const query = useQuery({
    enabled: enabled && live, queryKey: keys.shopifyClaim, queryFn: ({ signal }) => getClaim(signal), staleTime: 0, gcTime: 0,
    retry: (count, error) => !(error instanceof ClaimsUnavailable) && count < 2,
    refetchInterval: (state) => (state.state.data?.status === "open" ? CLAIM_POLL_MS : false),
  });
  return Object.assign(query, { unavailable: query.error instanceof ClaimsUnavailable });
}
