import { reportHostingMode } from "@/lib/server/hosting-mode";
export function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") reportHostingMode(process.env.NEXT_PUBLIC_API_MODE, process.env);
}
