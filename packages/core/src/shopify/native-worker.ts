// Connections C-21..C-24, C-29, C-30: native Shopify tier worker (holds client secret + seal keys).
// ID token authenticates every call; `shopify_locks` serializes exchange/refresh per store (no tx
// across I/O); writes fence on `generation`; logs/reports carry no secrets or PII.
import { createHmac, randomInt } from "node:crypto";
import { z } from "zod";
import {
  Conflict, PLAN_CATALOG, SHOPIFY_RECENT_ORDERS_DAYS, SHOPIFY_RECENT_ORDERS_FETCHED, SHOPIFY_RECENT_ORDERS_SHOWN,
  memberEmailSchema, normalizeAccountLabel, shopifyRecentOrderSchema, type HubPlan,
  type ShopifyCreateHubResponse, type ShopifyOrdersResponse, type ShopifyPlanState,
  type ShopifyRecentOrder, type ShopifyRedeemClaimResponse, type ShopifySignInResponse,
  type shopifyClaimConfirmResponseSchema, type shopifyClaimViewSchema,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { setShopifyBilling } from "../billing/shopify-plans.js";
import { shopifyListWindow } from "../connections/catalog.js";
import {
  DAY, HOUR, MINUTE, SECOND, SHOP_GID_RE, TENANT_LIVE_SHOPIFY_SQL,
  asRecord, createWorkerStore, safeReport, tryParseJson,
} from "../connections/shared.js";
import { pgCode } from "../crm/rows.js";
import type { ShopifyClient, ShopifyFailure, ShopifyTokens } from "./client.js";
import { SHOP_DOMAIN, verifyIdToken } from "./id-token.js";
import {
  GET_ORDER_LINE_ITEMS, getOrderQuery, listLineItemsPage,
  listOrdersQuery, listOrdersSearch, orderToRest, recentOrdersQuery,
} from "./orders.js";
import { redactStoreIdentity } from "./redact.js";
import { SealError, openToken, sealToken, type SealKeys } from "./seal.js";
import { verifyWebhookHmac } from "./webhook.js";

const LOCK_MS = 30 * SECOND, REFRESH_AHEAD_MS = 5 * MINUTE, PASS_REFRESH_BELOW_MS = 30 * DAY;
const CLAIM_LIFETIME_MS = 15 * MINUTE, CLAIM_MAX_WRONG = 5, CLAIM_LOCK_MS = HOUR, EVENT_KEEP_MS = 30 * DAY;
const MAX_WEBHOOK_BYTES = 256 * 1024, WEBHOOK_PROBE_MS = 3500; // Shopify requires < 5 s; slow probes return 500.
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789", CODE_LENGTH = 10, MICRO = 1_000_000n;
const TOPICS = new Set(["app/uninstalled", "customers/data_request", "customers/redact", "shop/redact"]);
const TOPIC_SHAPE = /^[a-z_]{1,40}\/[a-z_]{1,40}$/;

export interface ShopifyNativeConfig {
  readonly clientId: string; readonly secrets: { readonly current: string; readonly previous?: string };
  readonly sealKeys: SealKeys; readonly graceDays: number;
}
export interface HubPort {
  createHub(input: { key: string; name: string; ownerEmail: string }):
    Promise<{ kind: "ok"; tenantId: string; name?: string } | { kind: "email_has_hub" } | { kind: "failed" }>;
  signInLink(email: string): Promise<string | null>;
}
type SimpleReportKind =
  | "refreshed" | "needs_reauth" | "non_expiring_refused" | "uninstalled"
  | "delayed_uninstall_dropped" | "redacted" | "redact_skipped_reinstall" | "claim_locked" | "hub_failed";
export type ShopifyNativeReport =
  | { readonly kind: "exchanged"; readonly shop: string; readonly generation: number }
  | { readonly kind: SimpleReportKind; readonly shop: string }
  | { readonly kind: "bound"; readonly tenantId: string; readonly shop: string; readonly via: "create_hub" | "claim" | "relink" }
  | { readonly kind: "webhook"; readonly topic: string; readonly shop: string; readonly status: number; readonly ms: number };
export interface ShopifyNativeDeps {
  readonly service: <T>(work: (tx: Transaction) => Promise<T>) => Promise<T>;
  readonly client: ShopifyClient; readonly clock: { now(): Date }; readonly config: ShopifyNativeConfig;
  readonly hub: HubPort; readonly report?: (event: ShopifyNativeReport) => void;
  readonly newId: () => string; readonly randomCode?: () => string;
}
export interface NativeConnectionRow {
  readonly tenant_id: string; readonly id: string; readonly external_account_id: string; readonly account_domain: string;
  readonly status: string; readonly last_error_code: string | null; readonly revoke_outcome: "revoked" | "failed" | null;
}
export type ShopLink =
  | { readonly state: "none" }
  | { readonly state: "linked"; readonly businessName: string; readonly connection: "active" | "reauthorize" };
export type ShopPlan = ShopifyPlanState;
export type OpenResult =
  | {
    readonly outcome: "ok"; readonly shop: { readonly domain: string; readonly name: string };
    readonly plan: ShopPlan; readonly link: ShopLink;
  }
  | { readonly outcome: "invalid_token" | "unavailable" | "busy" | "not_supported" };
export type OrdersResult = ShopifyOrdersResponse;
export type CreateHubResult = ShopifyCreateHubResponse;
export type RedeemResult = ShopifyRedeemClaimResponse;
export type SignInResult = ShopifySignInResponse;
export type ClaimView = z.infer<typeof shopifyClaimViewSchema>;
export type ConfirmResult = z.infer<typeof shopifyClaimConfirmResponseSchema>;
export type NativeRunResult =
  | { readonly kind: "ok"; readonly projected: unknown }
  | {
    readonly kind: "error"; readonly retryAfterSeconds?: number;
    readonly code: "connection_needs_reconnect" | "provider_permission_denied"
      | "provider_rate_limited" | "provider_unavailable" | "not_found";
  };
export interface WebhookInput {
  readonly rawBody: Uint8Array; readonly hmac: string | null; readonly topic: string | null;
  readonly shopDomain: string | null; readonly webhookId: string | null;
}

interface InstallRow {
  shop_id: string; shop_domain: string; shop_name: string; scopes: string; status: "live" | "needs_reauth" | "uninstalled";
  access_sealed: string | null; access_key_id: string | null; refresh_sealed: string | null; refresh_key_id: string | null;
  access_expires_at: Date | null; refresh_expires_at: Date | null; claim_failures: number; claim_locked_until: Date | null;
  generation: string | number; created_at: Date;
}
const INSTALL_COLS =
  "shop_id, shop_domain, shop_name, scopes, status, access_sealed, access_key_id, refresh_sealed, refresh_key_id,"
  + " access_expires_at, refresh_expires_at, claim_failures, claim_locked_until, generation, created_at";
const CLEAR_INSTALL_TOKENS =
  "status='uninstalled', access_sealed=NULL, access_key_id=NULL, refresh_sealed=NULL, refresh_key_id=NULL,"
  + " access_expires_at=NULL, refresh_expires_at=NULL, generation=generation+1";

const shopGid = (v: unknown): string | null => {
  const s = typeof v === "number" && Number.isSafeInteger(v) ? String(v) : typeof v === "string" ? v : "";
  return /^[1-9][0-9]{0,19}$/.test(s) ? `gid://shopify/Shop/${s}` : null;
};
const toMicro = (text: string): bigint | null => {
  const m = /^([0-9]{1,15})(?:\.([0-9]{1,6}))?$/.exec(text);
  return m ? BigInt(m[1]!) * MICRO + BigInt((m[2] ?? "").padEnd(6, "0")) : null;
};
const fromMicro = (v: bigint): string =>
  `${v / MICRO}.${(v % MICRO).toString().padStart(6, "0").replace(/0+$/, "").padEnd(2, "0")}`;
const shopifyTime = z.iso.datetime({ offset: true });
const statusWord = (v: unknown) => (v == null ? null : typeof v === "string" ? v.toLowerCase() : v);
const safeLabel = (name: string, fallback: string) => normalizeAccountLabel(name) ?? fallback;
const isDup = (e: unknown) => pgCode(e) === "23505";

function recentOrderOf(node: unknown, start: Date, end: Date): (ShopifyRecentOrder & { micro: bigint }) | null {
  const o = asRecord(node), time = o ? shopifyTime.safeParse(o["createdAt"]) : null;
  const amount = asRecord(asRecord(o?.["totalPriceSet"])?.["shopMoney"])?.["amount"];
  const micro = typeof amount === "string" ? toMicro(amount) : null;
  if (!o || !time?.success || micro === null) return null;
  const created = new Date(time.data);
  if (Number.isNaN(created.getTime()) || created.getTime() < start.getTime() || created.getTime() > end.getTime()) return null;
  const shaped = shopifyRecentOrderSchema.safeParse({
    name: o["name"], createdAt: created.toISOString(), displayFinancialStatus: statusWord(o["displayFinancialStatus"]),
    displayFulfillmentStatus: statusWord(o["displayFulfillmentStatus"]), total: { amount: fromMicro(micro), currency: o["currencyCode"] },
  });
  return shaped.success ? { ...shaped.data, micro } : null;
}

export function createShopifyNativeWorker(deps: ShopifyNativeDeps) {
  const { service, client, config, newId } = deps, now = () => deps.clock.now();
  const db = createWorkerStore(service, now, LOCK_MS);
  const report = (e: ShopifyNativeReport) => safeReport(deps.report, e);
  const claimKey = createHmac("sha256", config.sealKeys.current.key).update("shopify-claim-code-v1").digest();
  const codeHash = (code: string) =>
    createHmac("sha256", claimKey).update(code.replace(/[\s-]/g, "").toUpperCase()).digest("hex");
  const makeCode = deps.randomCode ?? (() =>
    Array.from({ length: CODE_LENGTH }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join(""));
  const idConfig = () => ({ clientId: config.clientId, secrets: config.secrets, now });
  const withShopLock = <T>(domain: string, work: () => Promise<T>) =>
    db.withKeyLock("shopify_locks", "shop_domain", domain, newId(), LOCK_MS, work);
  const installByDomain = (domain: string) =>
    db.qRow<InstallRow>(`SELECT ${INSTALL_COLS} FROM shopify_installs WHERE shop_domain=$1`, [domain]);
  const gen = (r: InstallRow) => Number(r.generation);
  const retrySecs = (until: Date) => Math.max(1, Math.ceil((until.getTime() - now().getTime()) / SECOND));
  const withClaimLock = <T>(tenantId: string, fn: (tx: Transaction) => Promise<T>) => service(async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`shopify-claim:${tenantId}`]);
    return fn(tx);
  });

  function unseal(row: InstallRow, column: "access" | "refresh"): string | null {
    const sealed = column === "access" ? row.access_sealed : row.refresh_sealed;
    const keyId = column === "access" ? row.access_key_id : row.refresh_key_id;
    if (sealed === null || keyId === null) return null;
    try { return openToken(config.sealKeys, { shopId: row.shop_id, column }, { text: sealed, keyId }); }
    catch (e) { if (e instanceof SealError) return null; throw e; }
  }
  const sealPair = (shopId: string, t: ShopifyTokens) => {
    const at = now().getTime();
    return {
      access: sealToken(config.sealKeys, { shopId, column: "access" }, t.accessToken),
      refresh: sealToken(config.sealKeys, { shopId, column: "refresh" }, t.refreshToken),
      accessExpires: new Date(at + t.expiresInSeconds * SECOND),
      refreshExpires: new Date(at + t.refreshExpiresInSeconds * SECOND),
    };
  };
  const freshAccess = (r: InstallRow): string | null =>
    r.status === "live" && r.access_expires_at && r.access_expires_at.getTime() - now().getTime() > REFRESH_AHEAD_MS
      ? unseal(r, "access") : null;
  const markConnReauth = (tx: Transaction, where: string, params: readonly unknown[]) =>
    tx.query(`UPDATE connections SET status='reauthorize', reauthorize_reason='auth_error',`
      + ` last_checked_at=$${params.length + 1}, updated_at=$${params.length + 1} WHERE ${where}`, [...params, now()]);

  async function markNeedsReauth(row: InstallRow): Promise<boolean> {
    const moved = await service(async (tx) => {
      const u = await tx.query(
        "UPDATE shopify_installs SET status='needs_reauth', updated_at=$3 WHERE shop_id=$1 AND generation=$2 AND status='live'",
        [row.shop_id, gen(row), now()]);
      if (u.rowCount === 1) await markConnReauth(tx, "tier='native' AND external_account_id=$1 AND status='active'", [row.shop_id]);
      return u.rowCount === 1;
    });
    if (moved) report({ kind: "needs_reauth", shop: row.shop_domain });
    return moved;
  }

  type Access = { kind: "ok"; row: InstallRow; token: string } | { kind: "none" | "reauth" | "unavailable" | "busy" };
  async function refreshInstall(domain: string, force: boolean, signal?: AbortSignal): Promise<Access> {
    const locked = await withShopLock(domain, async (): Promise<Access> => {
      const row = await installByDomain(domain);
      if (!row || row.status === "uninstalled") return { kind: "none" };
      if (row.status === "needs_reauth") return { kind: "reauth" };
      const access = freshAccess(row);
      if (access !== null && !force) return { kind: "ok", row, token: access };
      const refresh = unseal(row, "refresh");
      if (!refresh || !row.refresh_expires_at || row.refresh_expires_at.getTime() <= now().getTime()) {
        await markNeedsReauth(row); return { kind: "reauth" };
      }
      const ans = await client.refresh(row.shop_domain, refresh, signal);
      if (ans.kind === "failed") {
        if (ans.reason === "invalid_grant") { await markNeedsReauth(row); return { kind: "reauth" }; }
        return access !== null ? { kind: "ok", row, token: access } : { kind: "unavailable" };
      }
      const s = sealPair(row.shop_id, ans.tokens);
      const written = await db.qOne(
        `UPDATE shopify_installs SET access_sealed=$3, access_key_id=$4, refresh_sealed=$5, refresh_key_id=$6,
           access_expires_at=$7, refresh_expires_at=$8, updated_at=$9
         WHERE shop_id=$1 AND generation=$2 AND status='live' AND refresh_sealed IS NOT DISTINCT FROM $10`,
        [row.shop_id, gen(row), s.access.text, s.access.keyId, s.refresh.text, s.refresh.keyId,
          s.accessExpires, s.refreshExpires, now(), row.refresh_sealed]);
      if (!written) {
        const cur = await installByDomain(domain);
        return cur?.status === "live" && gen(cur) === gen(row) ? { kind: "unavailable" } : { kind: "none" };
      }
      report({ kind: "refreshed", shop: row.shop_domain });
      return { kind: "ok", row, token: ans.tokens.accessToken };
    });
    return locked.kind === "busy" ? { kind: "busy" } : locked.value;
  }

  async function ensureAccess(domain: string, signal?: AbortSignal): Promise<Access> {
    const row = await installByDomain(domain);
    if (!row || row.status === "uninstalled") return { kind: "none" };
    if (row.status === "needs_reauth") return { kind: "reauth" };
    const access = freshAccess(row);
    return access !== null ? { kind: "ok", row, token: access } : refreshInstall(domain, false, signal);
  }
  async function probe(domain: string, signal?: AbortSignal): Promise<"live" | "gone" | "unknown"> {
    const a = await ensureAccess(domain, signal);
    if (a.kind === "none" || a.kind === "reauth") return "gone";
    if (a.kind !== "ok") return "unknown";
    const s = await client.readShop(domain, a.token, signal);
    return s.kind === "ok" || s.reason === "forbidden" ? "live" : s.reason === "unauthorized" ? "gone" : "unknown";
  }

  type Exchanged = { kind: "ok"; row: InstallRow } | { kind: "invalid" | "unavailable" | "busy" | "refused" };
  async function exchange(domain: string, idToken: string): Promise<Exchanged> {
    const locked = await withShopLock(domain, async (): Promise<Exchanged> => {
      const existing = await installByDomain(domain);
      if (existing && freshAccess(existing) !== null) return { kind: "ok", row: existing };
      const ans = await client.exchangeOffline(domain, idToken);
      if (ans.kind === "failed") {
        if (ans.reason === "non_expiring") { report({ kind: "non_expiring_refused", shop: domain }); return { kind: "refused" }; }
        return ans.reason === "invalid_grant" ? { kind: "invalid" } : { kind: "unavailable" };
      }
      const shop = await client.readShop(domain, ans.tokens.accessToken);
      if (shop.kind === "failed") return { kind: "unavailable" };
      if (shop.shop.domain !== domain) return { kind: "invalid" };
      const s = sealPair(shop.shop.id, ans.tokens), observed = existing === null ? null : gen(existing);
      const cols = "shop_id, shop_domain, shop_name, scopes, status, access_sealed, access_key_id,"
        + " refresh_sealed, refresh_key_id, access_expires_at, refresh_expires_at, installed_at, created_at, updated_at";
      const vals = [shop.shop.id, domain, safeLabel(shop.shop.name, shop.shop.domain), ans.tokens.scope.slice(0, 1000),
        s.access.text, s.access.keyId, s.refresh.text, s.refresh.keyId, s.accessExpires, s.refreshExpires, now()];
      let row: InstallRow | undefined;
      try {
        row = await service(async (tx) => {
          const tail = observed === null ? "ON CONFLICT (shop_id) DO NOTHING"
            : `ON CONFLICT (shop_id) DO UPDATE SET shop_domain=EXCLUDED.shop_domain, shop_name=EXCLUDED.shop_name,
                 scopes=EXCLUDED.scopes, status='live', access_sealed=EXCLUDED.access_sealed,
                 access_key_id=EXCLUDED.access_key_id, refresh_sealed=EXCLUDED.refresh_sealed,
                 refresh_key_id=EXCLUDED.refresh_key_id, access_expires_at=EXCLUDED.access_expires_at,
                 refresh_expires_at=EXCLUDED.refresh_expires_at, generation=shopify_installs.generation+1,
                 installed_at=CASE WHEN shopify_installs.status='uninstalled' THEN EXCLUDED.installed_at
                   ELSE shopify_installs.installed_at END,
                 uninstalled_at=NULL, updated_at=EXCLUDED.updated_at WHERE shopify_installs.generation=$12`;
          const sql = `INSERT INTO shopify_installs (${cols}) VALUES ($1,$2,$3,$4,'live',$5,$6,$7,$8,$9,$10,$11,$11,$11)`
            + ` ${tail} RETURNING ${INSTALL_COLS}`;
          const ins = (await tx.query<InstallRow>(sql, observed === null ? vals : [...vals, observed])).rows[0];
          if (ins) {
            await tx.query(
              `UPDATE connections SET status='active', reauthorize_reason=NULL, last_error_code=NULL, last_checked_at=$2, updated_at=$2
               WHERE tier='native' AND external_account_id=$1 AND status='reauthorize' AND reauthorize_reason='auth_error'`,
              [ins.shop_id, now()]);
          }
          return ins;
        });
      } catch (e) { if (isDup(e)) return { kind: "invalid" }; throw e; }
      if (!row) return { kind: "unavailable" };
      report({ kind: "exchanged", shop: domain, generation: gen(row) });
      return { kind: "ok", row };
    });
    return locked.kind === "busy" ? { kind: "busy" } : locked.value;
  }

  type Auth =
    | { kind: "ok"; row: InstallRow; domain: string }
    | { kind: "invalid_token" | "unavailable" | "busy" | "refused" | "not_installed" };
  async function authenticate(idToken: string, allowExchange = true): Promise<Auth> {
    const v = verifyIdToken(idConfig(), idToken);
    if (!v.ok) return { kind: "invalid_token" };
    const a = await ensureAccess(v.shopDomain);
    if (a.kind === "ok") return { kind: "ok", row: a.row, domain: v.shopDomain };
    if (a.kind === "busy" || a.kind === "unavailable") return { kind: a.kind };
    if (!allowExchange) return { kind: "not_installed" };
    const ex = await exchange(v.shopDomain, idToken);
    return ex.kind === "ok" ? { kind: "ok", row: ex.row, domain: v.shopDomain }
      : { kind: ex.kind === "invalid" ? "invalid_token" : ex.kind };
  }
  async function storeOwner(
    domain: string, idToken: string,
  ): Promise<{ kind: "ok"; email: string } | { kind: "not_owner" | "unavailable" | "invalid_token" }> {
    const ans = await client.exchangeOnline(domain, idToken);
    if (ans.kind === "failed") return { kind: ans.reason === "invalid_grant" ? "invalid_token" : "unavailable" };
    const ok = ans.user.accountOwner && ans.user.emailVerified && ans.user.email !== null;
    const email = ok ? memberEmailSchema.safeParse(ans.user.email) : null;
    return email?.success ? { kind: "ok", email: email.data } : { kind: "not_owner" };
  }
  const linkOf = (shopId: string): Promise<ShopLink> =>
    db.qRow<{ name: string; status: "active" | "reauthorize" }>(
      `SELECT t.name, c.status::text AS status FROM connections c JOIN tenants t ON t.tenant_id=c.tenant_id
       WHERE c.tier='native' AND c.external_account_id=$1 AND c.status IN ('active','reauthorize')`,
      [shopId]).then((r) => (r ? { state: "linked", businessName: r.name, connection: r.status } : { state: "none" }));
  /** C-29: single-statement snapshot of shop link and billing plan. */
  const linkAndPlanOf = async (shopId: string): Promise<{ link: ShopLink; plan: ShopPlan }> => {
    const r = await db.qRow<{ name: string; status: "active" | "reauthorize"; plan: HubPlan | null; plan_status: string | null }>(
      `SELECT t.name, c.status::text AS status, p.plan, p.status::text AS plan_status
       FROM connections c JOIN tenants t ON t.tenant_id=c.tenant_id
       LEFT JOIN tenant_plans p ON p.tenant_id=c.tenant_id AND p.billing_provider='shopify' AND p.shopify_shop_id=c.external_account_id
       WHERE c.tier='native' AND c.external_account_id=$1 AND c.status IN ('active','reauthorize')`, [shopId]);
    if (!r) return { link: { state: "none" }, plan: { state: "none" } };
    const entry = r.plan ? PLAN_CATALOG[r.plan] : undefined;
    return {
      link: { state: "linked", businessName: r.name, connection: r.status },
      plan: !entry ? { state: "none" } : r.plan_status === "trialing" ? { state: "trial", name: entry.name }
        : r.plan_status === "active" || r.plan_status === "past_due" ? { state: "active", name: entry.name } : { state: "none" },
    };
  }
  const linkedShopOf = (domain: string) => db.qRow<{ shop_id: string }>(
    `SELECT i.shop_id FROM shopify_installs i
     JOIN connections c ON c.tier='native' AND c.external_account_id=i.shop_id AND c.status IN ('active','reauthorize')
     WHERE i.shop_domain=$1 AND i.status<>'uninstalled' LIMIT 1`, [domain]).then((r) => r?.shop_id ?? null);
  const storeInUse = (tx: Transaction, shopId: string, domain: string) => tx.query(
    `SELECT 1 FROM connections WHERE status IN ('active','reauthorize','disconnecting') AND toolkit='shopify'
     AND ((tier='native' AND external_account_id=$1) OR account_domain=$2 OR (tier='composio' AND external_account_id=$3)) LIMIT 1`,
    [shopId, domain, SHOP_GID_RE.exec(shopId)![1]!]).then((r) => (r.rowCount ?? 0) > 0);
  const ownerMember = (tx: Transaction, tenantId: string, email: string) => tx.query<{ id: string }>(
    "SELECT id FROM tenant_members WHERE tenant_id=$1 AND lower(email)=$2 AND role='owner' LIMIT 1",
    [tenantId, email]).then((r) => r.rows[0]?.id ?? null);
  const installUnchanged = (tx: Transaction, row: InstallRow) => tx.query<{ status: string; generation: string | number }>(
    "SELECT status::text AS status, generation FROM shopify_installs WHERE shop_id=$1 FOR UPDATE", [row.shop_id])
    .then((r) => r.rows[0]?.status === "live" && Number(r.rows[0].generation) === gen(row));
  async function bind(tx: Transaction, tenantId: string, memberId: string, row: InstallRow): Promise<string> {
    const id = newId();
    await tx.query(
      `INSERT INTO connections (tenant_id,id,tier,toolkit,external_account_id,account_domain,account_label,
         status,connected_by,last_checked_at,created_at,updated_at)
       VALUES ($1,$2,'native','shopify',$3,$4,$5,'active',$6,$7,$7,$7)`,
      [tenantId, id, row.shop_id, row.shop_domain, safeLabel(row.shop_name, row.shop_domain), memberId, now()]);
    await setShopifyBilling(tx, { tenantId, shop: { id: row.shop_id, domain: row.shop_domain }, now: now(), graceDays: config.graceDays });
    return id;
  }

  async function open(input: { idToken: string }): Promise<OpenResult> {
    const auth = await authenticate(input.idToken);
    if (auth.kind === "refused") return { outcome: "not_supported" };
    if (auth.kind !== "ok") return { outcome: auth.kind === "not_installed" ? "unavailable" : auth.kind };
    const { link, plan } = await linkAndPlanOf(auth.row.shop_id);
    return {
      outcome: "ok",
      shop: { domain: auth.row.shop_domain, name: safeLabel(auth.row.shop_name, auth.row.shop_domain) },
      plan, link,
    };
  }
  /** C-30: recent 60-day orders (no customer data, never exchanges a token, checks live link before and after I/O). */
  async function orders(input: { idToken: string }, signal?: AbortSignal): Promise<OrdersResult> {
    const v = verifyIdToken(idConfig(), input.idToken);
    if (!v.ok) return { outcome: "invalid_token" };
    const shopId = await linkedShopOf(v.shopDomain);
    if (!shopId) return { outcome: "not_linked" };
    const access = await ensureAccess(v.shopDomain, signal);
    if (access.kind === "busy") return { outcome: "busy" };
    if (access.kind === "none") return { outcome: "not_linked" };
    if (access.kind !== "ok" || access.row.shop_id !== shopId) return { outcome: "unavailable" };
    const end = now(), start = new Date(end.getTime() - SHOPIFY_RECENT_ORDERS_DAYS * DAY);
    const ans = await client.graphql(v.shopDomain, access.token, recentOrdersQuery(),
      { first: SHOPIFY_RECENT_ORDERS_FETCHED, query: listOrdersSearch({ start, end, status: "any" }) }, signal);
    if (ans.kind === "failed") {
      if (ans.reason === "unauthorized" || ans.reason === "invalid_grant") await markNeedsReauth(access.row);
      return { outcome: "unavailable" };
    }
    if ((await linkedShopOf(v.shopDomain)) !== shopId) return { outcome: "not_linked" };
    const nodes = asRecord(ans.data["orders"])?.["nodes"];
    if (!Array.isArray(nodes)) return { outcome: "unavailable" };
    const seen = nodes.slice(0, SHOPIFY_RECENT_ORDERS_FETCHED)
      .map((n) => recentOrderOf(n, start, end)).filter((o): o is ShopifyRecentOrder & { micro: bigint } => o !== null)
      .sort((x, y) => y.createdAt.localeCompare(x.createdAt));
    const currencies = new Set(seen.map((o) => o.total.currency));
    const total = currencies.size === 1
      ? { amount: fromMicro(seen.reduce((a, o) => a + o.micro, 0n)), currency: [...currencies][0]! } : null;
    return {
      outcome: "ok",
      orders: seen.slice(0, SHOPIFY_RECENT_ORDERS_SHOWN).map(({ micro: _, ...order }) => order),
      summary: { count: seen.length, total },
    };
  }

  async function authVerifiedOwner(idToken: string, checkLock = false) {
    const auth = await authenticate(idToken, false);
    if (auth.kind === "invalid_token" || auth.kind === "not_installed") return { ok: false as const, outcome: auth.kind };
    if (auth.kind !== "ok") return { ok: false as const, outcome: "unavailable" as const };
    const { row, domain } = auth;
    if (checkLock && row.claim_locked_until && row.claim_locked_until.getTime() > now().getTime()) {
      report({ kind: "claim_locked", shop: domain });
      return { ok: false as const, outcome: "locked" as const, retryAfterSeconds: retrySecs(row.claim_locked_until) };
    }
    if ((await linkOf(row.shop_id)).state === "linked") return { ok: false as const, outcome: "already_linked" as const };
    const owner = await storeOwner(domain, idToken);
    return owner.kind === "ok"
      ? { ok: true as const, row, domain, email: owner.email }
      : { ok: false as const, outcome: owner.kind };
  }

  async function createHub(input: { idToken: string }): Promise<CreateHubResult> {
    const gate = await authVerifiedOwner(input.idToken);
    if (!gate.ok) return { outcome: gate.outcome === "locked" ? "unavailable" : gate.outcome };
    const { row, domain, email } = gate;
    if (await service((tx) => storeInUse(tx, row.shop_id, domain))) return { outcome: "store_in_use" };
    const ret = await db.qRow<{ tenant_id: string; name: string }>(
      "SELECT p.tenant_id, t.name FROM tenant_plans p JOIN tenants t ON t.tenant_id=p.tenant_id WHERE p.shopify_shop_id=$1",
      [row.shop_id]);
    if (ret) {
      try {
        const bound = await service(async (tx): Promise<boolean | "gone"> => {
          if (!(await installUnchanged(tx, row))) return "gone";
          const memberId = await ownerMember(tx, ret.tenant_id, email);
          if (!memberId || ((await tx.query(TENANT_LIVE_SHOPIFY_SQL, [ret.tenant_id])).rowCount ?? 0) > 0) return false;
          await bind(tx, ret.tenant_id, memberId, row);
          return true;
        });
        if (bound === "gone") return { outcome: "not_installed" };
        if (bound) {
          report({ kind: "bound", tenantId: ret.tenant_id, shop: domain, via: "relink" });
          return { outcome: "relinked", businessName: ret.name, ownerEmail: email };
        }
      } catch (e) { if (!(e instanceof Conflict)) throw e; }
      return { outcome: "email_has_hub" };
    }
    const key = `shopify-${SHOP_GID_RE.exec(row.shop_id)![1]}`, name = safeLabel(row.shop_name, key);
    const made = await deps.hub.createHub({ key, name, ownerEmail: email });
    if (made.kind === "email_has_hub") return { outcome: "email_has_hub" };
    if (made.kind === "failed") { report({ kind: "hub_failed", shop: domain }); return { outcome: "unavailable" }; }
    try {
      const done = await service(async (tx) => {
        if (!(await installUnchanged(tx, row))) return "gone";
        const memberId = await ownerMember(tx, made.tenantId, email);
        if (!memberId) throw new Error("The new hub has no owner member");
        if (await storeInUse(tx, row.shop_id, domain)) {
          const mine = await tx.query(
            `SELECT 1 FROM connections WHERE tenant_id=$1 AND tier='native' AND toolkit='shopify'
             AND external_account_id=$2 AND status IN ('active','reauthorize','disconnecting') LIMIT 1`,
            [made.tenantId, row.shop_id]);
          return (mine.rowCount ?? 0) > 0 ? "retry" : "taken";
        }
        await bind(tx, made.tenantId, memberId, row);
        return "bound";
      });
      if (done === "gone") return { outcome: "not_installed" };
      if (done === "taken") return { outcome: "store_in_use" };
      if (done === "bound") report({ kind: "bound", tenantId: made.tenantId, shop: domain, via: "create_hub" });
    } catch (e) {
      if (isDup(e)) return { outcome: "store_in_use" };
      if (e instanceof Conflict) { report({ kind: "hub_failed", shop: domain }); return { outcome: "unavailable" }; }
      throw e;
    }
    return { outcome: "created", businessName: made.name ?? name, ownerEmail: email };
  }

  const claimStart = (input: { tenantId: string; memberId: string }) => withClaimLock(input.tenantId, async (tx) => {
    if (((await tx.query(TENANT_LIVE_SHOPIFY_SQL, [input.tenantId])).rowCount ?? 0) > 0) return { outcome: "already_connected" as const };
    const code = makeCode(), claimId = newId(), expiresAt = new Date(now().getTime() + CLAIM_LIFETIME_MS);
    await tx.query(
      `UPDATE shopify_claims SET status=CASE WHEN expires_at<=$2 THEN 'expired' ELSE 'cancelled' END, updated_at=$2
       WHERE tenant_id=$1 AND status IN ('open','redeemed')`, [input.tenantId, now()]);
    await tx.query(
      `INSERT INTO shopify_claims (tenant_id,id,created_by,code_hash,status,expires_at,created_at,updated_at)
       VALUES ($1,$2,$3,$4,'open',$5,$6,$6)`, [input.tenantId, claimId, input.memberId, codeHash(code), expiresAt, now()]);
    return { outcome: "started" as const, claimId, code, expiresAt: expiresAt.toISOString() };
  });
  async function claimStatus(input: { tenantId: string }): Promise<ClaimView | null> {
    await db.q(
      "UPDATE shopify_claims SET status='expired', updated_at=$2 WHERE tenant_id=$1 AND status IN ('open','redeemed') AND expires_at<=$2",
      [input.tenantId, now()]);
    const r = await db.qRow<{
      id: string; status: "open" | "redeemed"; expires_at: Date; shop_domain: string | null; shop_name: string | null;
    }>(
      "SELECT id, status::text AS status, expires_at, shop_domain, shop_name FROM shopify_claims"
      + " WHERE tenant_id=$1 AND status IN ('open','redeemed')", [input.tenantId]);
    if (!r) return null;
    const shop = r.shop_domain && r.shop_name ? { shop: { domain: r.shop_domain, name: r.shop_name } } : {};
    return { id: r.id, status: r.status, expiresAt: r.expires_at.toISOString(), ...shop };
  }
  const claimCancel = (input: { tenantId: string; claimId: string }): Promise<{ outcome: "cancelled" | "not_found" }> =>
    db.qOne(
      "UPDATE shopify_claims SET status='cancelled', updated_at=$3 WHERE tenant_id=$1 AND id=$2 AND status IN ('open','redeemed')",
      [input.tenantId, input.claimId, now()]).then((ok) => ({ outcome: ok ? "cancelled" : "not_found" }));

  async function redeemClaim(input: { idToken: string; code: string }): Promise<RedeemResult> {
    const gate = await authVerifiedOwner(input.idToken, true);
    if (!gate.ok) return gate.outcome === "locked"
      ? { outcome: "locked", retryAfterSeconds: gate.retryAfterSeconds } : { outcome: gate.outcome };
    const { row, domain } = gate, hash = codeHash(input.code);
    const found = await service(
      async (tx): Promise<{ kind: "redeemed"; name: string } | { kind: "wrong" } | { kind: "locked"; until: Date }> => {
      const c = (await tx.query<{ claim_failures: number; claim_locked_until: Date | null }>(
        "SELECT claim_failures, claim_locked_until FROM shopify_installs WHERE shop_id=$1 FOR UPDATE", [row.shop_id])).rows[0];
      if (!c) return { kind: "wrong" };
      if (c.claim_locked_until && c.claim_locked_until.getTime() > now().getTime()) return { kind: "locked", until: c.claim_locked_until };
      const claim = (await tx.query<{ tenant_id: string }>(
        `UPDATE shopify_claims SET status='redeemed', shop_id=$2, shop_domain=$3, shop_name=$4, redeemed_at=$5, updated_at=$5
         WHERE code_hash=$1 AND status='open' AND expires_at>$5 RETURNING tenant_id`,
        [hash, row.shop_id, domain, safeLabel(row.shop_name, domain), now()])).rows[0];
      if (claim) {
        await tx.query("UPDATE shopify_installs SET claim_failures=0, claim_locked_until=NULL WHERE shop_id=$1", [row.shop_id]);
        const name = (await tx.query<{ name: string }>("SELECT name FROM tenants WHERE tenant_id=$1", [claim.tenant_id]))
          .rows[0]?.name ?? "";
        return { kind: "redeemed", name };
      }
      // C-21: idempotent replay of the code already redeemed by this same store.
      const again = (await tx.query<{ name: string }>(
        `SELECT t.name FROM shopify_claims c JOIN tenants t ON t.tenant_id=c.tenant_id
         WHERE c.code_hash=$1 AND c.status='redeemed' AND c.shop_id=$2 AND c.expires_at>$3`,
        [hash, row.shop_id, now()])).rows[0];
      if (again) return { kind: "redeemed", name: again.name };
      const fails = Number(c.claim_failures) + 1, lock = fails >= CLAIM_MAX_WRONG;
      await tx.query("UPDATE shopify_installs SET claim_failures=$2, claim_locked_until=$3, updated_at=$4 WHERE shop_id=$1",
        [row.shop_id, lock ? 0 : fails, lock ? new Date(now().getTime() + CLAIM_LOCK_MS) : null, now()]);
      return { kind: "wrong" };
    });
    if (found.kind === "locked") {
      report({ kind: "claim_locked", shop: domain });
      return { outcome: "locked", retryAfterSeconds: retrySecs(found.until) };
    }
    return found.kind === "wrong" ? { outcome: "invalid_code" } : { outcome: "redeemed", businessName: found.name };
  }
  async function claimConfirm(input: { tenantId: string; claimId: string; memberId: string }): Promise<ConfirmResult> {
    try {
      return await withClaimLock(input.tenantId, async (tx): Promise<ConfirmResult> => {
        const claim = (await tx.query<{ status: string; expires_at: Date; shop_id: string | null }>(
          "SELECT status::text AS status, expires_at, shop_id FROM shopify_claims WHERE tenant_id=$1 AND id=$2 FOR UPDATE",
          [input.tenantId, input.claimId])).rows[0];
        if (!claim) return { outcome: "not_found" };
        if (claim.status !== "redeemed" || !claim.shop_id) return { outcome: "not_redeemed" };
        if (claim.expires_at.getTime() <= now().getTime()) return { outcome: "expired" };
        const install = (await tx.query<InstallRow>(
          `SELECT ${INSTALL_COLS} FROM shopify_installs WHERE shop_id=$1 FOR UPDATE`, [claim.shop_id])).rows[0];
        if (!install || install.status !== "live") return { outcome: "install_gone" };
        if (await storeInUse(tx, install.shop_id, install.shop_domain)) return { outcome: "store_in_use" };
        if (((await tx.query(TENANT_LIVE_SHOPIFY_SQL, [input.tenantId])).rowCount ?? 0) > 0) return { outcome: "tenant_has_store" };
        const connectionId = await bind(tx, input.tenantId, input.memberId, install);
        await tx.query("UPDATE shopify_claims SET status='confirmed', confirmed_at=$3, updated_at=$3 WHERE tenant_id=$1 AND id=$2",
          [input.tenantId, input.claimId, now()]);
        report({ kind: "bound", tenantId: input.tenantId, shop: install.shop_domain, via: "claim" });
        return { outcome: "confirmed", connectionId };
      });
    } catch (e) {
      if (e instanceof Conflict) {
        const reason = String((e as { details?: { reason?: unknown } }).details?.reason ?? "billing_conflict");
        return { outcome: "billing_conflict", reason };
      }
      if (isDup(e)) return { outcome: "store_in_use" };
      throw e;
    }
  }
  async function signIn(input: { idToken: string }): Promise<SignInResult> {
    const auth = await authenticate(input.idToken, false);
    if (auth.kind === "invalid_token") return { outcome: "invalid_token" };
    if (auth.kind !== "ok") return { outcome: "unavailable" };
    const owner = await storeOwner(auth.domain, input.idToken);
    if (owner.kind !== "ok") return { outcome: owner.kind };
    const ok = await db.qHit(
      `SELECT 1 FROM connections c JOIN tenant_members m ON m.tenant_id=c.tenant_id AND m.role='owner' AND lower(m.email)=$2
       WHERE c.tier='native' AND c.external_account_id=$1 AND c.status IN ('active','reauthorize') LIMIT 1`,
      [auth.row.shop_id, owner.email]);
    const url = ok ? await deps.hub.signInLink(owner.email) : null;
    return url === null ? { outcome: "not_available" } : { outcome: "ok", url };
  }

  async function run(
    input: { row: NativeConnectionRow; tool: string; arguments: Record<string, unknown> }, signal?: AbortSignal,
  ): Promise<NativeRunResult> {
    const access = await ensureAccess(input.row.account_domain);
    if (access.kind === "reauth") {
      await service((tx) => markConnReauth(tx, "tenant_id=$1 AND id=$2 AND status='active'", [input.row.tenant_id, input.row.id]));
      return { kind: "error", code: "connection_needs_reconnect" };
    }
    if (access.kind === "none") return { kind: "error", code: "connection_needs_reconnect" };
    if (access.kind !== "ok") return { kind: "error", code: "provider_unavailable" };
    if (access.row.shop_id !== input.row.external_account_id) return { kind: "error", code: "not_found" };
    const isList = input.tool === "shopify_list_orders";
    if (!isList && input.tool !== "shopify_get_order") return { kind: "error", code: "not_found" };
    const args = input.arguments as {
      createdAfter?: string; createdBefore?: string; status?: "open" | "closed" | "cancelled" | "any";
      limit?: number; orderId?: unknown;
    };
    const first = Math.min(args.limit ?? 50, 50), win = shopifyListWindow(args, now());
    const ans = isList
      ? await client.graphql(input.row.account_domain, access.token, listOrdersQuery(),
        { first, query: listOrdersSearch({ ...win, status: args.status ?? "any" }), lineItems: listLineItemsPage(first) }, signal)
      : await client.graphql(input.row.account_domain, access.token, getOrderQuery(),
        { id: `gid://shopify/Order/${String(args.orderId)}`, lineItems: GET_ORDER_LINE_ITEMS }, signal);
    if (ans.kind === "failed") return failureToRun(ans.reason, input.row, access.row);
    if (isList) {
      const nodes = asRecord(ans.data["orders"])?.["nodes"];
      return Array.isArray(nodes) ? { kind: "ok", projected: { orders: nodes.map(orderToRest) } }
        : { kind: "error", code: "provider_unavailable" };
    }
    return ans.data["order"] === null
      ? { kind: "error", code: "not_found" } : { kind: "ok", projected: orderToRest(ans.data["order"]) };
  }
  async function failureToRun(reason: ShopifyFailure, row: NativeConnectionRow, install: InstallRow): Promise<NativeRunResult> {
    if (reason === "unauthorized" || reason === "invalid_grant") {
      return (await markNeedsReauth(install))
        ? { kind: "error", code: "connection_needs_reconnect" } : { kind: "error", code: "provider_unavailable" };
    }
    if (reason === "forbidden") {
      await db.q(
        "UPDATE connections SET last_error_code='provider_permission_denied', updated_at=$3"
        + " WHERE tenant_id=$1 AND id=$2 AND status='active'",
        [row.tenant_id, row.id, now()]);
      return { kind: "error", code: "provider_permission_denied" };
    }
    return reason === "rate_limited"
      ? { kind: "error", code: "provider_rate_limited", retryAfterSeconds: 10 } : { kind: "error", code: "provider_unavailable" };
  }
  async function finishDisconnect(row: NativeConnectionRow): Promise<"disconnected" | "pending"> {
    let outcome: "revoked" | "failed" = row.revoke_outcome ?? "revoked";
    if (row.revoke_outcome === null) {
      const a = await ensureAccess(row.account_domain);
      if (a.kind === "ok") {
        const g = await client.uninstall(row.account_domain, a.token);
        if (g.kind === "failed") {
          if (g.reason === "unavailable" || g.reason === "rate_limited") {
            await db.q(
              "UPDATE connections SET last_error_code='delete_failed', updated_at=$3"
              + " WHERE tenant_id=$1 AND id=$2 AND status='disconnecting'", [row.tenant_id, row.id, now()]);
            return "pending";
          }
          outcome = g.reason === "unauthorized" ? "revoked" : "failed";
        }
      } else if (a.kind === "busy" || a.kind === "unavailable") return "pending";
      else if (a.kind === "reauth") outcome = "failed";
    }
    await service(async (tx) => {
      await tx.query(
        `UPDATE shopify_installs SET ${CLEAR_INSTALL_TOKENS}, uninstalled_at=$2, updated_at=$2 WHERE shop_id=$1 AND status<>'uninstalled'`,
        [row.external_account_id, now()]);
      await tx.query(
        `UPDATE connections SET status='disconnected', account_label=NULL, revoke_outcome=$3, last_error_code=$4,
           last_checked_at=$5, claimed_until=NULL, updated_at=$5 WHERE tenant_id=$1 AND id=$2 AND status='disconnecting'`,
        [row.tenant_id, row.id, outcome, outcome === "failed" ? "revoke_failed" : null, now()]);
    });
    return "disconnected";
  }

  async function redactHistory(tx: Transaction, shopId: string, shopDomain: string, shopName: string | undefined) {
    const bound = (await tx.query<{ tenant_id: string; id: string; account_label: string | null }>(
      "SELECT tenant_id, id, account_label FROM connections WHERE tier='native' AND external_account_id=$1 FOR UPDATE", [shopId])).rows;
    if (!bound.length) return;
    const names = [shopName, ...bound.map((r) => r.account_label)].filter((n): n is string => typeof n === "string");
    const id = { domain: shopDomain, shopId, names };
    const hist = (await tx.query<{ tenant_id: string; id: string; idempotency_key: string; payload: unknown; result: unknown }>(
      `SELECT a.tenant_id, a.id, a.idempotency_key, a.payload, a.result FROM actions a
       WHERE a.target->>'type'='connection' AND (a.tenant_id, a.target->>'id') IN
         (SELECT t, i::text FROM unnest($1::uuid[], $2::uuid[]) AS x(t, i)) FOR UPDATE`,
      [bound.map((r) => r.tenant_id), bound.map((r) => r.id)])).rows;
    for (const r of hist) {
      const key = redactStoreIdentity(r.idempotency_key, id) === r.idempotency_key ? r.idempotency_key : `redacted:${r.id}`;
      await tx.query("UPDATE actions SET idempotency_key=$3, payload=$4::jsonb, result=$5::jsonb WHERE tenant_id=$1 AND id=$2",
        [r.tenant_id, r.id, key, JSON.stringify(redactStoreIdentity(r.payload, id)),
          JSON.stringify(redactStoreIdentity(r.result, id))]);
    }
    const evs = (await tx.query<{ tenant_id: string; id: string; payload: unknown }>(
      `SELECT tenant_id, id, payload FROM outbox
       WHERE (tenant_id, action_id) IN (SELECT t, i FROM unnest($1::uuid[], $2::uuid[]) AS x(t, i)) FOR UPDATE`,
      [hist.map((r) => r.tenant_id), hist.map((r) => r.id)])).rows;
    for (const r of evs) {
      await tx.query("UPDATE outbox SET payload=$3::jsonb WHERE tenant_id=$1 AND id=$2",
        [r.tenant_id, r.id, JSON.stringify(redactStoreIdentity(r.payload, id))]);
    }
  }

  /** C-24: HMAC-verified webhooks with anti-spoofing and reinstall guards. */
  async function webhook(input: WebhookInput): Promise<{ status: 200 | 401 | 500 }> {
    const started = now().getTime();
    const done = (status: 200 | 401 | 500, topic = "unknown", shop = "unknown") => {
      report({ kind: "webhook", topic, shop, status, ms: Math.max(0, now().getTime() - started) });
      return { status };
    };
    const st = input.topic && TOPIC_SHAPE.test(input.topic) ? input.topic : undefined;
    const ss = input.shopDomain && SHOP_DOMAIN.test(input.shopDomain) ? input.shopDomain : undefined;
    if (input.rawBody.byteLength > MAX_WEBHOOK_BYTES || !verifyWebhookHmac(config.secrets, input.rawBody, input.hmac)) {
      return done(401, st, ss);
    }
    const { topic, shopDomain, webhookId } = input;
    if (!topic || !shopDomain || !webhookId || !st || !ss || webhookId.length > 128) return done(401, st, ss);
    const parsedBody = tryParseJson(Buffer.from(input.rawBody).toString("utf8"));
    const body = parsedBody.ok ? asRecord(parsedBody.value) : undefined;
    if (!body) return done(401);
    if (!TOPICS.has(topic)) return done(200, topic, shopDomain);
    const shopField = topic === "app/uninstalled" ? "myshopify_domain" : "shop_domain";
    if (String(body[shopField] ?? "").toLowerCase() !== shopDomain) return done(401, topic, shopDomain);
    if (topic === "shop/redact" && ("customer" in body || "orders_to_redact" in body || "orders_requested" in body)) {
      return done(401, topic, shopDomain);
    }
    const bodyGid = shopGid(topic === "app/uninstalled" ? body["id"] : body["shop_id"]);
    if (topic !== "app/uninstalled" && bodyGid === null) return done(401, topic, shopDomain);
    if (await db.qHit("SELECT 1 FROM shopify_webhook_events WHERE webhook_id=$1", [webhookId])) return done(200, topic, shopDomain);
    const recordEv = (tx: Transaction) => tx.query(
      "INSERT INTO shopify_webhook_events (webhook_id, topic, shop_domain, received_at) VALUES ($1,$2,$3,$4)"
      + " ON CONFLICT (webhook_id) DO NOTHING", [webhookId, topic, shopDomain, now()]).then((r) => r.rowCount === 1);
    const install = await installByDomain(shopDomain);
    if (install && bodyGid !== null && install.shop_id !== bodyGid) return done(401, topic, shopDomain);
    if (topic === "customers/data_request" || topic === "customers/redact") {
      await service(recordEv);
      return done(200, topic, shopDomain);
    }
    if (install && install.status !== "uninstalled") {
      const state = await probe(shopDomain, AbortSignal.timeout(WEBHOOK_PROBE_MS));
      if (state === "unknown") return done(500, topic, shopDomain);
      if (state === "live") {
        if (topic === "app/uninstalled") report({ kind: "delayed_uninstall_dropped", shop: shopDomain });
        await service(recordEv);
        return done(200, topic, shopDomain);
      }
    }
    if (topic === "app/uninstalled") {
      if (!install || install.status === "uninstalled") { await service(recordEv); return done(200, topic, shopDomain); }
      const applied = await service(async (tx) => {
        if (!(await recordEv(tx))) return false;
        const m = await tx.query(
          `UPDATE shopify_installs SET ${CLEAR_INSTALL_TOKENS}, uninstalled_at=$3, updated_at=$3
           WHERE shop_id=$1 AND generation=$2 AND status<>'uninstalled'`, [install.shop_id, gen(install), now()]);
        if (m.rowCount !== 1) return false;
        await tx.query(
          `UPDATE connections SET status='disconnected', account_label=NULL, revoke_outcome='revoked',
             last_error_code=NULL, last_checked_at=$2, claimed_until=NULL, updated_at=$2
           WHERE tier='native' AND external_account_id=$1 AND status IN ('active','reauthorize','disconnecting')`,
          [install.shop_id, now()]);
        return true;
      });
      if (applied) report({ kind: "uninstalled", shop: shopDomain });
      return done(200, topic, shopDomain);
    }
    const shopId = install?.shop_id ?? bodyGid!;
    const erased = await service(async (tx) => {
      if (!(await recordEv(tx))) return null;
      const cur = (await tx.query<{ status: string; generation: string | number; created_at: Date }>(
        "SELECT status::text AS status, generation, created_at FROM shopify_installs WHERE shop_domain=$1 FOR UPDATE",
        [shopDomain])).rows[0];
      const reinstalled = install === null
        ? cur !== undefined && cur.status !== "uninstalled"
        : cur !== undefined && (Number(cur.generation) !== gen(install)
          || new Date(cur.created_at).getTime() !== new Date(install.created_at).getTime());
      if (reinstalled) return false;
      await redactHistory(tx, shopId, shopDomain, install?.shop_name);
      await tx.query(
        `UPDATE connections SET status='disconnected', account_label=NULL, revoke_outcome=coalesce(revoke_outcome,'revoked'),
           updated_at=$2 WHERE tier='native' AND external_account_id=$1 AND status<>'disconnected'`, [shopId, now()]);
      await tx.query(
        "UPDATE connections SET account_domain='redacted.invalid', external_account_id='redacted'"
        + " WHERE tier='native' AND external_account_id=$1 AND status='disconnected'", [shopId]);
      await tx.query("DELETE FROM shopify_claims WHERE shop_id=$1 OR shop_domain=$2", [shopId, shopDomain]);
      await tx.query("DELETE FROM shopify_installs WHERE shop_domain=$1", [shopDomain]);
      await tx.query("DELETE FROM shopify_locks WHERE shop_domain=$1", [shopDomain]);
      await tx.query("DELETE FROM shopify_webhook_events WHERE shop_domain=$1 AND webhook_id<>$2", [shopDomain, webhookId]);
      await tx.query("UPDATE shopify_webhook_events SET shop_domain='redacted.myshopify.com' WHERE webhook_id=$1", [webhookId]);
      return true;
    });
    if (erased === true) report({ kind: "redacted", shop: shopDomain });
    else if (erased === false) report({ kind: "redact_skipped_reinstall", shop: shopDomain });
    return done(200, topic, shopDomain);
  }

  async function pass(ctx: { readonly deadline: number }): Promise<{ refreshed: number }> {
    let refreshed = 0;
    const due = (await db.q<{ shop_domain: string }>(
      `SELECT shop_domain FROM shopify_installs WHERE status='live' AND (refresh_expires_at<=$1 OR access_expires_at<=$2)
       ORDER BY refresh_expires_at LIMIT 25`,
      [new Date(now().getTime() + PASS_REFRESH_BELOW_MS), new Date(now().getTime() - DAY)])).rows;
    for (const { shop_domain } of due) {
      const left = ctx.deadline - now().getTime();
      if (left <= 0) break;
      if ((await refreshInstall(shop_domain, true, AbortSignal.timeout(left))).kind === "ok") refreshed += 1;
    }
    await service(async (tx) => {
      await tx.query("DELETE FROM shopify_webhook_events WHERE received_at < $1", [new Date(now().getTime() - EVENT_KEEP_MS)]);
      await tx.query("DELETE FROM shopify_locks WHERE held_until < $1", [now()]);
      await tx.query(
        "UPDATE shopify_claims SET status='expired', updated_at=$1 WHERE status IN ('open','redeemed') AND expires_at<=$1", [now()]);
    });
    return { refreshed };
  }

  return {
    open, orders, createHub, claimStart, claimStatus, claimCancel, redeemClaim,
    claimConfirm, signIn, run, finishDisconnect, webhook, pass, probe,
  };
}
export type ShopifyNativeWorker = ReturnType<typeof createShopifyNativeWorker>;
