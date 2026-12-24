import { randomUUID } from "node:crypto";
import { signUpStartBodySchema, type SignUpOutcome } from "@zs/contracts";
import { decodeJwt } from "jose";
import type { SignUp } from "../../src/lib/server/sign-up";
import { createLiveHarness, type LiveHarness, type UpstreamCall } from "./live";
import { LIMITER_SECRET } from "./shared-limiter";

export const SIGN_UP: SignUp = { secret: LIMITER_SECRET };
export interface SignUpHarness extends LiveHarness {
  /** Answers of the two sign-up routes and of GET /v1/setup, when a test replaces the usual one. */
  answer: { start?: () => Response; complete?: () => Response; setup?: () => Response };
  outcome: SignUpOutcome; applied: boolean;
  paths(): string[];
}
/** The live harness with an API that signs people up, as apps/api does over its worker. */
export function createSignUpHarness(overrides: Parameters<typeof createLiveHarness>[0] = {}): SignUpHarness {
  const live = createLiveHarness(overrides), base = live.api;
  const path = (c: UpstreamCall) => new URL(c.url).pathname;
  const h: SignUpHarness = Object.assign(live, {
    answer: {}, outcome: "created" as SignUpOutcome, applied: false, paths: () => live.apiCalls.map(path),
    async api(call: UpstreamCall) {
      const auth = new Headers(call.init.headers).get("authorization") ?? "";
      if (path(call) === "/public/v1/sign-up/start") {
        if (h.answer.start) return h.answer.start();
        if (auth !== `Bearer ${LIMITER_SECRET}`) return new Response(null, { status: 401 });
        const { email } = signUpStartBodySchema.parse(JSON.parse(String(call.init.body)));
        if (!h.users.some((u) => u.email === email)) h.users.push({ id: randomUUID(), email, appMetadata: {} });
        return new Response(null, { status: 204 });
      }
      if (path(call) === "/public/v1/sign-up/complete") {
        if (h.answer.complete) return h.answer.complete();
        const { sub, session_id } = decodeJwt(auth.slice("Bearer ".length)) as { sub: string; session_id: string };
        if (!(await h.store.sessionIsLive(session_id))) return new Response(null, { status: 401 });
        if (h.outcome !== "email_in_use") h.users.find((u) => u.id === sub)!.appMetadata.tenant_id ??= randomUUID();
        return Response.json({ outcome: h.outcome });
      }
      const answer = await base(call);
      if (path(call) !== "/v1/setup" || !answer.ok) return answer;
      // A template of a newer API than this dashboard.
      return h.answer.setup?.() ?? Response.json({ timeZone: null, templates: [], applied: h.applied ? { templateId: "new-kind" } : null });
    },
  });
  return h;
}
