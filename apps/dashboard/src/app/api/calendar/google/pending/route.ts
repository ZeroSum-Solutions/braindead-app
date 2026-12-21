import { discardPendingGrant } from "@/lib/server/calendar-connect";
import { withHostingModeGuard } from "@/lib/server/hosting-mode";
import { liveSetupFromEnv } from "@/lib/server/live-config";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const DELETE = withHostingModeGuard((req: Request) => discardPendingGrant(req, liveSetupFromEnv()));
