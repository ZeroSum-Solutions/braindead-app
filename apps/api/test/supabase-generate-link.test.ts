import { describe, expect, it } from "vitest";
import { createSupabaseAuthAdmin } from "../src/supabase-auth-admin.js";

// Connections C-21: confirm URL built from hashed_token, never action_link.
const REF = "abcdefghijklmnopqrst";
const KEY = "sb_secret_" + "k".repeat(24);
const OK = "https://app.example.com/auth/confirm";
const admin = (status: number, body: unknown, seen: { url?: string; body?: unknown } = {}) =>
  createSupabaseAuthAdmin({
    projectRef: REF, serviceKey: KEY,
    fetch: (async (url: string | URL | Request, init?: RequestInit) => {
      seen.url = String(url);
      seen.body = init?.body ? JSON.parse(String(init.body)) : undefined;
      return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    }) as typeof fetch,
  });

describe("SupabaseAuthAdmin.generateLink", () => {
  it("builds confirm URL from hashed_token and never uses action_link", async () => {
    const seen: { url?: string; body?: unknown } = {};
    const body = { hashed_token: "abc123_-", action_link: "https://x.supabase.co/auth/v1/verify?token=raw", email_otp: "123456" };
    const link = await admin(200, body, seen).generateLink({ email: "owner@example.com", confirmUrl: `${OK}?old=1#frag` });
    expect(seen).toEqual({
      url: `https://${REF}.supabase.co/auth/v1/admin/generate_link`,
      body: { type: "magiclink", email: "owner@example.com" },
    });
    expect(link).toBe(`${OK}?token_hash=abc123_-&type=magiclink&next=%2F`);
    expect(link).not.toMatch(/supabase\.co|123456/);
  });
  it.each<[number, unknown, string]>([
    [500, {}, OK], [200, { action_link: "https://x/y" }, OK], [200, { hashed_token: "x".repeat(513) }, OK],
    [200, { hashed_token: "t" }, "http://app.example.com/auth/confirm"], [200, { hashed_token: "t" }, "not a url"],
  ])("returns null for status %d / %o / %s", async (status, body, confirmUrl) => {
    expect(await admin(status, body).generateLink({ email: "a@b.co", confirmUrl })).toBeNull();
  });
});
