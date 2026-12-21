// Native Shopify storage rules (docs/requirements/connections.md C-21, C-22, C-24, C-26).
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { denySql, expectCode, insertConnSql, seedMember, useTwoTenantDb } from "./helpers.js";

const NOW = "2026-11-07T12:00:00.000Z";
const t = useTwoTenantDb();
const mA = randomUUID(), mB = randomUUID();
beforeAll(async () => { await seedMember(t.s, t.a.id, mA, "owner", NOW); await seedMember(t.s, t.b.id, mB, "owner", NOW); });
const nativeIns = async (tid: string, m: string, ext: string, id = randomUUID()) => {
  await t.s.exec(insertConnSql(false), [tid, id, "native", "shopify", ext, `s${ext}.myshopify.com`, "active", m, NOW]); return id;
};
const off = (w: string, p: string) => t.s.exec(`UPDATE connections SET status='disconnected', account_label=NULL WHERE ${w}`, [p]);
const claim = (tid: string, m: string, h = randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", ""), st = "open") =>
  t.s.exec("INSERT INTO shopify_claims (tenant_id,id,created_by,code_hash,status,expires_at,created_at,updated_at)"
    + " VALUES ($1,$2,$3,$4,$5,$6,$6,$6)", [tid, randomUUID(), m, h, st, NOW]);

describe("native Shopify connections, install ledger, claims, and webhooks (C-21, C-22, C-24, C-26)", () => {
  it("enforces worker-only native binding, store exclusivity, races, tier/redact/auth_error guards", async () => {
    const id = await nativeIns(t.a.id, mA, "9001");
    await expectCode(t.b.exec(insertConnSql(false),
      [t.b.id, randomUUID(), "native", "shopify", "9002", "s.myshopify.com", "active", mB, NOW]), "42501");
    expect([await t.a.rows("SELECT tier FROM connections WHERE id=$1", [id]), await t.b.count("SELECT id FROM connections")])
      .toEqual([[{ tier: "native" }], 0]);
    await off("id=$1", id);
    const f = await nativeIns(t.a.id, mA, "9100");
    await expectCode(nativeIns(t.b.id, mB, "9100"), "23505", "connections_native_shop");
    await off("id=$1", f); await off("id=$1", await nativeIns(t.b.id, mB, "9100"));
    const race = await Promise.allSettled([nativeIns(t.a.id, mA, "9200"), nativeIns(t.b.id, mB, "9200")]);
    expect(race.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await t.s.count("SELECT id FROM connections WHERE external_account_id='9200'")).toBe(1);
    await off("external_account_id=$1", "9200");

    await expectCode(t.s.exec(insertConnSql(true), [t.a.id, randomUUID(), "native", "shopify", "ca_1", "9301",
      "s.myshopify.com", "active", mA, NOW]), "23514", "connections_account_by_tier");
    await expectCode(t.s.exec(insertConnSql(false), [t.a.id, randomUUID(), "composio", "kit", "1",
      "s.myshopify.com", "active", mA, NOW]), "42501");
    const n = await nativeIns(t.a.id, mA, "9300");
    const blank = "UPDATE connections SET account_domain='redacted.invalid', external_account_id='redacted' WHERE id=$1";
    const toActive = "UPDATE connections SET status='active', reauthorize_reason=NULL WHERE id=$1";
    await denySql(t.s, "42501", ["composio_account_id='ca_1'", "tier='composio'"]
      .map((s) => [`UPDATE connections SET ${s} WHERE id=$1`, [n]] as const).concat([[blank, [n]]]));
    await t.s.exec("UPDATE connections SET status='reauthorize', reauthorize_reason='auth_error' WHERE id=$1", [n]);
    await expectCode(t.a.exec(toActive, [n]), "42501"); await t.s.exec(toActive, [n]);
    expect(await t.s.rows("SELECT status FROM connections WHERE id=$1", [n])).toEqual([{ status: "active" }]);
    await off("id=$1", n);
    await denySql(t.s, "42501", [[toActive, [n]], ["UPDATE connections SET account_domain='other.myshopify.com' WHERE id=$1", [n]]]);
    await t.s.exec(blank, [n]);
    expect(await t.s.rows("SELECT account_domain, external_account_id FROM connections WHERE id=$1", [n]))
      .toEqual([{ account_domain: "redacted.invalid", external_account_id: "redacted" }]);
  });

  it("denies runtime on worker tables, scopes claims via RLS, and enforces install/claim/webhook rules", async () => {
    const cancel = () => t.s.exec("UPDATE shopify_claims SET status='cancelled'");
    await denySql(t.a, "42501", ["shopify_installs", "shopify_claims", "shopify_webhook_events", "shopify_locks"]
      .flatMap((tb) => [`SELECT * FROM ${tb}`, `DELETE FROM ${tb}`]));
    await cancel(); await claim(t.a.id, mA); await claim(t.b.id, mB);
    await t.admin(async (c) => {
      await c.query("GRANT SELECT, UPDATE ON public.shopify_claims TO authenticated; SET LOCAL ROLE authenticated");
      await c.query("SELECT set_config('app.tenant_id',$1,true)", [t.a.id]);
      expect((await c.query("SELECT tenant_id FROM shopify_claims WHERE status='open'")).rows).toEqual([{ tenant_id: t.a.id }]);
      expect((await c.query("UPDATE shopify_claims SET status='cancelled' WHERE tenant_id=$1", [t.b.id])).rowCount).toBe(0);
    }, true);
    await cancel();
    const sealed = `zss1.${"A".repeat(16)}.${"B".repeat(22)}.${"C".repeat(30)}`;
    const ins = (st: string, tok: string | null) => t.s.exec(
      "INSERT INTO shopify_installs (shop_id,shop_domain,shop_name,scopes,status,access_sealed,access_key_id,refresh_sealed,"
      + "refresh_key_id,access_expires_at,refresh_expires_at,installed_at,uninstalled_at,created_at,updated_at)"
      + " VALUES ($1,$2,'Shop','read_orders',$3,$4,$5,$4,$5,$6,$6,$7,$8,$7,$7)",
      [`gid://shopify/Shop/${Math.floor(Math.random() * 1e9)}`, `t${Math.floor(Math.random() * 1e9)}.myshopify.com`,
        st, tok, tok === null ? null : "k1", tok === null ? null : NOW, NOW, st === "uninstalled" ? NOW : null]);
    await ins("live", sealed); await ins("uninstalled", null);
    await expectCode(ins("live", null), "23514"); await expectCode(ins("uninstalled", sealed), "23514");
    const hash = "a".repeat(64); await claim(t.a.id, mA, hash);
    await expectCode(claim(t.a.id, mA), "23505", "shopify_claims_one_open");
    await expectCode(claim(t.b.id, mB, hash), "23505", "shopify_claims_code");
    await claim(t.b.id, mB); await cancel(); await claim(t.a.id, mA); await cancel();
    await expectCode(claim(t.a.id, mA, undefined, "redeemed"), "23514", "shopify_claims_redeemed");
    const wh = () => t.s.exec("INSERT INTO shopify_webhook_events (webhook_id,topic,shop_domain,received_at)"
      + " VALUES ('w-1','app/uninstalled','s.myshopify.com',$1)", [NOW]);
    await wh(); await expectCode(wh(), "23505");
  });
});
