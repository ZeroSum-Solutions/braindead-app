import { emptyNoStore } from "@/lib/server/http";
import { liveSetupFromEnv } from "@/lib/server/live-config";
import { confirmSignIn } from "@/lib/server/sign-in";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const GET = (req: Request) => confirmSignIn(req, liveSetupFromEnv());
/** Next.js would answer HEAD with GET, and a mail scanner's HEAD would use up the link. */
export const HEAD = () => emptyNoStore(204);
