import { useSyncExternalStore } from "react";

export const SPRING_POP = { type: "spring", stiffness: 520, damping: 26, mass: 0.6 } as const;
export const SPRING_LAYOUT = { type: "spring", stiffness: 360, damping: 32, mass: 0.6 } as const;
export const INSTANT = { duration: 0 } as const;

const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";
const reducesMotion = () => !!window.matchMedia?.(REDUCED_MOTION).matches;
function watchMotion(change: () => void) {
  const query = window.matchMedia?.(REDUCED_MOTION);
  query?.addEventListener("change", change);
  return () => query?.removeEventListener("change", change);
}

export const useReducedMotionLive = () => useSyncExternalStore(watchMotion, reducesMotion, () => false);
export const useLayoutTransition = () => (useReducedMotionLive() ? INSTANT : SPRING_LAYOUT);
