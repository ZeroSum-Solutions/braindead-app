import { replaceEqualDeep } from "@tanstack/react-query";
import type { DealRecord, ListResult } from "./api";

/** Keeps higher deal revisions so a stale refetch cannot roll the board back. */
export function preferNewerDeals<T extends DealRecord>(previous: ListResult<T> | undefined, next: ListResult<T>): ListResult<T> {
  if (!previous) return next;
  const known = new Map(previous.items.map((deal) => [deal.id, deal]));
  const items = next.items.map((deal) => {
    const held = known.get(deal.id);
    return held && held.revision > deal.revision ? held : deal;
  });
  return replaceEqualDeep(previous, { ...next, items });
}
