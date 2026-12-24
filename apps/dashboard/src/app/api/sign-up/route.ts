import { withHostingModeGuard } from "@/lib/server/hosting-mode";
import { liveSetupFromEnv } from "@/lib/server/live-config";
import { requestSignUpLink } from "@/lib/server/sign-in";
import { signUpFromEnv } from "@/lib/server/sign-up";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const POST = withHostingModeGuard((req: Request) => requestSignUpLink(req, liveSetupFromEnv(), signUpFromEnv()));
