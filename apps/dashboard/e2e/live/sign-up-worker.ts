// The workers project's sign-up function (docs/requirements/sign-up.md SU-3), on loopback, against the run's fake Supabase Auth.
import { signUpInternalRoutes } from "../../../api/src/sign-up/internal";
import { startSignUpWorker } from "../../../api/src/sign-up/start";
import { serveOnLoopback } from "./fake-gotrue";

/** The Auth admin client only talks to a Supabase project's own host, so calls to this one are sent on to the fake. */
const PROJECT_REF = "zselivezselivezseliv";

export async function serveSignUpWorker(options: { databaseUrl: string; authUrl: string; serviceKey: string; secret: string }) {
  const clock = { now: () => new Date() }, project = `https://${PROJECT_REF}.supabase.co`;
  const { worker, pool } = startSignUpWorker({
    env: "preview", internalSecrets: { current: options.secret }, serviceDatabaseUrl: options.databaseUrl, databaseCaCert: undefined,
    projectRef: PROJECT_REF, serviceKey: options.serviceKey,
  }, { clock, fetch: (input, init) => {
    const url = String(input);
    if (!url.startsWith(`${project}/`)) throw new Error("The sign-up worker called something other than Supabase Auth");
    return fetch(`${options.authUrl}${url.slice(project.length)}`, init);
  } });
  const app = signUpInternalRoutes({ worker, env: "preview", secrets: { current: options.secret }, clock,
    onRefused: (operation, reason) => console.warn("Sign-up request refused", { operation, reason }),
    onError: (error) => console.error("Sign-up request failed", error) });
  let down = false;
  const server = await serveOnLoopback((request) => {
    const url = new URL(request.url);
    // A test takes the worker down and up again.
    if (url.pathname === "/__test/down") { down = url.searchParams.get("is") === "1"; return new Response(null, { status: 204 }); }
    return down ? new Response(null, { status: 503 }) : app.fetch(request);
  });
  return { url: server.url, close: async () => { await server.close(); await pool.end(); } };
}
