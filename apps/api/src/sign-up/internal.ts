// Signed POST /internal/sign-up/<op> (sign-up.md SU-3, SU-10). Off, every path is a 404.
import { Hono, type Context } from "hono";
import { apiErrorBody, handleSignUpOperation, isSignUpOperation } from "@zs/core";
import { signedDispatch, type SignedDispatchConfig } from "../connections/internal.js";
import { responseHeaders } from "../response-headers.js";
import type { SignUpWorker } from "./worker.js";

export function signUpInternalRoutes(config: SignedDispatchConfig & { readonly worker: SignUpWorker | null }) {
  const notFound = (c: Context) => c.json(apiErrorBody("NotFound", "Route not found"), 404);
  const dispatch = signedDispatch(config, "Sign-up is unavailable");
  return new Hono().use("*", responseHeaders)
    .post("/internal/sign-up/:operation", async (c) => {
      const { worker } = config, op = c.req.param("operation");
      if (!worker || !isSignUpOperation(op)) return notFound(c);
      return dispatch(c, `sign-up:${op}`, worker, async (body, signal) => {
        const out = await handleSignUpOperation(worker, op, body, signal);
        return c.json(out.body, out.status);
      });
    })
    .notFound(notFound);
}
