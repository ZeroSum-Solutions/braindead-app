import { cancelPendingConnection, readPendingConnection } from "@/lib/server/connections-connect";
import { withHostingModeGuard } from "@/lib/server/hosting-mode";
import { liveSetupFromEnv } from "@/lib/server/live-config";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const GET = withHostingModeGuard((req: Request) => readPendingConnection(req, liveSetupFromEnv()));
export const DELETE = withHostingModeGuard((req: Request) => cancelPendingConnection(req, liveSetupFromEnv()));
