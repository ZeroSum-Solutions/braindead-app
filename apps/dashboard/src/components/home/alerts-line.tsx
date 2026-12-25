"use client";

import Link from "next/link";
import { LINK_CLS } from "@/components/account/shared";
import { useAlerts } from "@/lib/queries";
import { APPROVE_REPLIES, useCan } from "@/lib/session";

/** Says it only when it is known: nothing while loading, after a failed read, or when the server sends no alerts. */
export function AlertsLine() {
  const can = useCan(APPROVE_REPLIES), { data } = useAlerts(can);
  if (!can || !data || data.publicKey === null || data.state === "on") return null;
  return (
    <p className="mb-4 text-body text-muted lg:mb-6" data-testid="home-alerts">
      {data.state === "other" ? "Alerts are off for you on this device." : "Alerts are off on this device."} <Link href="/account/settings#alerts" className={LINK_CLS}>{data.state === "off" || data.state === "other" ? "Turn on alerts" : "See why"}</Link>
    </p>
  );
}
