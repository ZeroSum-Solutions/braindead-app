import type { ResourceSummary } from "./api";

export const resourceLabel = (r: Pick<ResourceSummary, "name">) => r.name?.trim().replace(/\s+appointments?$/i, "") || "Calendar";
export const calendarName = (r: Pick<ResourceSummary, "name">) => r.name?.trim() || "Unnamed calendar";

export function bookingTitle(
  booking: { title?: string | null; source?: string | null },
  resource: Pick<ResourceSummary, "name"> | null | undefined,
): { text: string; fromService: boolean } {
  const own = booking.title?.trim();
  if (own) return { text: own, fromService: false };
  const service = resource?.name?.trim();
  if (service) return { text: service.replace(/\bappointments$/i, (word) => word.slice(0, -1)), fromService: true };
  return { text: booking.source === "website" ? "Website booking" : "Appointment", fromService: false };
}
