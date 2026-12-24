import { z } from "zod";
import { actionOutSchema, idSchema, instantSchema, obj, posInt, sha256Schema, targetCmd } from "./primitives.js";

/** Push alerts for waiting approvals (approvals.md A-18..A-20). */
export const ALERT_DEVICE_ADD_ACTION = "alert.device.add", ALERT_DEVICE_REMOVE_ACTION = "alert.device.remove";
export const ALERT_DEVICES_MAX = 10;

/** The push services of Chrome, Firefox, Safari and Edge. Our worker calls the address, so no other host is ever stored. */
const PUSH_SERVICE = /^(?:fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|(?:[a-z0-9-]+\.)+(?:push\.apple\.com|notify\.windows\.com))$/;
export const isPushEndpoint = (value: string): boolean => {
  const url = URL.canParse(value) ? new URL(value) : null;
  // The exact spelling is what was checked and what is called: no other host, port, login or fragment can hide in it.
  return url !== null && url.href === value && url.protocol === "https:" && url.port === "" && url.username === ""
    && url.password === "" && !value.includes("#") && PUSH_SERVICE.test(url.hostname);
};
/** An uncompressed P-256 point (first byte 4), base64url without padding. */
export const webPushPublicKeySchema = z.string().regex(/^B[A-P][A-Za-z0-9_-]{85}$/, "Expected a P-256 public key in base64url");
/** What a browser's `PushSubscription.toJSON()` holds, without `expirationTime`. */
export const alertSubscriptionSchema = obj({
  endpoint: z.string().max(1000).refine(isPushEndpoint, "Not the address of a known push service"),
  keys: obj({ p256dh: webPushPublicKeySchema, auth: z.string().regex(/^[A-Za-z0-9_-]{22}$/) }),
});
export type AlertSubscription = z.infer<typeof alertSubscriptionSchema>;

/** `fingerprint`: SHA-256 of the endpoint, so a phone finds itself without the server showing any address. */
export const alertDeviceSchema = obj({ id: idSchema, fingerprint: sha256Schema, enabledAt: instantSchema });
export type AlertDevice = z.infer<typeof alertDeviceSchema>;
/** `publicKey` null: this server sends no alerts. */
export const alertStatusSchema = obj({ publicKey: webPushPublicKeySchema.nullable(), devices: z.array(alertDeviceSchema).max(ALERT_DEVICES_MAX) });
export type AlertStatus = z.infer<typeof alertStatusSchema>;

const deviceCmd = targetCmd("alert_device", "deviceId");
export const addAlertDeviceCommandSchema = deviceCmd(ALERT_DEVICE_ADD_ACTION, obj({ deviceId: idSchema, subscriptionSha256: sha256Schema }));
export const removeAlertDeviceCommandSchema = deviceCmd(ALERT_DEVICE_REMOVE_ACTION, obj({ deviceId: idSchema }));
export const alertDeviceOutputSchema = actionOutSchema(alertDeviceSchema);
export const alertDeviceRemovedOutputSchema = actionOutSchema(obj({ id: idSchema, removed: z.boolean() }));

/** A-19: all that a message to a phone holds. The phone adds the words, so nothing about a customer can reach a lock screen. */
export const alertMessageSchema = obj({ count: posInt, approvalId: idSchema.nullable() })
  .refine((m) => (m.count === 1) === (m.approvalId !== null), "An approval is named only when the message is about one");
export type AlertMessage = z.infer<typeof alertMessageSchema>;
