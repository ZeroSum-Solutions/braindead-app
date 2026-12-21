// C-24: shop/redact anonymises store identity in action history/outbox rows without mutating inputs.
export const REDACTED_DOMAIN = "redacted.invalid", REDACTED = "redacted";
const NULL_KEYS = new Set(["accountLabel", "account_label", "shopName", "shop_name"]);
const NAME_KEYS = new Set(["name", "label", "store", "storeName", "shop"]);
const escapeRe = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export interface StoreIdentity { readonly domain: string; readonly shopId: string; readonly names: readonly string[] }

export function redactStoreIdentity(value: unknown, identity: StoreIdentity): unknown {
  const names = new Set(identity.names.map((n) => n.trim().toLowerCase()).filter(Boolean));
  const domain = new RegExp(escapeRe(identity.domain), "gi"), gid = new RegExp(escapeRe(identity.shopId), "g");
  const walk = (node: unknown, key: string | null): unknown => {
    if (typeof node === "string") {
      return key !== null && NAME_KEYS.has(key) && names.has(node.trim().toLowerCase())
        ? REDACTED : node.replace(domain, REDACTED_DOMAIN).replace(gid, REDACTED);
    }
    if (Array.isArray(node)) return node.map((child) => walk(child, key));
    if (typeof node !== "object" || node === null) return node;
    return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, NULL_KEYS.has(k) && typeof v === "string" ? null : walk(v, k)]));
  };
  return walk(value, null);
}
