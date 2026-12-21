/** Ensures build-time NEXT_PUBLIC_API_MODE agrees with run-time ZS_API_URL. */
export function hostingModeProblem(builtMode: string | undefined, env: Record<string, string | undefined>): string | null {
  const builtLive = builtMode === "live";
  const serverLive = Boolean(env.ZS_API_URL?.trim());
  if (builtLive && !serverLive)
    return "This dashboard was built for live mode (ZS_API_URL set at build time), "
      + "but the server has no ZS_API_URL. Set it, or rebuild without it for demo mode.";
  if (!builtLive && serverLive)
    return "This dashboard was built for demo mode (no ZS_API_URL at build time), "
      + "but the server has ZS_API_URL set, so the browser would show demo data. Rebuild with ZS_API_URL set.";
  return null;
}

const reported = new Set<string>();
export function reportHostingMode(
  builtMode: string | undefined, env: Record<string, string | undefined>, log: (line: string) => void = console.error,
): string | null {
  const problem = hostingModeProblem(builtMode, env);
  if (problem && !reported.has(problem)) {
    reported.add(problem);
    log(`[dashboard] Hosting mode mismatch: ${problem} Every request gets a 500 until build and server agree.`);
  }
  return problem;
}

export function hostingModeGuard(
  builtMode: string | undefined, env: Record<string, string | undefined>, log?: (line: string) => void,
): Response | null {
  const problem = reportHostingMode(builtMode, env, log);
  if (!problem) return null;
  return new Response(`Dashboard misconfigured. ${problem}\n`, {
    status: 500, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
  });
}

/** Applied inside /api routes because src/proxy.ts skips /api so body limits run before buffering. */
export const withHostingModeGuard = <Args extends unknown[]>(handler: (...args: Args) => Response | Promise<Response>) =>
  (...args: Args): Response | Promise<Response> =>
    hostingModeGuard(process.env.NEXT_PUBLIC_API_MODE, process.env) ?? handler(...args);
