import { withHostingModeGuard } from "@/lib/server/hosting-mode";
import { embeddedConfigFrom, proxyEmbedded } from "@/lib/server/shopify-embedded";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const POST = withHostingModeGuard(async (req: Request, ctx: { params: Promise<{ op: string }> }) =>
  proxyEmbedded(req, (await ctx.params).op, embeddedConfigFrom(process.env)));
