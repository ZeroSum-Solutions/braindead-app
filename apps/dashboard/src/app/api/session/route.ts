import { withHostingModeGuard } from "@/lib/server/hosting-mode";
import { liveSetupFromEnv } from "@/lib/server/live-config";
import { sessionForRequest } from "@/lib/server/session";
import { signUpFromEnv } from "@/lib/server/sign-up";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const GET = withHostingModeGuard((req: Request) => sessionForRequest(req, liveSetupFromEnv(), signUpFromEnv()));
