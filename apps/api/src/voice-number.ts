import { uuidSchema } from "@zs/contracts";
import { parseCliOptions } from "./script-utils.js";

export const VOICE_NUMBER_USAGE =
  "Usage: pnpm voice:number --tenant <uuid> (--forward-to <E.164> [--ring-seconds <5..45>] [--booking-url <https URL>] "
  + "[--disclosure-version <v> [--disclosure <text>]] [--enable | --disable] | --remove)";
export interface VoiceNumberArgs {
  readonly tenantId: string; readonly forwardTo: string | null; readonly ringSeconds?: number;
  readonly textbackEnabled?: boolean; readonly bookingUrl?: string;
  readonly disclosureVersion?: string; readonly disclosureText?: string;
}
const OPTIONS = {
  tenant: { type: "string" }, "forward-to": { type: "string" }, "ring-seconds": { type: "string" },
  "booking-url": { type: "string" }, "disclosure-version": { type: "string" }, disclosure: { type: "string" },
  enable: { type: "boolean", default: false }, disable: { type: "boolean", default: false }, remove: { type: "boolean", default: false },
} as const;

export function parseVoiceNumberArgs(argv: readonly string[]): VoiceNumberArgs | null {
  const parsed = parseCliOptions(argv, OPTIONS);
  if (!parsed) return null;
  const v = parsed.values;
  const tenantId = uuidSchema.safeParse(v.tenant);
  if (!tenantId.success) return null;
  if (v.remove)
    return Object.entries(v).some(([k, val]) => k !== "tenant" && k !== "remove" && val !== undefined && val !== false)
      ? null : { tenantId: tenantId.data, forwardTo: null };
  if (v["forward-to"] === undefined || (v.enable && v.disable)) return null;
  if (v["ring-seconds"] !== undefined && !/^[0-9]{1,3}$/.test(v["ring-seconds"])) return null;
  if (v.disclosure !== undefined && v["disclosure-version"] === undefined) return null;
  return {
    tenantId: tenantId.data, forwardTo: v["forward-to"],
    ...(v["ring-seconds"] === undefined ? {} : { ringSeconds: Number(v["ring-seconds"]) }),
    ...(v.enable ? { textbackEnabled: true } : v.disable ? { textbackEnabled: false } : {}),
    ...(v["booking-url"] === undefined ? {} : { bookingUrl: v["booking-url"] }),
    ...(v["disclosure-version"] === undefined ? {} : { disclosureVersion: v["disclosure-version"] }),
    ...(v.disclosure === undefined ? {} : { disclosureText: v.disclosure }),
  };
}
