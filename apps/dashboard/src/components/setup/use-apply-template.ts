import { useEffect, useRef } from "react";
import { useIsMutating, useMutation, useQueryClient, type QueryKey } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import type { ApplyTemplateRequest, ApplyTemplateResponse } from "@zs/contracts";
import { invalidateAll } from "@/components/account/shared";
import { useToast } from "@/components/ui/toast";
import { isApiError, type ZsApi } from "@/lib/api";
import { useApi } from "@/lib/api/react";
import { isDefinitive } from "@/lib/intent-key";
import { useKeys } from "@/lib/queries";

type Keys = ReturnType<typeof useKeys>["keys"];
/** Everything one apply adds or changes. */
export const setupKeys = (k: Keys): readonly QueryKey[] =>
  [k.setup, k.business, k.pipelines, k.resources, k.slotsAll, k.bookingPages, k.agentsAll];
const APPLY = ["setup", "apply"] as const;
const ASK_AGAIN_MS = 1000;
export const NOT_SURE = "The connection dropped while your business was being set up. Open Setup to see if it went through.";

type ApplyInput = Pick<ApplyTemplateRequest, "templateId" | "timeZone">;
/** A lost answer is asked for once more. That is safe: the server repeats the answer of a setup that went through (IT-4). */
async function applyAndAsk(api: ZsApi, input: ApplyInput): Promise<ApplyTemplateResponse> {
  try { return await api.applyTemplate(input); } catch (e) { if (isDefinitive(e)) throw e; }
  await new Promise((resolve) => setTimeout(resolve, ASK_AGAIN_MS));
  return { ...(await api.applyTemplate(input)), replayed: false };
}

/**
 * Applies a template and goes Home. `isPending` counts an apply that another step started, so only one runs at a time.
 * The phone's Back or another page can close the screen before the answer comes. Then a toast tells the owner how it ended.
 */
export function useApplyTemplate(label: string) {
  const [api, router, qc, { keys }, toast] = [useApi(), useRouter(), useQueryClient(), useKeys(), useToast()];
  const open = useRef(false);
  useEffect(() => { open.current = true; return () => { open.current = false; }; }, []);
  const signedOut = () => !qc.getMutationCache().find({ mutationKey: APPLY }); // Signing out empties the cache.
  const apply = useMutation({
    mutationKey: APPLY,
    mutationFn: (input: ApplyInput) => applyAndAsk(api, input),
    // Without a signal it fails instead of waiting for one, so the owner reads why and can try again.
    networkMode: "always",
    onSuccess: (res) => {
      if (signedOut()) return;
      void invalidateAll(qc, setupKeys(keys));
      if (res.replayed) { toast(`This business was already set up with ${label}.`, "info"); return; }
      toast(`Set up with ${label}.`, "success", { keepOnNavigate: true });
      if (open.current) router.replace("/"); // The step is done, so Back does not return to it.
    },
    onError: (e) => {
      if (signedOut()) return;
      const lost = !isDefinitive(e);
      // The setup that won replaces this screen, so the reason goes in a toast.
      if (isApiError(e, "conflict") && e.reason === "template_already_applied") toast(e.message, "info");
      else if (!open.current) toast(lost ? NOT_SURE : e.message, "danger");
      // After a lost answer the setup may have gone through, so every page reads it again.
      if (lost) void invalidateAll(qc, setupKeys(keys));
      else if (isApiError(e, "conflict")) void qc.invalidateQueries({ queryKey: keys.setup });
    },
  });
  return { ...apply, isPending: useIsMutating({ mutationKey: APPLY }) > 0 };
}
