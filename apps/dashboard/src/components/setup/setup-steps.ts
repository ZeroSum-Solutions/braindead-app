import { useCallback, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "next/navigation";

export type SetupStep = "confirm";
const stepUrl = (template: string | null, step?: SetupStep) =>
  `/setup${template ? `?template=${encodeURIComponent(template)}${step ? `&step=${step}` : ""}` : ""}`;

// Leaving takes a moment. A second call meanwhile must not leave the step after it too.
let leaving = false;

/** The longest time between the two taps of a double tap. */
const DOUBLE_TAP_MS = 500;
/**
 * True just after `step` opened. The second tap of a double tap lands on the new step, where another button can have the
 * same place. It must not press that one: a setup cannot be undone.
 */
export function useJustOpened(step: string): boolean {
  const [settled, settle] = useState(step);
  useEffect(() => {
    const timer = setTimeout(() => settle(step), DOUBLE_TAP_MS);
    return () => clearTimeout(timer);
  }, [step]);
  return settled !== step;
}

/**
 * The open template and step live in the address, so the phone's own Back goes one step back and not off the page.
 * The browser's history call is used and not the router, because it needs no network and never remounts the form.
 */
export function useSetupSteps() {
  const params = useSearchParams(), [template, step] = [params.get("template"), params.get("step")];
  const open = useCallback((id: string, next?: SetupStep) => {
    const { history, location } = window;
    // A double tap must not add the step twice, or the next Back would seem to do nothing.
    if (location.pathname + location.search === stepUrl(id, next)) return;
    // Back from the confirm step, the form brings its heading or a message into view. The old scroll position would hide that.
    if (next) history.scrollRestoration = "manual";
    history.pushState({ setupStep: true }, "", stepUrl(id, next));
    history.scrollRestoration = "auto";
  }, []);
  /** Back to the step before. A page opened straight at a step has none in its history, so the address changes in place. */
  const back = useCallback((to: string | null) => {
    const { pathname, search } = window.location;
    // The phone's Back got there first, or the owner is on another page by now.
    if (leaving || pathname !== "/setup" || pathname + search === stepUrl(to)) return;
    if (!(window.history.state as { setupStep?: boolean } | null)?.setupStep) { window.history.replaceState(null, "", stepUrl(to)); return; }
    leaving = true;
    window.addEventListener("popstate", () => { leaving = false; }, { once: true });
    window.history.back();
  }, []);
  return useMemo(() => ({ template, confirming: step === "confirm", open, back }), [template, step, open, back]);
}
