import { leadSourceSchema, type LeadSource, type RevenueSource } from "@zs/contracts";

export const LEAD_SOURCE_LABELS: Readonly<Record<LeadSource, string>> = {
  website: "Website", referral: "Referral", phone: "Phone", email: "Email",
  walk_in: "Walk-in", social: "Social", ads: "Ads", other: "Other",
};
export const LEAD_SOURCES: readonly LeadSource[] = leadSourceSchema.options;
export const revenueSourceLabel = (source: RevenueSource) => (source === "unset" ? "No source set" : LEAD_SOURCE_LABELS[source]);
export const ORIGIN_LABELS: Readonly<Record<"website" | "manual" | "owner", string>> = {
  website: "Website", manual: "Added by your team", owner: "Booked by your team",
};
