import { liveSetupFromEnv, proxyApiRequest } from "@/lib/server/api-proxy";
import { withHostingModeGuard } from "@/lib/server/hosting-mode";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";
const handle = withHostingModeGuard(async (req: Request, ctx: { params: Promise<{ path: string[] }> }) =>
  proxyApiRequest(req, (await ctx.params).path, liveSetupFromEnv()));
export { handle as GET, handle as POST, handle as PUT, handle as DELETE };
