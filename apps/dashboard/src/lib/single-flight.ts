/** Guards tap-triggered writes so rapid second taps before React re-renders are ignored. */
export function singleFlight(): (task: () => Promise<unknown>) => boolean {
  let busy = false;
  return (task) => {
    if (busy) return false;
    busy = true;
    void task().catch(() => undefined).finally(() => { busy = false; });
    return true;
  };
}
