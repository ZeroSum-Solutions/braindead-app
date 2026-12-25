"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ActionButton } from "@/components/account/shared";
import { Card, CardHeader, CardTitle } from "@/components/ui/card";
import { ErrorNote } from "@/components/ui/states";
import { useToast } from "@/components/ui/toast";
import { subscribeHere, unsubscribeHere, type AlertsHere, type DeviceAlerts } from "@/lib/alerts";
import { useApi } from "@/lib/api/react";
import { newId } from "@/lib/id";
import { useAlerts, useKeys, useOthersAlerts } from "@/lib/queries";
import { APPROVE_REPLIES, useCan } from "@/lib/session";

const OFF = "Alerts are off on this device.";
const SAYS: Partial<Record<DeviceAlerts, string>> = {
  on: "Alerts are on for this device.",
  other: "Alerts are off for you on this device. Somebody else who signed in here may still get theirs on it.",
};
const WHY_NOT: Partial<Record<DeviceAlerts, string>> = {
  blocked: "This browser blocks alerts from this app. Allow notifications for it in the browser's or phone's settings, then come back here.",
  install: "On an iPhone or iPad, add this app to your Home Screen first: tap Share, then Add to Home Screen. Open it from there and come back here.",
  unsupported: "This browser cannot show alerts. Everything else works.",
};

const NOT_OFF = "Alerts could not be turned off here. Try again, or block notifications for this app in the browser's or phone's settings.";

/**
 * Shown to a member who approves, when the server sends alerts. Anybody else sees it only on a device that still takes
 * another member's alerts, to turn those off (approvals.md A-20).
 */
export function AlertsCard() {
  const can = useCan(APPROVE_REPLIES), alerts = useAlerts(can), others = useOthersAlerts(!can);
  if (!can) return others.data ? <AlertsBody here={{ publicKey: null, state: "other", deviceId: null }} /> : null;
  return alerts.data && alerts.data.publicKey !== null ? <AlertsBody here={alerts.data} /> : null;
}

function AlertsBody({ here: { publicKey, state, deviceId } }: { here: AlertsHere }) {
  const [api, qc, toast, { keys }] = [useApi(), useQueryClient(), useToast(), useKeys()];
  const change = useMutation({
    networkMode: "always",
    mutationFn: async (asked: Promise<NotificationPermission> | null) => {
      if (asked === null) {
        if (deviceId !== null) await api.removeAlertDevice(deviceId, { idempotencyKey: newId() });
        // Without a row of ours to remove, only the browser can stop them.
        if (!await unsubscribeHere() && deviceId === null) throw new Error(NOT_OFF);
        return OFF;
      }
      if (await asked !== "granted" || publicKey === null) return null;
      const subscription = await subscribeHere(publicKey);
      // Not saved: the browser must not keep one that no owner sees or can turn off.
      try { await api.addAlertDevice(subscription, { idempotencyKey: newId() }); } catch (error) { await unsubscribeHere(); throw error; }
      return "Alerts are on for this device.";
    },
    onSuccess: (done) => { if (done) toast(done, "success"); },
    onSettled: () => qc.invalidateQueries({ queryKey: keys.alerts }),
  });
  const on = state === "on", why = WHY_NOT[state];
  // The browser shows its question only in the tap itself, so it is asked before anything else.
  const turnOn = () => change.mutate(Promise.resolve(Notification.requestPermission())), turnOff = () => change.mutate(null);
  return (
    <Card aria-labelledby="alerts-title" id="alerts">
      <CardHeader><div>
        <CardTitle id="alerts-title">Alerts</CardTitle>
        {publicKey === null ? null : <p className="text-sm text-muted">
          One alert on this device when something waits for your approval. It never says who or what it is about.
        </p>}
      </div></CardHeader>
      <p className="text-sm text-fg-2" data-testid="alerts-state">{SAYS[state] ?? OFF}{why ? ` ${why}` : null}</p>
      {change.isError ? <div className="mt-3"><ErrorNote error={change.error}
        {...(change.variables === null ? (deviceId === null ? { message: NOT_OFF } : {}) : { message: "Alerts could not be turned on. Check your connection and try again." })} /></div> : null}
      {why ? null : (
        <div className="mt-3 flex flex-wrap gap-2">
          {on || publicKey === null ? null : <ActionButton busy={change.isPending && change.variables !== null} disabled={change.isPending}
            label="Turn on alerts" busyLabel="Turning on…" onClick={turnOn} />}
          {on || state === "other" ? <ActionButton variant="secondary" busy={change.isPending && change.variables === null} disabled={change.isPending}
            label="Turn off alerts" busyLabel="Turning off…" onClick={turnOff} /> : null}
        </div>
      )}
    </Card>
  );
}
