// Phones that asked for alerts (approvals.md A-18).
import * as C from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { createPublicKey } from "node:crypto";
import type { ActionHandler } from "../actions/dispatch.js";
import { qAll, qFirst, qHit } from "../common.js";
import { iso, lockKey, parseOrFail } from "../crm/rows.js";
import { derivedId } from "../edge/ids.js";
import { sha256Hex } from "../images/port.js";
import { requireMember } from "../members/access.js";

export const ALERT_PERMISSIONS: Readonly<Record<string, C.Permission>> = Object.freeze({
  [C.ALERT_DEVICE_ADD_ACTION]: "approve", [C.ALERT_DEVICE_REMOVE_ACTION]: "approve",
});
const digest = (text: string) => sha256Hex(Buffer.from(text, "utf8"));
/** The command stays in the action log for good, so it names a subscription only by these. */
export const addAlertDevicePayload = (tenantId: string, s: C.AlertSubscription) => ({
  deviceId: derivedId(tenantId, digest(s.endpoint), "alert-device"),
  subscriptionSha256: digest(JSON.stringify([s.endpoint, s.keys.p256dh, s.keys.auth])),
});
/** Node checks that the point is on the curve. */
export const isCurvePoint = (key: string): boolean => {
  const raw = Buffer.from(key, "base64url"), part = (from: number) => raw.subarray(from, from + 32).toString("base64url");
  try { createPublicKey({ key: { kty: "EC", crv: "P-256", x: part(1), y: part(33) }, format: "jwk" }); return true; } catch { return false; }
};
interface DeviceRow { id: string; endpoint: string; enabled_at: Date }
const view = (r: DeviceRow): C.AlertDevice => ({ id: r.id, fingerprint: digest(r.endpoint), enabledAt: iso(r.enabled_at) });
const resolveTarget: ActionHandler["resolveTarget"] = async (_tx, t) => {
  if (t.type !== "alert_device") throw new C.ValidationFailed("Alert device actions require an alert_device target");
  return t;
};

export const alertHandlers: Readonly<Record<string, ActionHandler>> = Object.freeze({
  [C.ALERT_DEVICE_ADD_ACTION]: {
    resolveTarget,
    async handle({ tx, command, binding: { tenantId: t, actorId }, now, config }) {
      const { memberId } = await requireMember(tx, t, actorId, "approve");
      const { payload: p } = parseOrFail(C.addAlertDeviceCommandSchema, command);
      // The subscription travels beside the command. The digest binds the two.
      const s = parseOrFail(C.alertSubscriptionSchema, config.alertSubscription), own = addAlertDevicePayload(t, s);
      if (own.deviceId !== p.deviceId || own.subscriptionSha256 !== p.subscriptionSha256)
        throw new C.ValidationFailed("The subscription is not the one the command names");
      if (!isCurvePoint(s.keys.p256dh)) throw new C.ValidationFailed("The subscription's key is not valid");
      // A takeover changes two members' lists. Serialize registration and trimming across the company.
      await lockKey(tx, `alert-devices:${t}`);
      const row = (await qFirst<DeviceRow>(tx, `INSERT INTO alert_devices AS d (tenant_id,id,member_id,endpoint,p256dh,auth,enabled_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (tenant_id,id) DO UPDATE SET member_id=EXCLUDED.member_id,p256dh=EXCLUDED.p256dh,
          auth=EXCLUDED.auth,enabled_at=CASE WHEN d.member_id=EXCLUDED.member_id THEN d.enabled_at ELSE EXCLUDED.enabled_at END
        RETURNING id,endpoint,enabled_at`, [t, p.deviceId, memberId, s.endpoint, s.keys.p256dh, s.keys.auth, now]))!;
      // `member_id` again: a phone that another member takes over at this moment is theirs, and stays.
      await tx.query(`DELETE FROM alert_devices WHERE tenant_id=$1 AND member_id=$2 AND id IN (SELECT id FROM alert_devices
        WHERE tenant_id=$1 AND member_id=$2 ORDER BY id=$3 DESC,enabled_at DESC,id OFFSET ${C.ALERT_DEVICES_MAX})`, [t, memberId, p.deviceId]);
      return { result: view(row) };
    },
  },
  [C.ALERT_DEVICE_REMOVE_ACTION]: {
    resolveTarget,
    async handle({ tx, command, binding: { tenantId: t, actorId } }) {
      const { memberId } = await requireMember(tx, t, actorId, "approve");
      const { payload: p } = parseOrFail(C.removeAlertDeviceCommandSchema, command);
      const removed = await qHit(tx, "DELETE FROM alert_devices WHERE tenant_id=$1 AND id=$2 AND member_id=$3", [t, p.deviceId, memberId]);
      return { result: { id: p.deviceId, removed } };
    },
  },
});

export const alertStatus = async (tx: Transaction, tId: string, memberId: string, publicKey: string | null): Promise<C.AlertStatus> => ({
  publicKey, devices: (await qAll<DeviceRow>(tx, `SELECT id,endpoint,enabled_at FROM alert_devices WHERE tenant_id=$1 AND member_id=$2
    ORDER BY enabled_at DESC,id LIMIT ${C.ALERT_DEVICES_MAX}`, [tId, memberId])).map(view),
});
