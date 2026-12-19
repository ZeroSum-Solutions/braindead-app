import { completeManagedConnect } from "@/lib/server/connections-connect";
import { withHostingModeGuard } from "@/lib/server/hosting-mode";
import { liveSetupFromEnv } from "@/lib/server/live-config";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const GET = withHostingModeGuard((req: Request) => completeManagedConnect(req, liveSetupFromEnv()));
