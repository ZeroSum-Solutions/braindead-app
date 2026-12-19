"use client";

import { ArrowsClockwise, Clock, Plug, Plugs, Storefront } from "@phosphor-icons/react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { CONNECTION_RETENTION_LINE, READ_SCOPE_DISCLOSURES, connectionToolkit } from "@zs/contracts";
import { Button } from "@/components/ui/button";
import { DisabledReason } from "@/components/ui/disabled-reason";
import { Input, Label } from "@/components/ui/input";
import { ErrorNote, LoadingRows } from "@/components/ui/states";
import { useToast } from "@/components/ui/toast";
import { isApiError, type ManagedConnection, type PendingManagedConnection } from "@/lib/api";
import { useApi } from "@/lib/api/react";
import type { ReturnNotice } from "@/lib/calendar-sync";
import {
  cancelNotice, confirmErrorNotice, CONNECTED_MESSAGE, connectErrorMessage, currentConnections,
  DISCONNECT_AGENTS, DISCONNECT_TITLE, DISCONNECT_WHAT, disconnectForNativeInstall, DisconnectPendingError,
  isGrantChanged, MANAGE_MANAGED_CONNECTIONS, parseShopDomain, PENDING_TIMEOUT_MESSAGE, pollConnectStatus,
  READ_BLOCKED_MESSAGE, reauthorizeMessage, RECONNECT_NATIVE_CONFIRM, RECONNECT_NATIVE_NEXT,
  RECONNECT_NATIVE_WHAT, RECONNECT_TITLE, RECONNECT_WHAT, reconnectPath, reconnectStore, returnNotice,
  REVOKE_FAILED_MESSAGE, SHOP_DOMAIN_HELP, STAFF_ERROR, STILL_WAITING_MESSAGE,
} from "@/lib/managed-connections";
import { useKeys, useManagedConnections, usePendingManagedConnect } from "@/lib/queries";
import { useCan } from "@/lib/session";
import { cn, relativeTime } from "@/lib/utils";
import {
  ActionDialog, ConfirmGrantPanel, CONN_STATUS, ConnCard, ConnRow, FactList, invalidateAll, LINK_CLS, ReturnBanner,
  useDisconnectFlow, useIntentMutation, useLeave, useNoticeFocus, Warning, type StatusMeta,
} from "./shared";
import { ShopifyClaim, useNativeShopify, type NativeShopify } from "./shopify-claim";

const STATE: Record<ManagedConnection["status"], StatusMeta> = {
  ...CONN_STATUS,
  disconnected: { label: "Disconnected", tone: "neutral", icon: Clock },
};
const DISCONNECT_BULLETS = [
  DISCONNECT_WHAT, DISCONNECT_AGENTS,
  "If Shopify does not confirm, we tell you how to remove the app in your Shopify admin.",
];
const RECONNECT_BULLETS = {
  native_install: [RECONNECT_NATIVE_WHAT, DISCONNECT_WHAT, RECONNECT_NATIVE_NEXT, RECONNECT_NATIVE_CONFIRM],
  composio: [RECONNECT_WHAT, DISCONNECT_WHAT, "You confirm the store again when you come back."],
} as const;

export function ShopifyCard({ notice, onNotice, waiting, onSettled }: {
  notice: ReturnNotice | null; onNotice: (n: ReturnNotice | null) => void; waiting: boolean; onSettled: () => void;
}) {
  const canManage = useCan(MANAGE_MANAGED_CONNECTIONS);
  const connections = useManagedConnections(canManage);
  const pending = usePendingManagedConnect(canManage);
  const { noticeRef, titleRef, finish, clear } = useNoticeFocus(onNotice);
  useStatusPolling(waiting && canManage, onNotice, onSettled);
  const items = connections.data ? currentConnections(connections.data) : [];
  const hasLive = items.some((item) => item.status !== "disconnected");
  const notSetUp = connections.isError && isApiError(connections.error, "not_found");
  const { state: nativeState, retry: retryNative } = useNativeShopify(canManage);
  const [relink, setRelink] = useState(false);

  return (
    <ConnCard prefix="shopify" testId="shopify-card" icon={Storefront} title="Shopify" titleRef={titleRef}
      description="Let your agents read orders from your Shopify store. They can read only; nothing in your store is changed.">
      {canManage && pending.data ? <ConfirmShop key={pending.data.grantId} pending={pending.data} onDone={finish} /> : null}
      {canManage && pending.isError && !notSetUp ? (
        <div className="mb-4"><ErrorNote error={pending.error} retry={() => pending.refetch()} /></div>
      ) : null}
      {waiting && canManage ? (
        <p role="status" className="mb-4 flex items-center gap-2 text-sm text-fg-2" data-testid="shopify-waiting">
          <Clock size={16} aria-hidden className="shrink-0 text-muted" />{STILL_WAITING_MESSAGE}
        </p>
      ) : null}
      {notice ? (
        <ReturnBanner notice={notice} noticeRef={noticeRef} titleRef={titleRef} testId="shopify-return"
          canManage={canManage} staffError={STAFF_ERROR} onDismiss={clear} />
      ) : null}
      {!canManage ? (
        <div className="mb-3">
          <DisabledReason id="shopify-owner-only">Only an owner can connect or disconnect Shopify.</DisabledReason>
        </div>
      ) : notSetUp ? (
        <p className="text-sm text-fg-2" data-testid="shopify-not-set-up">Shopify connections are not set up on this server yet.</p>
      ) : connections.isError ? <ErrorNote error={connections.error} retry={() => connections.refetch()} />
        : connections.isPending ? <LoadingRows rows={1} label="Loading Shopify" />
        : (
          <>
            {items.length > 0 ? (
              <ul className="-mx-4 divide-y divide-border-soft border-y border-border-soft lg:-mx-6" aria-label="Shopify stores">
                {items.map((c) => (
                  <ShopRow key={c.id} connection={c} nativeState={nativeState} onAction={clear} onRelink={setRelink} />
                ))}
              </ul>
            ) : null}
            {hasLive ? null : <ShopifyClaim autoStart={relink} onAutoStarted={() => setRelink(false)} />}
            {/* Native tier never asks for a typed shop domain; stores install from the Shopify App Store. */}
            {hasLive || nativeState === "pending" ? null : nativeState === "native" ? (
              <p className="mt-4 text-sm text-fg-2" data-testid="shopify-app-store-note">
                To connect a store, install ZS Business Connections from the Shopify App Store. Open it in your Shopify admin,
                then link the store to this hub there or with the link code above.
              </p>
            ) : nativeState === "unknown" ? (
              <p className="mt-4 text-sm text-fg-2" role="status" data-testid="shopify-native-unknown">
                We could not check how to connect a store right now.{" "}
                <button type="button" onClick={retryNative} className={LINK_CLS}>Try again</button>
              </p>
            ) : <ConnectForm hasStores={items.length > 0} onAction={clear} />}
          </>
        )}
    </ConnCard>
  );
}

/** Polls connect status once per `active` edge; reads deps from a ref so rerenders never restart the loop. */
function useStatusPolling(active: boolean, onNotice: (n: ReturnNotice | null) => void, onSettled: () => void) {
  const api = useApi();
  const qc = useQueryClient();
  const { keys } = useKeys();
  const latest = useRef({ api, qc, keys, onNotice, onSettled });
  latest.current = { api, qc, keys, onNotice, onSettled };
  useEffect(() => {
    if (!active) return undefined;
    let stopped = false;
    const settle = (n: ReturnNotice | null) => { if (!stopped) { latest.current.onNotice(n); latest.current.onSettled(); } };
    void (async () => {
      try {
        const res = await pollConnectStatus(() => latest.current.api.checkManagedConnectStatus(), { stopped: () => stopped });
        if (res === "stopped") return;
        if (res === "timeout") { settle({ tone: "info", message: PENDING_TIMEOUT_MESSAGE }); return; }
        await invalidateAll(latest.current.qc, [latest.current.keys.managedPending, latest.current.keys.managedConnections]);
        settle(returnNotice(res.connection, res.reason ?? null));
      } catch { settle(returnNotice("error", "unavailable")); }
    })();
    return () => { stopped = true; };
  }, [active]);
}

function ConfirmShop({ pending, onDone }: { pending: PendingManagedConnection; onDone: (n: ReturnNotice) => void }) {
  const api = useApi();
  const { keys } = useKeys();
  const scopes = connectionToolkit(pending.toolkit)?.providerScopes ?? [];
  const tokens = pending.tokensWithAccess;
  const rows: [string, string, string][] = [
    ["Store", pending.shopDomain, "shopify-confirm-domain"],
    ["Name", pending.accountLabel, "shopify-confirm-label-value"],
    ["Shopify permissions", scopes.length > 0 ? scopes.join(", ") : "Read only", "shopify-confirm-scopes"],
    ["Access tokens", tokens === 0 ? "None can read orders yet."
      : `${tokens} ${tokens === 1 ? "token" : "tokens"} can read this store's orders.`, "shopify-confirm-tokens"],
  ];
  return (
    <ConfirmGrantPanel prefix="shopify" label="Confirm Shopify store"
      question={`Connect ${pending.accountLabel} (${pending.shopDomain})?`}
      hint="Check that this is your store. If you did not just connect Shopify, choose Cancel."
      confirmLabel="Connect store" pendingKey={keys.managedPending} connectionsKey={keys.managedConnections}
      confirmFn={() => api.confirmManagedConnect(pending.grantId)} cancelFn={() => api.cancelManagedConnect()}
      cancelNotice={cancelNotice} connectedMessage={CONNECTED_MESSAGE}
      errorNotice={confirmErrorNotice} isGrantChanged={isGrantChanged} onDone={onDone}>
      <FactList rows={rows} testId="shopify-confirm-facts" rowCls="contents" dtCls="text-meta"
        ddCls="min-w-0 break-words text-fg-2" className="mt-3 grid gap-x-4 gap-y-1 text-sm sm:grid-cols-[auto_minmax(0,1fr)]" />
      <p className="mt-3 text-sm text-fg-2" data-testid="shopify-confirm-disclosure">{READ_SCOPE_DISCLOSURES["connections:read"]}</p>
      <p className="mt-2 text-sm text-fg-2" data-testid="shopify-confirm-retention">{CONNECTION_RETENTION_LINE}</p>
    </ConfirmGrantPanel>
  );
}

function ConnectForm({ hasStores, onAction }: { hasStores: boolean; onAction: () => void }) {
  const api = useApi();
  const { leaving, go } = useLeave();
  const [value, setValue] = useState("");
  const [invalid, setInvalid] = useState(false);
  const connect = useMutation({
    mutationFn: (shopDomain: string) => api.startManagedConnect("shopify", shopDomain),
    onSuccess: ({ authorizeUrl }) => go(authorizeUrl),
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const shopDomain = parseShopDomain(value);
    setInvalid(shopDomain === null);
    if (shopDomain !== null) { onAction(); connect.mutate(shopDomain); }
  };
  const connecting = connect.isPending || leaving;
  const error = invalid ? SHOP_DOMAIN_HELP : connect.isError ? connectErrorMessage(connect.error) : null;
  const describedBy = error ? "shopify-domain-error" : "shopify-domain-help";
  return (
    <form onSubmit={submit} noValidate className={cn("space-y-2", hasStores && "mt-4")} data-testid="shopify-connect-form">
      <Label htmlFor="shopify-domain">Store address</Label>
      <div className="flex flex-col gap-2 sm:flex-row">
        <Input id="shopify-domain" name="shopDomain" inputMode="url" autoComplete="off" autoCapitalize="none" spellCheck={false}
          placeholder="your-store.myshopify.com" value={value} disabled={connecting}
          onChange={(e) => { setValue(e.target.value); setInvalid(false); }}
          aria-invalid={error ? true : undefined} aria-describedby={describedBy} />
        <Button type="submit" disabled={connecting || value.trim() === ""} aria-busy={connecting}
          aria-describedby={describedBy} className="sm:shrink-0">
          <Plug aria-hidden />{connecting ? "Opening Shopify…" : "Connect Shopify"}
        </Button>
      </div>
      {error ? <p id="shopify-domain-error" role="alert" className="text-sm text-danger" data-testid="shopify-connect-error">{error}</p>
        : <p id="shopify-domain-help" className="text-xs text-meta">{SHOP_DOMAIN_HELP}</p>}
    </form>
  );
}

function ShopRow({ connection: c, nativeState, onAction, onRelink }: {
  connection: ManagedConnection; nativeState: NativeShopify; onAction: () => void; onRelink: (active: boolean) => void;
}) {
  const api = useApi();
  const { keys } = useKeys();
  const toast = useToast();
  const { leaving, go } = useLeave();
  const [dialog, setDialog] = useState<"disconnect" | "reconnect" | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const live = c.status === "active" || c.status === "reauthorize";
  const name = c.accountLabel ?? c.accountDomain;
  const payload = { connectionId: c.id };
  const path = reconnectPath(c, nativeState);

  const { mutation: disconnect, onCloseAutoFocus } = useDisconnectFlow({
    run: (id, opt) => api.disconnectManagedConnection(id, opt), listKey: keys.managedConnections,
    toastText: `Disconnecting ${name}. Agents can no longer read its orders.`, headingRef, onDone: () => setDialog(null),
  });
  const reconnect = useIntentMutation<void, { authorizeUrl: string }>({
    keyOf: () => payload, run: (_i, opt) => reconnectStore(api, c, opt.idempotencyKey), invalidate: () => [keys.managedConnections],
    onError: (err) => { if (err instanceof DisconnectPendingError) toast(err.message, "info"); },
    onSuccess: ({ authorizeUrl }) => { setDialog(null); go(authorizeUrl); },
  });
  const nativeInstall = useIntentMutation<void, void>({
    keyOf: () => payload,
    run: async (_i, opt) => { onRelink(true); await disconnectForNativeInstall(api, c, opt.idempotencyKey); },
    invalidate: () => [keys.managedConnections],
    onError: (err) => { onRelink(false); if (err instanceof DisconnectPendingError) toast(err.message, "info"); },
    onSuccess: () => setDialog(null),
  });

  const busy = disconnect.isPending || reconnect.isPending || nativeInstall.isPending;
  const reconnectErr = path === "native_install" ? nativeInstall.error : reconnect.error;
  const canReconnect = c.status === "reauthorize" && (path === "composio" || path === "native_install");
  const actions = live ? (
    <div className="flex w-full flex-wrap gap-2 sm:w-auto sm:flex-nowrap sm:justify-end">
      {c.status === "reauthorize" && path === "reopen" ? (
        <p className="max-w-xs text-xs text-meta" data-testid="shopify-reopen-note">
          To reconnect, open ZS Business Connections in your Shopify admin.
        </p>
      ) : c.status === "reauthorize" && path !== "none" ? (
        <Button variant="primary" disabled={leaving} aria-busy={leaving}
          onClick={() => { reconnect.reset(); nativeInstall.reset(); setDialog("reconnect"); }}>
          <ArrowsClockwise aria-hidden />Reconnect<span className="sr-only"> {name}</span>
        </Button>
      ) : null}
      <Button variant="danger-outline" onClick={() => { disconnect.reset(); setDialog("disconnect"); }}>
        <Plugs aria-hidden />Disconnect<span className="sr-only"> {name}</span>
      </Button>
    </div>
  ) : null;

  return (
    <ConnRow rowId={`shopify-${c.id}`} testId="shopify-row" headingRef={headingRef}
      name={name} status={STATE[c.status]} statusTestId="shopify-status" actions={actions}>
      <p className="text-sm break-words text-fg-2" data-testid="shopify-domain">{c.accountDomain}</p>
      <p className="text-xs text-meta">Checked {relativeTime(c.lastCheckedAt).toLowerCase()}</p>
      {c.status === "reauthorize" ? <Warning testId="shopify-warning">{reauthorizeMessage(c.reauthorizeReason)}</Warning> : null}
      {c.status === "active" && c.readBlocked ? <Warning testId="shopify-warning">{READ_BLOCKED_MESSAGE}</Warning> : null}
      {c.status === "disconnecting" ? (
        <p className="text-xs text-meta">Removing our access and asking Shopify to remove the app&apos;s access.</p>
      ) : null}
      {c.revokeFailed ? <Warning testId="shopify-warning">{REVOKE_FAILED_MESSAGE}</Warning> : null}
      <ActionDialog open={live && dialog === "disconnect"} onOpenChange={(o) => setDialog(o ? "disconnect" : null)}
        title={DISCONNECT_TITLE} description={`${name} (${c.accountDomain}) stops syncing with Zero Sum.`}
        bullets={DISCONNECT_BULLETS} listTestId="shopify-disconnect-copy"
        error={disconnect.isError ? <ErrorNote error={disconnect.error} /> : null}
        cancelLabel="Keep connected" confirmLabel="Disconnect" busyLabel="Disconnecting…" confirmVariant="danger"
        busy={disconnect.isPending} onConfirm={() => { onAction(); disconnect.mutate(c.id); }} onCloseAutoFocus={onCloseAutoFocus} />
      <ActionDialog open={canReconnect && dialog === "reconnect"} onOpenChange={(o) => setDialog(o ? "reconnect" : null)}
        title={RECONNECT_TITLE} description={`${name} (${c.accountDomain})`}
        bullets={RECONNECT_BULLETS[path === "native_install" ? "native_install" : "composio"]} listTestId="shopify-reconnect-copy"
        error={reconnectErr ? (
          <p role="alert" className="text-sm text-danger" data-testid="shopify-reconnect-error">{connectErrorMessage(reconnectErr)}</p>
        ) : null}
        cancelLabel="Not now" confirmLabel="Reconnect" busyLabel="Reconnecting…"
        confirmIcon={<ArrowsClockwise aria-hidden />} busy={busy}
        onConfirm={() => { onAction(); (path === "native_install" ? nativeInstall : reconnect).mutate(); }} />
    </ConnRow>
  );
}
