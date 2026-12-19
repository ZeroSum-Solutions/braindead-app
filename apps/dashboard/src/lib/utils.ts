import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";
import { zonedDateKey } from "./time";

export const cn = (...inputs: ClassValue[]) => twMerge(clsx(inputs));
export const formatMoney = (amount: number, currency = "USD", fractionDigits = 0) =>
  new Intl.NumberFormat("en-US", {
    style: "currency", currency, maximumFractionDigits: fractionDigits, minimumFractionDigits: fractionDigits,
  }).format(amount);
export const formatNumber = (value: number) => new Intl.NumberFormat("en-US").format(value);
export const weekChange = (thisWeek: number, lastWeek: number) =>
  lastWeek === 0 ? null : Math.round(((thisWeek - lastWeek) / lastWeek) * 100);

export function relativeTime(iso: string, now = Date.now(), zone = Intl.DateTimeFormat().resolvedOptions().timeZone): string {
  const minutes = Math.round((now - Date.parse(iso)) / 60000);
  if (minutes < 1) return "Just now";
  if (minutes < 60) return `${minutes} min ago`;
  const [today, day] = [zonedDateKey(now, zone), zonedDateKey(iso, zone)];
  if (day === today) return `${Math.round(minutes / 60)} h ago`;
  const days = Math.round((Date.parse(today) - Date.parse(day)) / 86_400_000);
  return days <= 1 ? "Yesterday" : `${days} days ago`;
}

export function initials(name: string | null | undefined): string {
  if (!name) return "?";
  const parts = name.trim().split(/\s+/);
  return ((parts[0]?.[0] ?? "") + (parts.length > 1 ? parts.at(-1)?.[0] ?? "" : "")).toUpperCase();
}

export function formatPhone(phone: string | null): string | null {
  if (!phone) return null;
  const match = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(phone);
  return match ? `+1 ${match[1]} ${match[2]} ${match[3]}` : phone;
}

/** Keeps focus ring unclipped inside horizontal scrollers. */
export const revealOnFocus = (event: { currentTarget: HTMLElement }) => {
  event.currentTarget.scrollIntoView({ block: "nearest", inline: "nearest" });
};

export function currencyDigits(currency: string): number {
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2;
  } catch { return 2; }
}

export function formatMinor(amountMinor: number, currency: string): string {
  const digits = currencyDigits(currency);
  const scale = 10 ** digits;
  const shown = amountMinor % scale === 0 ? 0 : digits;
  try { return formatMoney(amountMinor / scale, currency, shown); } catch { return `${(amountMinor / scale).toFixed(shown)} ${currency}`; }
}
