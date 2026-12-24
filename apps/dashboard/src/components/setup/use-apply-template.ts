import { useEffect, useRef } from "react";
import { useIsMutating, useMutation, useQueryClient, type QueryKey } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import type { ApplyTemplateRequest, ApplyTemplateResponse, IndustryTemplatePreview } from "@zs/contracts";
import { invalidateAll } from "@/components/account/shared";
import { useToast } from "@/components/ui/toast";
import { isApiError, isSettingsChanged, type ZsApi } from "@/lib/api";
import { useApi } from "@/lib/api/react";
import { isDefinitive } from "@/lib/intent-key";
import { useKeys } from "@/lib/queries";
import { isOtherCompany, useSession } from "@/lib/session";

type Keys = ReturnType<typeof useKeys>["keys"];
/** Everything one apply adds or changes. */
export const setupKeys = (k: Keys): readonly QueryKey[] =>
  [k.setup, k.business, k.pipelines, k.resources, k.slotsAll, k.bookingPages, k.agentsAll];
const APPLY = ["setup", "apply"] as const;
const ASK_AGAIN_MS = 1000;
export const NOT_SURE = "The connection dropped while your business was being set up. Open Setup to see if it went through.";
export const DETAILS_NOT_SAVED = "This business was set up with another template while you were here. " +
  "Your details were not saved. You can enter them in Settings.";
export const CHANGED_MEANWHILE = "Nothing was set up, because the business details were saved again meanwhile. Open Setup and check them.";

/**
 * A lost answer is asked for once more. That is safe: the server repeats the answer of a setup that went through (IT-4).
 * `checkCompany` runs first, because the owner can have signed in to another company meanwhile. Then nothing more is sent.
 */
export async function applyAndAsk(
  api: Pick<ZsApi, "applyTemplate">, input: ApplyTemplateRequest, checkCompany: () => Promise<void>,
): Promise<ApplyTemplateResponse> {
  let lost: unknown;
  try { return await api.applyTemplate(input); } catch (e) { if (isDefinitive(e)) throw e; lost = e; }
  await new Promise((resolve) => setTimeout(resolve, ASK_AGAIN_MS));
  try { await checkCompany(); return { ...(await api.applyTemplate(input)), replayed: false }; } catch (e) {
    // Only a conflict tells what became of the first try. After any other refusal it can still have gone through.
    throw isApiError(e, "conflict") || isApiError(e, "unauthorized") || isOtherCompany(e) ? e : lost;
  }
}

/**
 * What an attempt tells about the business: it is set up, by this attempt or another way; the answer was lost, so
 * it may be set up; or it is not, because the business details changed since they were read (IT-7).
 */
export type SetupEnd = "done" | "unsure" | "stale";
const templateOf = (input: unknown) => (input as ApplyTemplateRequest | undefined)?.templateId;

/**
 * Applies a template and goes Home. `isPending` counts an apply that another step started, so only one runs at a time.
 * `saving` counts only this template. `onEnd` runs also when the screen is closed by then.
 * The phone's Back or another page can close the screen before the answer comes. Then a toast tells the owner how it ended.
 */
export function useApplyTemplate({ id, label }: Pick<IndustryTemplatePreview, "id" | "label">, onEnd?: (end: SetupEnd) => Promise<void>) {
  const [api, router, qc, { keys }, toast, { setBusinessName, checkCompany }] =
    [useApi(), useRouter(), useQueryClient(), useKeys(), useToast(), useSession()];
  const [open, sent] = [useRef(false), useRef(false)];
  useEffect(() => { open.current = true; return () => { open.current = false; }; }, []);
  const signedOut = () => !qc.getMutationCache().find({ mutationKey: APPLY }); // Signing out empties the cache.
  const apply = useMutation({
    mutationKey: APPLY,
    mutationFn: async (input: ApplyTemplateRequest) => {
      sent.current = false;
      await checkCompany();
      sent.current = true;
      return applyAndAsk(api, input, checkCompany);
    },
    // Without a signal it fails instead of waiting for one, so the owner reads why and can try again.
    networkMode: "always",
    onSuccess: (res, input) => {
      if (signedOut()) return;
      void invalidateAll(qc, setupKeys(keys));
      void onEnd?.("done");
      if (res.replayed) { toast(`This business was already set up with ${label}.`, "info"); return; }
      if (input.facts) setBusinessName(input.facts.displayName);
      toast(`Set up with ${label}.`, "success", { keepOnNavigate: true });
      if (open.current) router.replace("/"); // The step is done, so Back does not return to it.
    },
    onError: async (e, input) => {
      if (signedOut()) return;
      if (onEnd && isSettingsChanged(e)) {
        await onEnd("stale");
        if (!open.current && !signedOut()) toast(CHANGED_MEANWHILE, "danger");
        return;
      }
      const elsewhere = isOtherCompany(e), lost = sent.current && (elsewhere || !isDefinitive(e));
      const reason = isApiError(e, "conflict") ? e.reason : undefined;
      if (lost) void onEnd?.("unsure");
      else if (reason === "template_already_applied" || reason === "setup_facts_differ") void onEnd?.("done");
      // The setup that won replaces this screen, so the reason goes in a toast.
      if (reason === "template_already_applied") toast(input.facts ? DETAILS_NOT_SAVED : e.message, "info");
      else if (reason === "setup_facts_differ") toast(e.message, "info");
      else if (!open.current) toast(!lost ? e.message : elsewhere ? `${NOT_SURE} ${e.message}` : NOT_SURE, "danger");
      // After a lost answer the setup may have gone through, so every page reads it again. Not from another company.
      if (elsewhere) return;
      if (lost) void invalidateAll(qc, setupKeys(keys));
      else if (isApiError(e, "conflict")) void qc.invalidateQueries({ queryKey: keys.setup });
    },
  });
  return {
    ...apply, isPending: useIsMutating({ mutationKey: APPLY }) > 0,
    saving: useIsMutating({ mutationKey: APPLY, predicate: (m) => templateOf(m.state.variables) === id }) > 0,
  };
}
