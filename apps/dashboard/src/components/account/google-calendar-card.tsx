"use client";

import {
  ArrowsClockwise, ArrowSquareOut, CalendarCheck, Clock, MinusCircle, Plug, Plugs,
} from "@phosphor-icons/react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { DisabledReason } from "@/components/ui/disabled-reason";
import { EmptyState, ErrorNote, LoadingRows } from "@/components/ui/states";
import type { CalendarConnection, ResourceSummary } from "@/lib/api";
import { useApi } from "@/lib/api/react";
import {
  busyTimesChanged, CANCELLED_MESSAGE, confirmErrorNotice, CONNECTED_MESSAGE, connectErrorMessage,
  currentConnection, disconnectingStatus, GOOGLE_ACCESS_URL, isGrantChanged, MANAGE_CALENDARS,
  syncErrorMessage, type ReturnNotice,
} from "@/lib/calendar-sync";
import { newId } from "@/lib/id";
import { useCalendarConnections, useKeys, usePendingGoogleConnect, useResources } from "@/lib/queries";
import { calendarName } from "@/lib/resources";
import { useCan } from "@/lib/session";
import { relativeTime } from "@/lib/utils";
import {
  ActionDialog, ConfirmGrantPanel, CONN_STATUS, ConnCard, ConnRow, describeIds,
  ReturnBanner, useDisconnectFlow, useLeave, useNoticeFocus, Warning, type StatusMeta,
} from "./shared";

type RowState = "none" | CalendarConnection["status"];
const STATE: Record<Exclude<RowState, "disconnected">, StatusMeta> = {
  none: { label: "Not connected", tone: "neutral", icon: MinusCircle },
  ...CONN_STATUS,
};
const WAITING: StatusMeta = { label: "Waiting for confirmation", tone: "warn", icon: Clock };
const STAFF_ERROR = "Google Calendar was not connected. Ask an owner to connect it.";
const OWNER_ONLY_ID = "calendar-owner-only";
const DISCONNECT_BULLETS = [
  "Busy times from Google stop blocking this calendar's open slots.",
  "Events already added to Google stay in Google.",
  "New bookings are no longer added to Google.",
];

export function GoogleCalendarCard({ notice, onNotice }: { notice: ReturnNotice | null; onNotice: (n: ReturnNotice | null) => void }) {
  const api = useApi();
  const qc = useQueryClient();
  const { keys } = useKeys();
  const resources = useResources();
  const connections = useCalendarConnections();
  const canManage = useCan(MANAGE_CALENDARS);
  const pending = usePendingGoogleConnect(canManage);
  const { noticeRef, titleRef, finish, clear } = useNoticeFocus(onNotice);
  const prev = useRef(connections.data);
  useEffect(() => {
    const before = prev.current;
    prev.current = connections.data;
    if (before && connections.data && before !== connections.data && busyTimesChanged(before, connections.data)) {
      void qc.invalidateQueries({ queryKey: keys.slotsAll });
    }
  }, [connections.data, qc, keys]);
  const pendingRes = pending.data ? resources.data?.find((r) => r.id === pending.data!.resourceId) : undefined;
  const pendingName = pending.data && resources.data ? (pendingRes ? calendarName(pendingRes) : "this booking calendar") : null;

  return (
    <ConnCard prefix="gcal" testId="gcal-card" icon={CalendarCheck} title="Google Calendar" titleRef={titleRef}
      description="Busy times in a connected Google Calendar block that calendar's open slots, and new bookings are added to it.">
      {pending.data && pendingName ? (
        <ConfirmGrantPanel key={pending.data.grantId} prefix="gcal" label="Confirm Google account"
          question={`Connect ${pending.data.accountEmail ?? "this Google account"} to ${pendingName}?`}
          hint="Check that this is your Google account. If you did not just connect a calendar, choose Cancel."
          confirmLabel="Connect calendar" pendingKey={keys.calendarPending} connectionsKey={keys.calendarConnections}
          confirmFn={() => api.confirmGoogleConnect(pending.data!.grantId)} cancelFn={() => api.discardGoogleConnect()}
          cancelNotice={() => ({ tone: "info", message: CANCELLED_MESSAGE })} connectedMessage={CONNECTED_MESSAGE}
          errorNotice={confirmErrorNotice} isGrantChanged={isGrantChanged} onDone={finish} />
      ) : null}
      {pending.isError ? <div className="mb-4"><ErrorNote error={pending.error} retry={() => pending.refetch()} /></div> : null}
      {notice ? (
        <ReturnBanner notice={notice} noticeRef={noticeRef} titleRef={titleRef} testId="gcal-return"
          canManage={canManage} staffError={STAFF_ERROR} onDismiss={clear} />
      ) : null}
      {canManage ? null : (
        <div className="mb-3"><DisabledReason id={OWNER_ONLY_ID}>Only an owner can connect or disconnect calendars.</DisabledReason></div>
      )}
      {resources.isError ? <ErrorNote error={resources.error} retry={() => resources.refetch()} />
        : connections.isError ? <ErrorNote error={connections.error} retry={() => connections.refetch()} />
        : resources.isPending || connections.isPending ? <LoadingRows rows={2} label="Loading calendars" />
        : resources.data.length === 0 ? (
          <EmptyState title="No booking calendars yet">Add a booking calendar first, then connect it to Google here.</EmptyState>
        ) : (
          <ul className="-mx-4 divide-y divide-border-soft border-t border-border-soft lg:-mx-6" aria-label="Booking calendars">
            {resources.data.map((r) => (
              <CalendarRow key={r.id} resource={r} connection={currentConnection(connections.data, r.id)}
                canManage={canManage} waiting={pending.data?.resourceId === r.id} onAction={clear} />
            ))}
          </ul>
        )}
    </ConnCard>
  );
}

function CalendarRow({ resource, connection, canManage, waiting, onAction }: {
  resource: ResourceSummary; connection: CalendarConnection | null; canManage: boolean; waiting: boolean; onAction: () => void;
}) {
  const api = useApi();
  const { keys } = useKeys();
  const { leaving, go } = useLeave();
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const name = calendarName(resource);
  const { mutation: disconnect, onCloseAutoFocus } = useDisconnectFlow({
    run: (id, opt) => api.disconnectCalendar(id, opt),
    listKey: keys.calendarConnections,
    toastText: `Disconnecting ${name}. Busy times from Google stop blocking its slots in a moment.`,
    headingRef,
    onDone: () => setConfirmingId(null),
  });
  // Fresh key per click: reusing one after its connection was retired hits 409.
  const connect = useMutation({
    mutationFn: () => api.startGoogleConnect(resource.id, { idempotencyKey: newId() }),
    onSuccess: ({ authorizeUrl }) => go(authorizeUrl),
  });
  const state: RowState = connection?.status ?? "none";
  const liveId = connection && (connection.status === "active" || connection.status === "reauthorize") ? connection.id : null;
  const waitingHere = waiting && (state === "none" || state === "disconnected" || state === "reauthorize");
  const shown = waitingHere ? WAITING : STATE[state === "disconnected" ? "none" : state];
  const leavingStatus = connection?.status === "disconnecting" ? disconnectingStatus(connection.lastError) : null;
  const errorId = `gcal-${resource.id}-error`;
  const connecting = connect.isPending || leaving;
  const ownerOnly = canManage ? undefined : OWNER_ONLY_ID;
  const connectError = connect.isError ? connectErrorMessage(connect.error) : null;
  const actions = state === "disconnecting" ? (
    leavingStatus?.stuck && canManage ? (
      <div className="flex w-full sm:w-auto sm:justify-end">
        <Button asChild variant="secondary">
          <a href={GOOGLE_ACCESS_URL} target="_blank" rel="noreferrer noopener">
            <ArrowSquareOut aria-hidden />Google account access<span className="sr-only"> (opens in a new tab)</span>
          </a>
        </Button>
      </div>
    ) : null
  ) : (
    <div className="flex w-full flex-wrap gap-2 sm:w-auto sm:flex-nowrap sm:justify-end">
      {state === "active" || waitingHere ? null : (
        <Button variant={state === "reauthorize" ? "primary" : "secondary"} disabled={!canManage || connecting}
          aria-busy={connecting} aria-describedby={describeIds(ownerOnly, connectError ? errorId : undefined)}
          onClick={() => { onAction(); connect.mutate(); }}>
          {state === "reauthorize" ? <ArrowsClockwise aria-hidden /> : <Plug aria-hidden />}
          {connecting ? "Opening Google…" : state === "reauthorize" ? "Reconnect" : "Connect"}
          <span className="sr-only"> {name}</span>
        </Button>
      )}
      {connection && (state === "active" || state === "reauthorize") ? (
        <Button variant="danger-outline" disabled={!canManage} aria-describedby={ownerOnly}
          onClick={() => { disconnect.reset(); setConfirmingId(connection.id); }}>
          <Plugs aria-hidden />Disconnect<span className="sr-only"> {name}</span>
        </Button>
      ) : null}
    </div>
  );
  return (
    <ConnRow rowId={`gcal-${resource.id}`} testId="gcal-row" headingRef={headingRef}
      name={name} status={shown} statusTestId="gcal-status" actions={actions}>
      {connection?.status === "active" ? (
        <>
          <p className="text-sm break-words text-fg-2" data-testid="gcal-account">{connection.accountEmail ?? "Google account"}</p>
          <p className="text-xs text-meta" data-testid="gcal-synced">
            {connection.lastSyncedAt ? `Last synced ${relativeTime(connection.lastSyncedAt).toLowerCase()}` : "Waiting for the first sync"}
          </p>
          {connection.lastError ? <Warning testId="gcal-warning">{syncErrorMessage(connection.lastError)}</Warning> : null}
        </>
      ) : waitingHere ? (
        <p className="text-xs text-meta">Confirm the Google account above to finish connecting.</p>
      ) : connection?.status === "reauthorize" ? (
        <Warning testId="gcal-warning">
          Google access ended. Busy times already read still block slots until you reconnect or disconnect.
        </Warning>
      ) : leavingStatus?.stuck ? (
        <>
          <Warning testId="gcal-warning">{leavingStatus.message}</Warning>
          {canManage ? (
            <p className="text-xs text-meta" data-testid="gcal-recovery">
              To end Google&apos;s access now, remove Zero Sum from your Google account&apos;s third-party access.
            </p>
          ) : null}
        </>
      ) : <p className="text-xs text-meta">{leavingStatus ? leavingStatus.message : "Not syncing with Google."}</p>}
      {connectError ? (
        <p id={errorId} role="alert" className="text-sm text-danger" data-testid="gcal-connect-error">{connectError}</p>
      ) : null}
      {connection ? (
        <ActionDialog open={confirmingId !== null && confirmingId === liveId} onOpenChange={(o) => setConfirmingId(o ? liveId : null)}
          title="Disconnect Google Calendar?" description={`${name} stops syncing with ${connection.accountEmail ?? "Google"}.`}
          bullets={DISCONNECT_BULLETS} error={disconnect.isError ? <ErrorNote error={disconnect.error} /> : null}
          cancelLabel="Keep connected" confirmLabel="Disconnect" busyLabel="Disconnecting…" confirmVariant="danger"
          busy={disconnect.isPending} onConfirm={() => { onAction(); disconnect.mutate(connection.id); }}
          onCloseAutoFocus={onCloseAutoFocus} />
      ) : null}
    </ConnRow>
  );
}
