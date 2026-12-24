// Builds the sign-up worker on its own service pool (sign-up.md SU-3, SU-7).
import type { Pool } from "pg";
import { withSinglePool } from "../delivery/worker-kit.js";
import { createSupabaseAuthAdmin } from "../supabase-auth-admin.js";
import type { SignUpWorkerRuntimeEnv } from "./config.js";
import { createSignUpWorker, SIGN_UP_MAX_CREATIONS, type SignUpWorker } from "./worker.js";

/** Two connections per creation (its locks and its work), and one more for nonces and reads. */
const POOL_MAX = SIGN_UP_MAX_CREATIONS * 2 + 1;
/** A creation asks Auth seven times in a row, and must end before the function's 30 s limit cuts it off unlogged. */
const AUTH_TIMEOUT_MS = 3_000;

export const startSignUpWorker = (
  env: SignUpWorkerRuntimeEnv, deps: { readonly clock: { now(): Date }; readonly fetch?: typeof fetch },
): { worker: SignUpWorker; pool: Pool } =>
  withSinglePool(env, "zs-sign-up", "Sign-up", (pool) => ({
    worker: createSignUpWorker({
      pool, clock: deps.clock, auth: createSupabaseAuthAdmin({
        projectRef: env.projectRef, serviceKey: env.serviceKey, timeoutMs: AUTH_TIMEOUT_MS, ...(deps.fetch ? { fetch: deps.fetch } : {}),
      }),
    }),
  }), POOL_MAX);
