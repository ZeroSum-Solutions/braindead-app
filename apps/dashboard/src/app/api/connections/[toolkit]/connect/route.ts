import { startManagedConnect } from "@/lib/server/connections-connect";
import { withHostingModeGuard } from "@/lib/server/hosting-mode";
import { liveSetupFromEnv } from "@/lib/server/live-config";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const POST = withHostingModeGuard(async (req: Request, ctx: { params: Promise<{ toolkit: string }> }) =>
  startManagedConnect(req, liveSetupFromEnv(), (await ctx.params).toolkit));
