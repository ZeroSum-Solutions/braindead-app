/** GET /api/session: verifies the caller's session against /v1/me and returns non-secret identity fields. */
import { meReadSchema } from "@zs/contracts";
import { fetchUpstream } from "./http";
import { jsonAnswer, reportSetupProblem, type LiveSetup } from "./live-config";
import { hasWorkspace, signUpUser, type SignUp } from "./sign-up";
import { authFor, lookupSession } from "./supabase";

export interface SessionIdentity { tenantId: string; userId: string; role: "owner" | "staff"; businessName?: string; email?: string }

export async function sessionForRequest(req: Request, setup: LiveSetup | null, signUp: SignUp | null): Promise<Response> {
  if (!setup) return jsonAnswer(503, { error: "unconfigured" });
  if (!setup.ok) { reportSetupProblem(setup.problem); return jsonAnswer(503, { error: "misconfigured" }); }
  const { config } = setup, auth = authFor(req, config), lookup = await lookupSession(auth);
  if (lookup.status === "unavailable") return auth.finish(jsonAnswer(502, { error: "unavailable" }));
  if (lookup.status === "signed_out") return auth.finish(jsonAnswer(401, { error: auth.hadSession ? "expired" : "signed_out" }));
  // The API refuses this session, which would end it here. The person can still finish signing up (SU-11).
  if (signUp && !hasWorkspace(lookup.session.access_token)) {
    const userId = signUpUser(lookup.session.access_token);
    return auth.finish(userId ? jsonAnswer(403, { error: "no_workspace", userId }) : jsonAnswer(401, { error: "expired" }));
  }
  const res = await fetchUpstream(`${config.apiUrl}/v1/me?include=profile`,
    { headers: { Authorization: `Bearer ${lookup.session.access_token}`, Accept: "application/json" } },
    config.fetch, config.timeoutMs);
  if (!res) return auth.finish(jsonAnswer(502, { error: "unavailable" }));
  if (res.status === 401) { auth.clearAll(); return auth.finish(jsonAnswer(401, { error: "expired" })); }
  if (res.status === 403) return auth.finish(jsonAnswer(403, { error: "no_access" }));
  const me = res.ok ? meReadSchema.safeParse(await res.json().catch(() => null)) : null;
  if (!me?.success) return auth.finish(jsonAnswer(502, { error: "unavailable" }));
  const { tenantId, userId, role, businessName, email } = me.data;
  return auth.finish(jsonAnswer(200, {
    tenantId, userId, role, ...(businessName === undefined ? {} : { businessName }), ...(email === undefined ? {} : { email }),
  } satisfies SessionIdentity));
}
