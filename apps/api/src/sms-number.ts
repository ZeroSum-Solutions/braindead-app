import { uuidSchema } from "@zs/contracts";
import { parseCliOptions } from "./script-utils.js";

export const SMS_NUMBER_USAGE = "Usage: pnpm sms:number --tenant <uuid> (--number <E.164> [--help-reply <text>] | --remove)";
export interface SmsNumberArgs { readonly tenantId: string; readonly phoneNumber: string | null; readonly helpReply?: string }

const OPTIONS = { tenant: { type: "string" }, number: { type: "string" }, "help-reply": { type: "string" }, remove: { type: "boolean", default: false } } as const;

export function parseSmsNumberArgs(argv: readonly string[]): SmsNumberArgs | null {
  const parsed = parseCliOptions(argv, OPTIONS);
  if (!parsed) return null;
  const { values } = parsed;
  const tenantId = uuidSchema.safeParse(values.tenant);
  if (!tenantId.success || values.remove === (values.number !== undefined)) return null;
  if (values.remove) return values["help-reply"] === undefined ? { tenantId: tenantId.data, phoneNumber: null } : null;
  return {
    tenantId: tenantId.data, phoneNumber: values.number!,
    ...(values["help-reply"] === undefined ? {} : { helpReply: values["help-reply"] }),
  };
}
