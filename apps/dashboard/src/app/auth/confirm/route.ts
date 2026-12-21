import { liveSetupFromEnv } from "@/lib/server/live-config";
import { confirmSignIn } from "@/lib/server/sign-in";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const GET = (req: Request) => confirmSignIn(req, liveSetupFromEnv());
