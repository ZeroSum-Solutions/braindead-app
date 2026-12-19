import { SIGN_IN_ADMIT_PATH, SIGN_IN_WINDOW_MS, signInAdmitBodySchema } from "@zs/contracts";
import { createSharedSignInLimiter, type AttemptLimits, type SignInLimiter } from "../../src/lib/server/rate-limit";

export const LIMITER_SECRET = ["test", "sign-in-limiter", "l".repeat(32)].join("-");
const API_URL = "http://api.internal:8787";
export function sharedLimiterStore() { const buckets = new Map<string, { start: number; count: number }>();
  const store = { now: Date.parse("2026-10-18T12:00:00.000Z"), outage: null as null | "down" | "unreachable",
    calls: [] as { url: string; headers: Headers; body: unknown; signal: AbortSignal | null | undefined }[],
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers); const body: unknown = JSON.parse(String(init?.body));
      store.calls.push({ url: String(input), headers, body, signal: init?.signal });
      if (store.outage === "unreachable") throw new TypeError("fetch failed");
      if (store.outage === "down") {
        return Response.json({ error: { code: "Unavailable" } }, { status: 503, headers: { "Retry-After": "1" } });
      }
      if (String(input) !== `${API_URL}${SIGN_IN_ADMIT_PATH}` || headers.get("authorization") !== `Bearer ${LIMITER_SECRET}`) {
        return new Response(null, { status: 401 });
      }
      const p = signInAdmitBodySchema.parse(body);
      const charges = [{ key: `address:${p.address}`, limit: p.perAddress }, { key: "global", limit: p.global }];
      let wait = 0;
      for (const { key, limit } of charges) { const b = buckets.get(key);
        if (b && store.now - b.start < SIGN_IN_WINDOW_MS && b.count >= limit) {
          wait = Math.max(wait, b.start + SIGN_IN_WINDOW_MS - store.now);
        } }
      if (wait > 0) { const retry = String(Math.ceil(wait / 1000));
        return Response.json({ error: { code: "RateLimited" } }, { status: 429, headers: { "Retry-After": retry } });
      }
      for (const { key } of charges) { const b = buckets.get(key);
        if (b && store.now - b.start < SIGN_IN_WINDOW_MS) b.count += 1;
        else buckets.set(key, { start: store.now, count: 1 });
      }
      return new Response(null, { status: 204 });
    }) as typeof fetch, limiter(limits: Partial<AttemptLimits> = {}, secret: string | null = LIMITER_SECRET): SignInLimiter {
      return createSharedSignInLimiter({ apiUrl: API_URL, secret, limits: { perAddress: 5, global: 30, ...limits }, fetch: store.fetch });
    }, };
  return store;
}
