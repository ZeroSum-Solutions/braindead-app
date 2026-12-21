import { requestHost } from "./origin";

/** Server-only live-mode settings; null in demo mode (no ZS_API_URL). */
export interface LiveConfig {
  apiUrl: string; supabaseUrl: string; supabaseAnonKey: string;
  /** DASHBOARD_TRUST_PROXY=1: trust X-Forwarded-Host, -Proto and -For from a reverse proxy. */
  trustProxy: boolean; fetch?: typeof fetch; timeoutMs?: number;
}
export type LiveSetup = { ok: true; config: LiveConfig } | { ok: false; problem: string };
type Env = Record<string, string | undefined>;
export const trustProxyFromEnv = (env: Env = process.env): boolean => env.DASHBOARD_TRUST_PROXY?.trim() === "1";

function httpUrl(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href.replace(/\/+$/, "") : null;
  } catch { return null; }
}
export function liveSetupFromEnv(env: Env = process.env): LiveSetup | null {
  const apiUrl = env.ZS_API_URL?.trim();
  if (!apiUrl) return null;
  const supabaseUrl = httpUrl(env.SUPABASE_URL?.trim());
  const supabaseAnonKey = env.SUPABASE_ANON_KEY?.trim() ?? "";
  if (!supabaseUrl) return { ok: false, problem: "Live mode needs SUPABASE_URL, the http(s) URL of the Supabase project." };
  if (supabaseAnonKey.length < 20)
    return { ok: false, problem: "Live mode needs SUPABASE_ANON_KEY, the project's anon (publishable) key." };
  return { ok: true, config: { apiUrl: apiUrl.replace(/\/+$/, ""), supabaseUrl, supabaseAnonKey, trustProxy: trustProxyFromEnv(env) } };
}
const reported = new Set<string>();
export function reportSetupProblem(problem: string): void {
  if (reported.has(problem)) return;
  reported.add(problem);
  console.error(`[dashboard] ${problem} Live mode refuses every request until it is set.`);
}
export function isHttps(req: Request, trustProxy: boolean): boolean {
  if (trustProxy) {
    const proto = req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
    if (proto) return proto === "https";
  }
  return new URL(req.url).protocol === "https:";
}
export const publicOrigin = (req: Request, trustProxy: boolean): string =>
  `${isHttps(req, trustProxy) ? "https" : "http"}://${requestHost(req, trustProxy)}`;
export const jsonAnswer = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store", ...headers } });
