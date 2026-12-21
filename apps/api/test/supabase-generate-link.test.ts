import { describe, expect, it } from "vitest";
import { createSupabaseAuthAdmin } from "../src/supabase-auth-admin.js";

const [REF, KEY, OK] = ["abcdefghijklmnopqrst", "sb_secret_" + "k".repeat(24), "https://app.example.com/auth/confirm"];
const admin = (status: number, body: unknown, seen: { url?: string; body?: unknown } = {}) =>
  createSupabaseAuthAdmin({ projectRef: REF, serviceKey: KEY, fetch: (async (url: string | URL | Request, init?: RequestInit) => {
    [seen.url, seen.body] = [String(url), init?.body ? JSON.parse(String(init.body)) : undefined];
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch });

describe("SupabaseAuthAdmin.generateLink (C-21)", () => {
  it("builds confirm URL from hashed_token, never uses action_link, and returns null on bad responses", async () => {
    const seen: { url?: string; body?: unknown } = {};
    const body = { hashed_token: "abc123_-", action_link: "https://x.supabase.co/auth/v1/verify?token=raw", email_otp: "123456" };
    const link = await admin(200, body, seen).generateLink({ email: "owner@example.com", confirmUrl: `${OK}?old=1#frag` });
    expect([seen, link, /supabase\.co|123456/.test(link ?? "")]).toEqual([
      { url: `https://${REF}.supabase.co/auth/v1/admin/generate_link`, body: { type: "magiclink", email: "owner@example.com" } },
      `${OK}?token_hash=abc123_-&type=magiclink&next=%2F`, false]);
    for (const [status, b, confirmUrl] of [[500, {}, OK], [200, { action_link: "https://x/y" }, OK],
      [200, { hashed_token: "x".repeat(513) }, OK], [200, { hashed_token: "t" }, "http://app.example.com/auth/confirm"],
      [200, { hashed_token: "t" }, "not a url"]] as [number, unknown, string][])
      expect(await admin(status, b).generateLink({ email: "a@b.co", confirmUrl })).toBeNull();
  });
});
