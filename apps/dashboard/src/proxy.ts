import { NextResponse } from "next/server";
import { hostingModeGuard } from "@/lib/server/hosting-mode";
// Skips /api routes so their body limits run before Next buffers request bodies; they call withHostingModeGuard themselves.
export const proxy = (): Response => hostingModeGuard(process.env.NEXT_PUBLIC_API_MODE, process.env) ?? NextResponse.next();
export const config = { matcher: ["/((?!_next/static|_next/image|api/).*)"] };
