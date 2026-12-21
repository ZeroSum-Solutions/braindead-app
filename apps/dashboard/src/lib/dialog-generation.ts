"use client";

import { useCallback, useEffect, useRef } from "react";

/** Tags async writes to one dialog open/close/scope lifetime so stale answers cannot touch a newer one. */
export function useDialogGeneration(open: boolean, scope?: string) {
  const generation = useRef(0);
  const isOpen = useRef(open);
  useEffect(() => {
    generation.current += 1;
    isOpen.current = open;
    return () => { generation.current += 1; isOpen.current = false; };
  }, [open, scope]);
  return {
    current: useCallback(() => generation.current, []),
    isCurrent: useCallback((tag: number) => tag === generation.current, []),
    isClosed: useCallback(() => !isOpen.current, []),
  };
}
