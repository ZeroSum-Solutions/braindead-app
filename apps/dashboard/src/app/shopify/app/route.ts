import { randomBytes } from "node:crypto";
import { withHostingModeGuard } from "@/lib/server/hosting-mode";
import { embeddedPolicy, renderEmbeddedPage, shopFromQuery } from "@/lib/server/shopify-embedded-page";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const GET = withHostingModeGuard((req: Request) => {
  const clientId = process.env.SHOPIFY_CLIENT_ID?.trim() ?? "";
  if (!/^[a-f0-9]{32}$/.test(clientId)) return new Response("Not found", { status: 404, headers: { "Cache-Control": "no-store" } });
  const nonce = randomBytes(18).toString("base64url");
  const shop = shopFromQuery(new URL(req.url).searchParams.get("shop"));
  return new Response(renderEmbeddedPage({ clientId, nonce }), {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store",
      "Content-Security-Policy": embeddedPolicy(shop, nonce), "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    },
  });
});
