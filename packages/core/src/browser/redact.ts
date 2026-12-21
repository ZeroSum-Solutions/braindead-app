// BT-8: redact echoed sign-in values (raw, URI/form-encoded, case-insensitive) into placeholders.
export interface SecretValues { readonly username: string; readonly password: string }
export interface SecretRedactor { text(value: string): string; url(value: string): string; deep<T>(value: T): T }

const PLACEHOLDERS = ["{{username}}", "{{password}}"];
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const variants = (v: string) =>
  [...new Set([v, encodeURIComponent(v), new URLSearchParams({ v }).toString().slice(2), encodeURI(v)])].filter(Boolean);

export function createSecretRedactor(secrets: SecretValues | null | undefined): SecretRedactor {
  const entries = secrets
    ? ([[secrets.password, "{{password}}"], [secrets.username, "{{username}}"]] as const)
        .flatMap(([v, placeholder]) => (v ? variants(v).map((form) => ({ form, placeholder })) : []))
    : [];
  // Longest form first, credentials before placeholders on ties, so re-redaction is idempotent.
  const forms = [...entries.map((e) => e.form), ...PLACEHOLDERS].sort((a, b) => b.length - a.length);
  const map = new Map<string, string>();
  for (const e of entries) if (!map.has(e.form.toLowerCase())) map.set(e.form.toLowerCase(), e.placeholder);
  const pattern = entries.length ? new RegExp(forms.map(escapeRe).join("|"), "gi") : null;

  const text = (v: string) => (pattern ? v.replace(pattern, (m) => map.get(m.toLowerCase()) ?? m) : v);
  const url = (v: string) => {
    const out = text(v);
    if (out === v) return v;
    try { return new URL(out).href; } catch { return out; }
  };
  const deep = <T>(v: T): T => {
    if (typeof v === "string") return text(v) as T;
    if (Array.isArray(v)) return v.map(deep) as T;
    return v && typeof v === "object"
      ? (Object.fromEntries(Object.entries(v).map(([k, item]) => [k, deep(item)])) as T) : v;
  };
  return { text, url, deep };
}
