import { withHostingModeGuard } from "@/lib/server/hosting-mode";
import { liveSetupFromEnv } from "@/lib/server/live-config";
import { finishSignUp, signUpFromEnv } from "@/lib/server/sign-up";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const POST = withHostingModeGuard((req: Request) => finishSignUp(req, liveSetupFromEnv(), signUpFromEnv()));
