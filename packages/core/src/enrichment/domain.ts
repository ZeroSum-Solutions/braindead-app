// enrichment.md E-4: only a company domain reaches Treg; consumer mailboxes are excluded.
import { usableEmail } from "../delivery/policy.js";

export const CONSUMER_MAIL_DOMAINS: ReadonlySet<string> = new Set([
  "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "msn.com", "yahoo.com", "ymail.com",
  "rocketmail.com", "aol.com", "icloud.com", "me.com", "mac.com", "proton.me", "protonmail.com", "pm.me",
  "gmx.com", "gmx.net", "mail.com", "zoho.com", "fastmail.com", "hey.com", "comcast.net", "verizon.net",
  "att.net", "sbcglobal.net", "bellsouth.net", "cox.net", "charter.net", "earthlink.net", "juno.com",
  "yahoo.co.uk", "hotmail.co.uk", "outlook.co.uk", "live.co.uk", "yandex.com", "mail.ru", "qq.com", "163.com",
]);
const DOMAIN_RE = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/;

export function normalizeDomain(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const d = raw.trim().toLowerCase().replace(/^www\./, "");
  return d.length >= 3 && d.length <= 253 && DOMAIN_RE.test(d) && !d.includes("..") && d.includes(".") ? d : null;
}

export function emailDomain(email: string | null): string | null {
  const usable = usableEmail(email);
  const at = usable?.lastIndexOf("@") ?? -1;
  return usable && at > 0 ? normalizeDomain(usable.slice(at + 1)) : null;
}

export function companyDomain(profileDomain: string | null, email: string | null): string | null {
  const candidate = normalizeDomain(profileDomain) ?? emailDomain(email);
  return candidate && !CONSUMER_MAIL_DOMAINS.has(candidate) ? candidate : null;
}
