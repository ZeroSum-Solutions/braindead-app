// Public sign-up SU-3, SU-10: the API's signed port to the sign-up worker, and the worker's dispatcher.
import {
  SIGN_UP_OPERATIONS, SIGN_UP_PATH_PREFIX, signUpCompleteRequestSchema, signUpCompleteResponseSchema,
  signUpStartRequestSchema, signUpStartResponseSchema, type SignUpOperation,
} from "@zs/contracts";
import type { z } from "zod";
import { createSignedRpcCaller, dispatchRpc, type SignedPortConfig } from "../connections/shared.js";
import { signConnectorRequest } from "../connections/signing.js";

const RPC = {
  start: [signUpStartRequestSchema, signUpStartResponseSchema],
  complete: [signUpCompleteRequestSchema, signUpCompleteResponseSchema],
} as const satisfies Record<SignUpOperation, readonly [z.ZodType, z.ZodType]>;
const MAX_RESPONSE_BYTES = 4 * 1024;

export type SignUpPort = {
  [K in SignUpOperation]: (r: z.infer<(typeof RPC)[K][0]>, signal?: AbortSignal) => Promise<z.infer<(typeof RPC)[K][1]>>;
};
export function createHttpSignUpPort(config: SignedPortConfig): SignUpPort {
  const call = createSignedRpcCaller(config, SIGN_UP_PATH_PREFIX, MAX_RESPONSE_BYTES, signConnectorRequest);
  return {
    start: (r, s) => call("start", r, signUpStartResponseSchema, s),
    complete: (r, s) => call("complete", r, signUpCompleteResponseSchema, s),
  };
}
export const isSignUpOperation = (v: string): v is SignUpOperation => (SIGN_UP_OPERATIONS as readonly string[]).includes(v);
export const handleSignUpOperation = (worker: SignUpPort, operation: SignUpOperation, rawBody: string, signal?: AbortSignal) =>
  dispatchRpc(RPC[operation][0], (data, s) => worker[operation](data, s), rawBody, signal);
