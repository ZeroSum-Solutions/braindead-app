"use client";

import { ArrowRight, SpeakerHigh, Stop } from "@phosphor-icons/react";
import { useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useEffect } from "react";
import { BRIEFING_QUIET, briefingText, type BriefingTarget, type HomeBriefing } from "@zs/contracts";
import { isPaused, OFFLINE, queryFallback, When } from "@/components/account/shared";
import { Button } from "@/components/ui/button";
import { Card, Tray, TrayBody, TrayHeader, TrayTitle } from "@/components/ui/card";
import { ErrorNote } from "@/components/ui/states";
import { useApi } from "@/lib/api/react";
import { newId } from "@/lib/id";
import { scopeKeys, useBriefing, useDisplayZone, useResources } from "@/lib/queries";
import { useReadAloud } from "@/lib/read-aloud";
import { useTenantId } from "@/lib/session";

/** Where each line leads (H-9). */
export const BRIEFING_HREF = {
  approvals: "/approvals", inbox: "/inbox", calendar: "/calendar", customers: "/customers", agents: "/agents", setup: "/setup",
} as const satisfies Record<BriefingTarget, string>;
const LINE = "-mx-2 flex min-h-11 items-center justify-between gap-3 rounded-md px-2 text-body leading-6 font-bold " +
  "text-fg hover:bg-inset";
const SPEAK = "-my-2 -mr-2 px-3";

export function useHomeBriefing() {
  const [resources, zone] = [useResources(), useDisplayZone()];
  const ready = !resources.isPending, briefing = useBriefing(ready ? zone : null), { refetch } = briefing;
  // The query itself hears only a tab that becomes visible, not a click back into a window that stayed in view.
  useEffect(() => {
    if (!ready) return;
    const onFocus = () => void refetch({ cancelRefetch: false });
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [ready, refetch]);
  return {
    briefing, paused: isPaused(resources) || briefing.fetchStatus === "paused",
    /** H-14: Home says the setup step once, here or in the setup line. */
    hasStep: briefing.isSuccess && briefing.data.setup !== null,
    retry: () => (ready ? refetch() : resources.refetch()),
  };
}

/** H-10: the next briefing starts where this one was shown. It records nothing for a page nobody sees, and a refusal changes nothing here. */
function useOpenBriefing(briefing: HomeBriefing | undefined) {
  const [api, qc, tenantId] = [useApi(), useQueryClient(), useTenantId()];
  const { asOf, zone } = briefing ?? {}, due = briefing?.opened === false;
  useEffect(() => {
    if (!due || !asOf || !zone || !tenantId || document.visibilityState !== "visible") return;
    const key = scopeKeys(tenantId).briefing(zone);
    api.openBriefing({ asOf }, { idempotencyKey: newId() }).then(
      () => {
        const { status, data } = qc.getQueryState<HomeBriefing>(key) ?? {}; // Writing over a failed read would hide that it failed.
        if (status === "success" && data?.asOf === asOf) qc.setQueryData<HomeBriefing>(key, { ...data, opened: true });
      }, () => undefined);
  }, [api, qc, tenantId, due, asOf, zone]);
}

const sentences = (b: HomeBriefing) => (b.lines.length > 0 ? b.lines.map((l) => l.text) : [briefingText(b)]);
const Line = ({ text, target }: { text: string; target: BriefingTarget }) => (
  <Link href={BRIEFING_HREF[target]} className={LINE}>
    <span className="tabular min-w-0">{text}</span><ArrowRight size={18} aria-hidden className="shrink-0 text-muted" />
  </Link>
);

export function BriefingCard({ home, className }: { home: ReturnType<typeof useHomeBriefing>; className?: string }) {
  const { briefing, paused, retry } = home, data = briefing.data;
  const { supported, reading, read, stop } = useReadAloud();
  useOpenBriefing(data);
  const fallback = paused ? <ErrorNote error={OFFLINE} retry={retry} />
    : queryFallback(briefing, { rows: 3, label: "Loading your briefing" });
  return (
    <Tray className={className} aria-labelledby="briefing-title" data-testid="briefing">
      <TrayHeader>
        <TrayTitle id="briefing-title">Your briefing</TrayTitle>
        {reading ? (
          <Button variant="ghost" className={SPEAK} onClick={stop}><Stop aria-hidden />Stop reading</Button>
        ) : supported && data && !fallback ? (
          <Button variant="ghost" className={SPEAK} onClick={() => read(sentences(data))}><SpeakerHigh aria-hidden />Read aloud</Button>
        ) : null}
      </TrayHeader>
      <TrayBody>
        <Card>
          {fallback ?? (data!.lines.length > 0 ? (
            <ul className="-my-2 divide-y divide-border-soft">
              {data!.lines.map((l) => <li key={l.kind} data-testid={`briefing-${l.kind}`}><Line {...l} /></li>)}
            </ul>
          ) : data!.setup ? <Line {...data!.setup} /> : <p className="text-body text-fg">{BRIEFING_QUIET}</p>)}
          {data && !fallback && !data.setup ? (
            <p className="mt-3 text-caption text-muted">New leads and agent work since <When at={data.since} zone={data.zone} />.</p>
          ) : null}
        </Card>
      </TrayBody>
    </Tray>
  );
}
