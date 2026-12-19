"use client";

import { useQueryClient, type QueryKey } from "@tanstack/react-query";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Fragment, Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { LoadingRows, PageHeader } from "@/components/ui/states";
import { returnNotice, type ReturnNotice } from "@/lib/calendar-sync";
import {
  forgetPending, pendingRemembered, pendingStorage, rememberPending, returnNotice as managedReturnNotice,
} from "@/lib/managed-connections";
import { useKeys, useSetup } from "@/lib/queries";
import { orderConnections } from "@/lib/recommended-connections";
import { GoogleCalendarCard } from "./google-calendar-card";
import { ShopifyCard } from "./shopify-card";

const OFFERED = ["google_calendar", "shopify"] as const;

export function ConnectionsView() {
  const [notice, setNotice] = useState<ReturnNotice | null>(null);
  const [shopNotice, setShopNotice] = useState<ReturnNotice | null>(null);
  const [waiting, setWaiting] = useState(false);
  const settle = useCallback(() => { forgetPending(pendingStorage()); setWaiting(false); }, []);
  useEffect(() => { if (pendingRemembered(pendingStorage(), Date.now())) setWaiting(true); }, []);
  const setup = useSetup();
  const settled = !(setup.isPending && setup.fetchStatus === "fetching");
  const template = setup.isError ? undefined : setup.data?.templates.find((t) => t.id === setup.data?.applied?.templateId);
  const { keys } = useKeys();
  const cards: Record<(typeof OFFERED)[number], ReactNode> = {
    google_calendar: <GoogleCalendarCard notice={notice} onNotice={setNotice} />,
    shopify: <ShopifyCard notice={shopNotice} onNotice={setShopNotice} waiting={waiting} onSettled={settle} />,
  };
  return (
    <>
      <PageHeader title="Connections" description="Accounts this business uses. Connect Google Calendar and Shopify here." />
      <Suspense fallback={null}>
        <ReturnSync param="calendar"
          invalidate={(out) => [keys.calendarPending, keys.calendarConnections, ...(out === "connected" ? [keys.slotsAll] : [])]}
          onReturn={(out, reason) => { const n = returnNotice(out, reason); if (n || out === "confirm") setNotice(n); }} />
        <ReturnSync param="connection" invalidate={() => [keys.managedPending, keys.managedConnections]}
          onReturn={(out, reason) => {
            setShopNotice(managedReturnNotice(out, reason));
            if (out === "pending") rememberPending(pendingStorage(), Date.now()); else forgetPending(pendingStorage());
            setWaiting(out === "pending");
          }} />
      </Suspense>
      {settled ? orderConnections(OFFERED, template?.recommendedConnections ?? []).map(({ id, recommended }) => (
        <Fragment key={id}>
          {recommended && template ? (
            <p className="mb-2 text-sm font-semibold text-muted" data-testid={`recommended-${id}`}>
              Recommended for {template.label}
            </p>
          ) : null}
          {cards[id]}
        </Fragment>
      )) : <LoadingRows rows={2} label="Loading connections" />}
    </>
  );
}

/** Handles OAuth callback query params once, refreshes queries, and strips the query from the URL. */
function ReturnSync({ param, invalidate, onReturn }: {
  param: "calendar" | "connection"; invalidate: (outcome: string) => QueryKey[];
  onReturn: (outcome: string, reason: string | null) => void;
}) {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const qc = useQueryClient();
  const outcome = params.get(param);
  const reason = params.get("reason");
  const handled = useRef<string | null>(null);
  useEffect(() => {
    if (outcome === null) { handled.current = null; return; }
    const search = params.toString();
    if (handled.current === search) return;
    handled.current = search;
    onReturn(outcome, reason);
    for (const queryKey of invalidate(outcome)) void qc.invalidateQueries({ queryKey });
    router.replace(pathname, { scroll: false });
  }, [params, outcome, reason, onReturn, invalidate, qc, router, pathname]);
  return null;
}
