// `{booking_link}` provider (agents.md G-19): tenant's oldest published booking page link.
import { ValidationFailed } from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { qOne } from "../agents/shared.js";
import { bookingPageSnippets } from "../edge/session.js";
import { signBookingKey } from "../intake/keys.js";
import type { BookingLinkProvider } from "./send.js";

export function createBookingLinkProvider(keys: { readonly secret: string; readonly publicBaseUrl: string }): BookingLinkProvider {
  if (typeof keys.secret !== "string" || keys.secret.length < 32)
    throw new ValidationFailed("The booking-key secret must be at least 32 characters");
  let base: URL;
  try { base = new URL(keys.publicBaseUrl); } catch { throw new ValidationFailed("The public base URL is not a URL"); }
  if (base.protocol !== "https:" && base.protocol !== "http:") throw new ValidationFailed("The public base URL must be http or https");
  return async (tx: Transaction, tenantId: string) => {
    const page = await qOne<{ id: string }>(tx,
      "SELECT id FROM booking_pages WHERE tenant_id=$1 AND published ORDER BY created_at, id LIMIT 1", [tenantId]);
    return page ? bookingPageSnippets(keys.publicBaseUrl, signBookingKey(keys.secret, { tenantId, pageId: page.id })).bookingUrl : null;
  };
}
