import { shopifyClaimStartResponseSchema, shopifyClaimStatusResponseSchema, type ShopifyClaimView } from "@zs/contracts";
import { z } from "zod";
import { noteReason, openedForHeader } from "./opened-for";

const BASE = "/api/v1/shopify/claims";
const reasonSchema = z.object({ error: z.object({ details: z.object({ reason: z.string().max(64) }).partial().optional() }) });
const reasonOf = (body: unknown) => { const p = reasonSchema.safeParse(body); return p.success ? p.data.error.details?.reason : undefined; };
const gone = (s: number) => s === 401 || s === 403 || s === 404;

export class ClaimsUnavailable extends Error { constructor(readonly status: number) { super("claims unavailable"); } }
async function send(method: "GET" | "POST" | "DELETE", path: string, signal?: AbortSignal) {
  const res = await fetch(path, {
    method, credentials: "same-origin", cache: "no-store",
    headers: { ...openedForHeader(), ...(method === "POST" ? { "Content-Type": "application/json" } : {}) },
    ...(method === "POST" ? { body: "{}" } : {}),
    ...(signal ? { signal } : {}),
  });
  const body = await res.json().catch(() => null) as unknown;
  if (res.status === 401) noteReason(reasonOf(body));
  return { status: res.status, body };
}
export async function getClaim(signal?: AbortSignal): Promise<ShopifyClaimView | null> {
  const res = await send("GET", `${BASE}/current`, signal);
  if (gone(res.status)) throw new ClaimsUnavailable(res.status);
  if (res.status !== 200) throw new Error("claim status failed");
  return shopifyClaimStatusResponseSchema.parse(res.body).claim;
}
export async function startClaim(): Promise<
  { kind: "started"; claimId: string; code: string; expiresAt: string } | { kind: "already_connected" }
> {
  const res = await send("POST", BASE);
  if (res.status === 409) return { kind: "already_connected" };
  if (gone(res.status)) throw new ClaimsUnavailable(res.status);
  if (res.status !== 201) throw new Error("claim start failed");
  const p = shopifyClaimStartResponseSchema.parse(res.body);
  return p.outcome !== "started" ? { kind: "already_connected" }
    : { kind: "started", claimId: p.claimId, code: p.code, expiresAt: p.expiresAt };
}
export async function confirmClaim(id: string): Promise<{ kind: "confirmed" } | { kind: "refused"; reason: string }> {
  const res = await send("POST", `${BASE}/${id}/confirm`);
  if (res.status === 200) return { kind: "confirmed" };
  if (res.status === 404) return { kind: "refused", reason: "not_found" };
  if (res.status === 409) return { kind: "refused", reason: reasonOf(res.body) ?? "not_found" };
  throw new Error("claim confirm failed");
}
export async function cancelClaim(id: string): Promise<void> {
  const res = await send("DELETE", `${BASE}/${id}`);
  if (res.status !== 200 && res.status !== 404) throw new Error("claim cancel failed");
}
export const groupCode = (code: string) => (code.length === 10 ? `${code.slice(0, 5)} ${code.slice(5)}` : code);

export const CONFIRM_MESSAGES: Readonly<Record<string, string>> = {
  not_redeemed: "The store has not entered the code yet.",
  expired: "That code expired. Cancel it and start a new link.",
  install_gone: "The app is no longer installed on that store. Install it again, then start a new link.",
  store_in_use: "That store is already linked to another hub.",
  tenant_has_store: "This hub already has a Shopify store linked.",
  not_found: "That link is gone. Start a new one.",
  billing_conflict: "This hub bills through another plan, so the store could not be linked. Contact support.",
};
export const CLAIM_STARTED_MESSAGE =
  "Open ZS Business Connections in your Shopify admin, choose I already have a hub, and enter this code. " +
  "It works once and expires in 15 minutes. We show it only now.";
export const CLAIM_LINKED_MESSAGE = "Shopify linked. Agents with a connections token can now read this store's orders.";
