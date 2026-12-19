import { withHostingModeGuard } from "@/lib/server/hosting-mode";
import { liveSetupFromEnv } from "@/lib/server/live-config";
import { signInLimiterFromEnv } from "@/lib/server/rate-limit";
import { requestSignInLink } from "@/lib/server/sign-in";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const POST = withHostingModeGuard((req: Request) => requestSignInLink(req, liveSetupFromEnv(), signInLimiterFromEnv()));
